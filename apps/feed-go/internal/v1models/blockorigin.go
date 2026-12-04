package v1models

import (
	"context"
	"log/slog"
	"maps"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// The block-app CORS decision of `GET /api/v1/models/[id]` (DESIGN.md §16.8, "An Origin"), behind
// FEED_GO_V1_MODELS_SERVE_ORIGIN. The route is `withBlockScope(PublicEndpoint(...))`
// (src/pages/api/v1/models/[id].ts); withBlockScope's setBlockCors (block-scope.middleware.ts) runs
// first and, for an Origin its originAllowed accepts, sets Access-Control-Allow-Origin (the origin),
// Vary: Origin, Access-Control-Allow-Headers, -Allow-Methods and -Expose-Headers. A request with no
// block bearer then goes on to PublicEndpoint, which sets Vary and (addCorsHeaders, no credentials)
// Access-Control-Allow-Origin: *, -Allow-Headers and -Allow-Methods again, over setBlockCors's. So of
// setBlockCors's headers only Access-Control-Expose-Headers reaches the caller; an origin it does not
// accept changes nothing at all (`Origin: null` included: the route does not opt in to opaque origins),
// nor does the warning it logs for a bearer from such an origin. The body never depends on the Origin.
//
// originAllowed is: the Origin, normalized (normalizeOrigin), is in the union of BLOCK_ALLOWED_ORIGINS
// and every OauthClient row's allowedOrigins (each normalized; the set is cached 60 s per process), or
// it is an https origin with no port whose host is a live dev-tunnel or direct-preview session
// (sessionOriginAllowed: a host shape check, then a Redis read). Decided here, or handed back with its
// own reason:
//
//   - `v1-models-origin-unparsed`: more than one Origin line, or a value this service may normalize
//     differently from WHATWG `new URL()` (normalizeOrigin's originUnknown);
//   - `v1-models-origin-list`: the allow-list is not known: the OauthClient read failed (the app then
//     uses BLOCK_ALLOWED_ORIGINS alone, for a minute), or an entry of either source is one this service
//     may normalize differently;
//   - `v1-models-origin-session`: not on the list, and its host has a session host's shape (the live
//     session lookup is not ported).

// BlockCORSExposeHeaders is BLOCK_CORS_EXPOSE_HEADERS (block-scope.middleware.ts): the one header
// setBlockCors sets for an allowed origin that PublicEndpoint does not set again.
const BlockCORSExposeHeaders = "Retry-After, Deprecation, Link"

// BlockOriginCacheTTL is ORIGIN_CACHE_TTL_MS: how long a read allow-list is used before it is read again.
const BlockOriginCacheTTL = 60 * time.Second

// blockOriginRetry is how long a failed OauthClient read is held before the next request reads again.
const blockOriginRetry = 5 * time.Second

// blockOriginReadTimeout bounds one OauthClient read (it is shared by every request waiting on it).
const blockOriginReadTimeout = 2 * time.Second

// blockOriginsSQL is loadAllowedOrigins' `oauthClient.findMany({ where: { allowedOrigins: { isEmpty:
// false } }, select: { allowedOrigins: true } })`, one row per entry. Every row is read, whatever its
// client's state, as the app reads them. A NULL entry is left out: normalizeOrigin(null) is null.
const blockOriginsSQL = `SELECT o FROM "OauthClient", unnest("allowedOrigins") AS o WHERE o IS NOT NULL`

var (
	errOriginUnparsed = fallback.New("v1-models-origin-unparsed")
	errOriginList     = fallback.New("v1-models-origin-list")
	errOriginSession  = fallback.New("v1-models-origin-session")
)

// BlockOriginsConfig is the Node app's own settings the decision reads, under their own names.
type BlockOriginsConfig struct {
	// AllowedOrigins is BLOCK_ALLOWED_ORIGINS, a comma-separated list.
	AllowedOrigins string
	// AppsDomain is APPS_DOMAIN (the app's default when unset: civit.ai): a dev-tunnel session host is
	// `dev-<16 hex>.<AppsDomain>`.
	AppsDomain string
	// PreviewDomain is APP_ASSISTANT_PREVIEW_DOMAIN ("" = direct preview off): a direct-preview session
	// host is a session label under it.
	PreviewDomain string
	// Hosts is FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS: two more host shapes are decided as WHATWG decides them
	// instead of left unknown (`v1-models-origin-list` for an allow-list entry, `v1-models-origin-unparsed`
	// for a request's Origin): a special scheme's host already in canonical dotted-decimal IPv4 form
	// (four decimal octets 0-255, no leading zeros), which the host parser leaves as it is; and a host
	// holding a `,` (not a forbidden domain code point, so kept as written, lowercased), which is where
	// two origins pasted into one allow-list entry put it. A port that is not decimal digits up to the
	// path makes `new URL()` throw: such a value is invalid (normalizeOrigin's null, skipped).
	Hosts bool
}

// BlockOrigins decides setBlockCors's originAllowed for `[id]` (Allowed).
type BlockOrigins struct {
	// read returns the OauthClient allowedOrigins entries (ReadOauthClientOrigins).
	read func(context.Context) ([]string, error)
	// Log, when set, records why a read left the allow-list unknown (a failed read, or how many
	// entries were not normalized here): at most once per read, so once per blockOriginRetry or
	// BlockOriginCacheTTL. Never an entry's value.
	Log *slog.Logger
	now func() time.Time

	env        map[string]bool
	envUnknown int
	hosts      bool
	tunnel     *regexp.Regexp
	preview    string

	sf    singleflight.Group
	mu    sync.Mutex
	set   map[string]bool
	err   error
	until time.Time
}

// NewBlockOrigins returns the decision over c and the OauthClient entries read returns. now is the
// clock the cache is paced on (nil: the wall clock, never FEED_GO_EVAL_NOW's: it decides no answer's
// content, only when the list is read again).
func NewBlockOrigins(c BlockOriginsConfig, read func(context.Context) ([]string, error), now func() time.Time) *BlockOrigins {
	if now == nil {
		now = time.Now
	}
	b := &BlockOrigins{read: read, now: now, env: map[string]bool{}, hosts: c.Hosts}
	// envOrigins: split on commas, each part trimmed, empty parts skipped, then normalized.
	for _, part := range strings.Split(c.AllowedOrigins, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		switch norm, p := normalizeOriginWith(part, b.hosts); p {
		case originParsed:
			b.env[norm] = true
		case originUnknown:
			b.envUnknown++
		}
	}
	// devHostRegexForDomain: the domain escaped, the whole host anchored.
	b.tunnel = regexp.MustCompile(`^dev-[a-f0-9]{16}\.` + regexp.QuoteMeta(c.AppsDomain) + `$`)
	b.preview = strings.TrimSpace(c.PreviewDomain)
	return b
}

// EnvUnknown is how many BLOCK_ALLOWED_ORIGINS entries this service may normalize differently from
// the app: with any, the allow-list is never known (`v1-models-origin-list`).
func (b *BlockOrigins) EnvUnknown() int { return b.envUnknown }

// ReadOauthClientOrigins reads every OauthClient allowedOrigins entry from db (the replica, as the app
// reads it with dbRead).
func ReadOauthClientOrigins(db Querier) func(context.Context) ([]string, error) {
	return func(ctx context.Context) ([]string, error) {
		rows, err := db.Query(ctx, blockOriginsSQL)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var out []string
		for rows.Next() {
			var o string
			if err := rows.Scan(&o); err != nil {
				return nil, err
			}
			out = append(out, o)
		}
		return out, rows.Err()
	}
}

// Allowed reports whether setBlockCors accepts the request's Origin header values (nil when the
// request has none), or the fallback that hands the request back when that is not decided here.
func (b *BlockOrigins) Allowed(ctx context.Context, values []string) (bool, error) {
	switch len(values) {
	case 0:
		return false, nil
	case 1:
	default:
		// Node joins the lines into one value; not decided here.
		return false, errOriginUnparsed
	}
	if values[0] == "" {
		// `if (!origin) return false`.
		return false, nil
	}
	norm, p := normalizeOriginWith(values[0], b.hosts)
	switch p {
	case originInvalid:
		return false, nil
	case originUnknown:
		return false, errOriginUnparsed
	}
	set, err := b.allowList(ctx)
	if err != nil {
		return false, err
	}
	if set[norm] {
		return true, nil
	}
	if b.sessionShaped(norm) {
		return false, errOriginSession
	}
	return false, nil
}

// sessionShaped is sessionOriginAllowed up to its Redis read: an https origin with no port whose host
// isActiveSessionHost's shape check accepts. The direct-preview shape is read loosely (any host under
// the preview domain, not only a canonical session label): such a host is handed back either way.
func (b *BlockOrigins) sessionShaped(norm string) bool {
	host, ok := strings.CutPrefix(norm, "https://")
	if !ok || strings.Contains(host, ":") {
		return false
	}
	if b.tunnel.MatchString(host) {
		return true
	}
	return b.preview != "" && strings.HasSuffix(host, "."+b.preview)
}

// allowList is getAllowedOriginsAsync: the union of the BLOCK_ALLOWED_ORIGINS entries and the
// OauthClient ones, read at most once per BlockOriginCacheTTL, one read at a time.
func (b *BlockOrigins) allowList(ctx context.Context) (map[string]bool, error) {
	if b.envUnknown > 0 {
		return nil, errOriginList
	}
	b.mu.Lock()
	if b.now().Before(b.until) {
		set, err := b.set, b.err
		b.mu.Unlock()
		return set, err
	}
	b.mu.Unlock()
	// The read is shared by every request waiting on it, so it does not end with the request that
	// started it.
	ch := b.sf.DoChan("", func() (any, error) { return b.load(context.WithoutCancel(ctx)) })
	select {
	case <-ctx.Done():
		return nil, errOriginList
	case res := <-ch:
		if res.Err != nil {
			return nil, res.Err
		}
		return res.Val.(map[string]bool), nil //nolint:forcetypeassert // load returns only this type
	}
}

// load reads the OauthClient entries and stores the union for BlockOriginCacheTTL; a failed read, or
// an entry this service may normalize differently, is stored as errOriginList (a failed read for
// blockOriginRetry only).
func (b *BlockOrigins) load(ctx context.Context) (map[string]bool, error) {
	set, hold, err := b.readList(ctx)
	b.mu.Lock()
	b.set, b.err, b.until = set, err, b.now().Add(hold)
	b.mu.Unlock()
	return set, err
}

// readList is load's read: the union, or errOriginList, and how long to hold it.
func (b *BlockOrigins) readList(ctx context.Context) (map[string]bool, time.Duration, error) {
	if b.read == nil {
		return nil, blockOriginRetry, errOriginList
	}
	ctx, cancel := context.WithTimeout(ctx, blockOriginReadTimeout)
	defer cancel()
	entries, err := b.read(ctx)
	if err != nil {
		if b.Log != nil {
			b.Log.Warn("OauthClient allowedOrigins read failed: [id] requests with an Origin fall back (v1-models-origin-list)", "error_class", fallback.Class(err))
		}
		return nil, blockOriginRetry, errOriginList
	}
	set := maps.Clone(b.env)
	unknown := 0
	why := map[string]int{}
	for _, o := range entries {
		switch norm, p, w := normalizeOriginWhy(o, b.hosts); p {
		case originParsed:
			set[norm] = true
		case originUnknown:
			unknown++
			why[w]++
		}
	}
	if unknown > 0 {
		if b.Log != nil {
			// Counted per check, never an entry's value.
			b.Log.Warn("OauthClient allowedOrigins holds entries not normalized here: [id] requests with an Origin fall back (v1-models-origin-list)",
				"entries", unknown, "by_check", why)
		}
		return nil, BlockOriginCacheTTL, errOriginList
	}
	return set, BlockOriginCacheTTL, nil
}

// originParse is what normalizeOrigin decided.
type originParse int

const (
	// originParsed: the value is normalizeOrigin's.
	originParsed originParse = iota
	// originInvalid: `new URL()` throws, so normalizeOrigin is null (the origin is never allowed).
	originInvalid
	// originUnknown: not decided here.
	originUnknown
)

// originSchemeRe is the WHATWG URL parser's scheme start: without a base URL, a value that does not
// begin with one fails to parse.
var originSchemeRe = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.\-]*:`)

// originRe is the one shape normalized here (already lowercased): scheme, `//`, a host of ASCII
// letters, digits, `-` and `_` in non-empty dot-separated labels, an optional port, then nothing or a
// path, query or fragment.
var originRe = regexp.MustCompile(`^([a-z][a-z0-9+.\-]*)://([a-z0-9_\-]+(?:\.[a-z0-9_\-]+)*)(?::([0-9]*))?(?:[/?#].*)?$`)

