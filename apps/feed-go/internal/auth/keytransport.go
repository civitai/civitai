package auth

// The personal API key auth metrics (src/server/auth/personal-key-auth-metrics.ts), for the requests
// this service answers itself: a counter by transport, key format, route group and client family
// (feed_go_personal_key_auth_total; the app's is civitai_personal_key_auth_total), and the daily
// HyperLogLogs of the key ids and user ids that sent a key in `?token=`, on the same store under the
// same keys as the app, so the two add to one set. Measurement only: nothing here refuses, challenges
// or changes an answer. Behind the app's Flipt flag PersonalKeyAuthFlag (off: nothing is counted or
// written). Both sides' classifiers are held to testdata/personal-key-auth/cases.json.

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"
)

// PersonalKeyAuthFlag is FLIPT_FEATURE_FLAGS.PERSONAL_KEY_AUTH_METRICS.
const PersonalKeyAuthFlag = "personal-key-auth-metrics"

// HyperLogLog key prefixes (REDIS_KEYS.CACHES in packages/civitai-redis/src/client.ts), each followed by
// `:<YYYY-MM-DD>` (the UTC day): the ids of the personal keys, and of their users, that authenticated
// through `?token=` that day. Ids only, never a key.
const (
	PersonalKeyQueryKeysKey  = "caches:personal-key-query-keys"
	PersonalKeyQueryUsersKey = "caches:personal-key-query-users"
)

// PersonalKeyQueryTTL is PERSONAL_KEY_QUERY_TTL_SECONDS: each add sets the day's key to expire this
// long after it.
const PersonalKeyQueryTTL = 3 * 24 * time.Hour

// The transport label. TransportOther is a key read some other way (never expected: every path here
// reads the Authorization header or the query).
const (
	TransportHeader = "header"
	TransportQuery  = "query"
	TransportOther  = "other"
)

// The key_format label.
const (
	KeyFormatLegacy   = "legacy32hex"
	KeyFormatPrefixed = "prefixed"
	KeyFormatOther    = "other"
)

// The route_group label.
const (
	RouteGroupDownload = "download"
	RouteGroupAPIV1    = "api_v1"
	RouteGroupTRPC     = "trpc"
	RouteGroupOther    = "other"
)

// KeyTransports, KeyFormats and RouteGroups list every value of their label.
var (
	KeyTransports = []string{TransportHeader, TransportQuery, TransportOther}
	KeyFormats    = []string{KeyFormatLegacy, KeyFormatPrefixed, KeyFormatOther}
	RouteGroups   = []string{RouteGroupDownload, RouteGroupAPIV1, RouteGroupTRPC, RouteGroupOther}
)

type uaFamilyMarkers struct {
	family  string
	markers []string
}

// uaFamilyOrder is UA_FAMILY_MARKERS: the first family one of whose markers the ASCII-lowercased
// User-Agent contains.
var uaFamilyOrder = []uaFamilyMarkers{
	{"stability_matrix", []string{"stabilitymatrix"}},
	{"swarmui", []string{"swarmui"}},
	{"comfyui", []string{"comfy"}},
	{"invokeai", []string{"invokeai"}},
	{"civitai_tool", []string{"civitai"}},
	{"aria2", []string{"aria2"}},
	{"curl", []string{"curl/"}},
	{"wget", []string{"wget/"}},
	{"python_requests", []string{"python-requests/"}},
	{"python_aiohttp", []string{"aiohttp/"}},
	{"python_httpx", []string{"python-httpx/"}},
	{"python_urllib", []string{"python-urllib/"}},
	{"node", []string{"node-fetch", "undici", "axios/"}},
	{"go_http", []string{"go-http-client/"}},
	{"browser", []string{"mozilla/"}},
}

// UAFamilyNone is an empty or missing User-Agent; UAFamilyOther one no family matched.
const (
	UAFamilyNone  = "none"
	UAFamilyOther = "other"
)

// UAFamilies is UA_FAMILIES: every value of the ua_family label, in match order.
var UAFamilies = func() []string {
	out := make([]string, 0, len(uaFamilyOrder)+2)
	for _, f := range uaFamilyOrder {
		out = append(out, f.family)
	}
	return append(out, UAFamilyNone, UAFamilyOther)
}()

// asciiLower lowercases A-Z only: JavaScript and Go map the rest of Unicode differently.
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + 32
		}
	}
	return string(b)
}

// UAFamily is uaFamily.
func UAFamily(ua string) string {
	if ua == "" {
		return UAFamilyNone
	}
	l := asciiLower(ua)
	for _, f := range uaFamilyOrder {
		for _, m := range f.markers {
			if strings.Contains(l, m) {
				return f.family
			}
		}
	}
	return UAFamilyOther
}

var (
	legacyKey = regexp.MustCompile(`^[0-9a-f]{32}$`)
	// Provisional, as in the app: any base62 body after `civ_`.
	prefixedKey = regexp.MustCompile(`^civ_[A-Za-z0-9]+$`)
)