// originCommaRe is originRe with `,` also allowed in a host label (FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS).
var originCommaRe = regexp.MustCompile(`^([a-z][a-z0-9+.\-]*)://([a-z0-9_,\-]+(?:\.[a-z0-9_,\-]+)*)(?::([0-9]*))?(?:[/?#].*)?$`)

// originBadPortRe is a host originCommaRe reads followed by a port holding a code point that is not a
// digit before the path, query or fragment (or a `\`, which ends a special scheme's port too): WHATWG's
// port state fails there, so `new URL()` throws.
var originBadPortRe = regexp.MustCompile(`^(?:https?|wss?|ftp)://[a-z0-9_,\-]+(?:\.[a-z0-9_,\-]+)*:[0-9]*[^0-9/?#\\]`)

// originUserinfo reports whether a value's authority (after `://`, up to the first `/`, `?`, `#` or
// `\\`) holds an `@`: WHATWG then reads what comes before it as userinfo, so a `:` there is no port.
func originUserinfo(lower string) bool {
	_, rest, ok := strings.Cut(lower, "://")
	if !ok {
		return false
	}
	if i := strings.IndexAny(rest, "/?#\\"); i >= 0 {
		rest = rest[:i]
	}
	return strings.Contains(rest, "@")
}

// specialPorts are the WHATWG special schemes' default ports (file, the other special scheme, is not
// normalized here).
var specialPorts = map[string]int{"http": 80, "https": 443, "ws": 80, "wss": 443, "ftp": 21}

// normalizeOrigin is block-scope.middleware.ts's normalizeOrigin: `new URL(raw)`, then
// `${protocol}//${host}` lowercased, or null when `new URL` throws. It is decided here only for the
// shape originRe matches with nothing WHATWG would rewrite in the host: a special scheme's host whose
// last label is a number (an IPv4 address, rewritten) or which holds an `xn--` label (checked as
// punycode), a userinfo, a percent-escape, a backslash, a tab or newline, any other byte, or a missing
// `//` are originUnknown.
func normalizeOrigin(raw string) (string, originParse) {
	return normalizeOriginWith(raw, false)
}

// canonicalIPv4 is a host WHATWG's IPv4 parser reads and serializes back unchanged: four decimal octets,
// each 0-255 with no leading zero.
var canonicalIPv4 = regexp.MustCompile(`^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$`)

// normalizeOriginWith is normalizeOrigin, with hosts also deciding the host shapes
// BlockOriginsConfig.Hosts names (a canonical IPv4 host, a comma in a special scheme's host, a port
// `new URL()` refuses).
func normalizeOriginWith(raw string, hosts bool) (string, originParse) {
	norm, p, _ := normalizeOriginWhy(raw, hosts)
	return norm, p
}

// normalizeOriginWhy is normalizeOriginWith, naming the check that left an unknown value unknown (a
// fixed word, never the value: the allow-list warning counts entries by it).
func normalizeOriginWhy(raw string, hosts bool) (string, originParse, string) {
	// The parser strips leading and trailing C0 controls and spaces, and every tab and newline.
	s := strings.TrimFunc(raw, func(r rune) bool { return r <= 0x20 })
	if strings.ContainsAny(s, "\t\n\r") {
		return "", originUnknown, "tab-newline"
	}
	// Any byte outside ASCII: WHATWG maps a non-ASCII host through IDNA (and the app reads a header's
	// bytes as latin1), while strings.ToLower below folds some runes to ASCII (U+0130 to `i`, U+212A to
	// `k`), so such a value would be read as an ASCII origin the app does not see.
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return "", originUnknown, "non-ascii"
		}
	}
	if !originSchemeRe.MatchString(s) {
		return "", originInvalid, ""
	}
	lower := strings.ToLower(s)
	m := originRe.FindStringSubmatch(lower)
	if m == nil && hosts {
		if originBadPortRe.MatchString(lower) && !originUserinfo(lower) {
			// The port state meets a code point that is neither a digit nor the path's start: failure.
			return "", originInvalid, ""
		}
		m = originCommaRe.FindStringSubmatch(lower)
	}
	if m == nil {
		return "", originUnknown, "shape"
	}
	scheme, host, port := m[1], m[2], m[3]
	if scheme == "file" {
		return "", originUnknown, "file"
	}
	def, special := specialPorts[scheme]
	if !special && strings.Contains(host, ",") {
		// An opaque host: not decided here.
		return "", originUnknown, "shape"
	}
	if special {
		labels := strings.Split(host, ".")
		last := labels[len(labels)-1]
		if (strings.HasPrefix(last, "0x") || strings.Trim(last, "0123456789") == "") && (!hosts || !canonicalIPv4.MatchString(host)) {
			if canonicalIPv4.MatchString(host) {
				return "", originUnknown, "ipv4"
			}
			return "", originUnknown, "numeric-host"
		}
		for _, l := range labels {
			if strings.HasPrefix(l, "xn--") {
				return "", originUnknown, "xn--"
			}
		}
	}
	norm := scheme + "://" + host
	if port != "" {
		digits := strings.TrimLeft(port, "0")
		if len(digits) > 5 {
			return "", originInvalid, ""
		}
		n := 0
		if digits != "" {
			n, _ = strconv.Atoi(digits)
		}
		if n > 65535 {
			return "", originInvalid, ""
		}
		if !special || n != def {
			norm += ":" + strconv.Itoa(n)
		}
	}
	return norm, originParsed, ""
}