// KeyFormat is keyFormat.
func KeyFormat(token string) string {
	switch {
	case legacyKey.MatchString(token):
		return KeyFormatLegacy
	case prefixedKey.MatchString(token):
		return KeyFormatPrefixed
	default:
		return KeyFormatOther
	}
}

// RouteGroup is routeGroup over a raw (escaped) path: req.URL.EscapedPath(), as the app reads the path
// of req.url without decoding it.
func RouteGroup(rawPath string) string {
	switch {
	case strings.HasPrefix(rawPath, "/api/download/"):
		return RouteGroupDownload
	case strings.HasPrefix(rawPath, "/api/v1/"):
		return RouteGroupAPIV1
	case strings.HasPrefix(rawPath, "/api/trpc/"):
		return RouteGroupTRPC
	default:
		return RouteGroupOther
	}
}

// BearerCredential is RequestBearerCredential (src/server/auth/request-bearer-token.ts): Token is
// readRequestBearerToken's answer when HasToken (undefined otherwise), and Transport the branch it was
// read in: TransportHeader whenever the Authorization header is set, TransportQuery for a non-empty
// first `token` value that is not the webhook token, "" otherwise.
type BearerCredential struct {
	Token     string
	HasToken  bool
	Transport string
}

// RequestBearerCredential is readRequestBearerCredential over the request's first Authorization value
// and raw query. isWebhookToken is matchWebhookToken; this service does not hold the webhook token and
// passes nil (no value is one), which changes nothing it counts: a webhook token is never a personal key.
func RequestBearerCredential(authorization, rawQuery string, isWebhookToken func(string) bool) BearerCredential {
	if authorization != "" {
		parts := strings.Split(authorization, " ")
		if len(parts) < 2 {
			return BearerCredential{Transport: TransportHeader}
		}
		return BearerCredential{Token: parts[1], HasToken: true, Transport: TransportHeader}
	}
	v, _ := firstQueryValue(rawQuery, "token")
	if v == "" || (isWebhookToken != nil && isWebhookToken(v)) {
		return BearerCredential{}
	}
	return BearerCredential{Token: v, HasToken: true, Transport: TransportQuery}
}

// PersonalKeyAuthLabels are one count's label values, in the counter's label order.
type PersonalKeyAuthLabels struct {
	Transport, KeyFormat, RouteGroup, UAFamily string
}

// LabelsFor is personalKeyAuthLabels for a request this service read a key from.
func LabelsFor(req *http.Request) PersonalKeyAuthLabels {
	c := RequestBearerCredential(req.Header.Get("Authorization"), req.URL.RawQuery, nil)
	transport := c.Transport
	if transport == "" {
		transport = TransportOther
	}
	return PersonalKeyAuthLabels{
		Transport:  transport,
		KeyFormat:  KeyFormat(c.Token),
		RouteGroup: RouteGroup(req.URL.EscapedPath()),
		UAFamily:   UAFamily(req.Header.Get("User-Agent")),
	}
}

// PersonalKeyQueryDayKeys are the day's HyperLogLog keys (without the store prefix).
func PersonalKeyQueryDayKeys(now time.Time) (keys, users string) {
	day := now.UTC().Format("2006-01-02")
	return PersonalKeyQueryKeysKey + ":" + day, PersonalKeyQueryUsersKey + ":" + day
}

// The results of a request's HyperLogLog adds (feed_go_personal_key_query_hll_total's `result`):
// written (both adds answered), error (one failed or passed its deadline), busy
// (MaxPersonalKeyQueryInFlight reached: dropped).
const (
	PersonalKeyQueryWritten = "written"
	PersonalKeyQueryError   = "error"
	PersonalKeyQueryBusy    = "busy"
)

// PersonalKeyQueryResults lists every result, for seeding the counter.
var PersonalKeyQueryResults = []string{PersonalKeyQueryWritten, PersonalKeyQueryError, PersonalKeyQueryBusy}

// MaxPersonalKeyQueryInFlight bounds the requests whose HyperLogLog adds run at once in one process,
// as MaxClientSignalsInFlight bounds the client signals: they share the cache client's pool with the
// request path.
const MaxPersonalKeyQueryInFlight = 8

// PersonalKeyAuth counts personal key authentications. A nil *PersonalKeyAuth on the Resolver (no
// Flipt configured) counts nothing.
type PersonalKeyAuth struct {
	// On is the flag (a flipt.Switch's On): false, nothing is counted or written.
	On func() bool
	// Count adds one to the counter for the labels.
	Count func(PersonalKeyAuthLabels)
	// Redis is the cache cluster and Prefix its key prefix, as for ClientSignals. nil Redis: the
	// HyperLogLogs are not written.
	Redis  redis.UniversalClient
	Prefix string
	// Timeout bounds each Redis call (0 = DefaultClientSignalTimeout).
	Timeout time.Duration
	// Now is the clock the day is read at (nil = time.Now).
	Now func() time.Time
	// Observe counts each request's HyperLogLog adds by result (PersonalKeyQueryResults; nil: not counted).
	Observe func(result string)

	inFlight atomic.Int32
	running  sync.WaitGroup
}

// Wait waits for the adds started so far (a draining shutdown; tests).
func (p *PersonalKeyAuth) Wait() {
	p.running.Wait()
}

func (p *PersonalKeyAuth) observe(result string) {
	if p.Observe != nil {
		p.Observe(result)
	}
}

type keyAuthRequestKey struct{}

// keyAuthRequest is a public request that may carry an API key, kept for noteKeyAuth, and whether it
// has been counted: a request is counted once, however many times its key is read. Its labels are
// read only when it is counted.
type keyAuthRequest struct {
	req     *http.Request
	counted atomic.Bool
}

// withKeyAuthRequest keeps the request on ctx, where noteKeyAuth reads it, when the metrics are wired,
// the flag is on and the request may carry an API key (mayCarryKey). Called by withSignalClient, so
// only for public requests. Anything else, the flag off or a cookie or anonymous request included,
// costs no allocation.
func (r *Resolver) withKeyAuthRequest(ctx context.Context, req *http.Request) context.Context {
	p := r.PersonalKeyAuth
	if p == nil || p.On == nil || !p.On() || !mayCarryKey(req) {
		return ctx
	}
	if _, ok := ctx.Value(keyAuthRequestKey{}).(*keyAuthRequest); ok {
		return ctx
	}
	return context.WithValue(ctx, keyAuthRequestKey{}, &keyAuthRequest{req: req})
}

// mayCarryKey reports, without allocating, whether the request has an Authorization header or a query
// pair whose key reads `token` (as firstQueryValue decodes it, whatever its value): every request
// RequestBearerCredential reads a token from, and a few it does not.
func mayCarryKey(req *http.Request) bool {
	if req.Header.Get("Authorization") != "" {
		return true
	}
	raw := req.URL.RawQuery
	for raw != "" {
		var pair string
		if i := strings.IndexByte(raw, '&'); i >= 0 {
			pair, raw = raw[:i], raw[i+1:]
		} else {
			pair, raw = raw, ""
		}
		k, _, _ := strings.Cut(pair, "=")
		if unescapesTo(k, "token") {
			return true
		}
	}
	return false
}

// unescapesTo reports whether lenientUnescape(s) == want, without building the unescaped string.
func unescapesTo(s, want string) bool {
	j := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '+':
			c = ' '
		case c == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]):
			c = unhex(s[i+1])<<4 | unhex(s[i+2])
			i += 2
		}
		if j >= len(want) || want[j] != c {
			return false
		}
		j++
	}
	return j == len(want)
}

// noteKeyAuth counts a public request whose personal key was read (noteKey's arguments), once per
// request, with the flag on; for a key in `?token=` it also adds the key's id and its user's id to the
// day's HyperLogLogs, in the background. A key the route read the user of counts only when it stands
// for a session; one whose user the route does not read counts as read. Never blocks.
func (r *Resolver) noteKeyAuth(ctx context.Context, apiKey *cachedAPIKey, read bool, u *SessionUser, err error) {
	p := r.PersonalKeyAuth
	if p == nil || sampleRead(ctx) || !apiKey.personal() {
		return
	}
	q, ok := ctx.Value(keyAuthRequestKey{}).(*keyAuthRequest)
	if !ok {
		return
	}
	if read && !keyStandsForSession(u, err) {
		return
	}
	if p.On == nil || !p.On() {
		return
	}
	if !q.counted.CompareAndSwap(false, true) {
		return
	}
	labels := LabelsFor(q.req)
	if p.Count != nil {
		p.Count(labels)
	}
	if labels.Transport != TransportQuery || p.Redis == nil {
		return
	}
	if p.inFlight.Add(1) > MaxPersonalKeyQueryInFlight {
		p.inFlight.Add(-1)
		p.observe(PersonalKeyQueryBusy)
		return
	}
	now := time.Now
	if p.Now != nil {
		now = p.Now
	}
	keys, users := PersonalKeyQueryDayKeys(now())
	bg := context.WithoutCancel(ctx)
	keyID, userID := apiKey.id, apiKey.userID
	p.running.Add(1)
	go func() {
		defer p.running.Done()
		defer p.inFlight.Add(-1)
		failed := p.addToDay(bg, keys, strconv.Itoa(keyID)) != nil
		if p.addToDay(bg, users, strconv.Itoa(userID)) != nil {
			failed = true
		}
		if failed {
			p.observe(PersonalKeyQueryError)
			return
		}
		p.observe(PersonalKeyQueryWritten)
	}()
}

// addToDay is the app's addToDay: PFADD and EXPIRE in one single-key MULTI.
func (p *PersonalKeyAuth) addToDay(ctx context.Context, key, member string) error {
	timeout := p.Timeout
	if timeout <= 0 {
		timeout = DefaultClientSignalTimeout
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	k := p.Prefix + key
	_, err := p.Redis.TxPipelined(cctx, func(pl redis.Pipeliner) error {
		pl.PFAdd(cctx, k, member)
		pl.Expire(cctx, k, PersonalKeyQueryTTL)
		return nil
	})
	return err
}
