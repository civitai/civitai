package server

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// GenerationDataLoginFlag is the Node app's `generationDataRequiresLogin` feature flag
// (src/server/services/feature-flags.service.ts): while it is on for a request, a signed-out viewer
// is refused an image's generation data (prompt, settings, resources).
const GenerationDataLoginFlag = "generation-data-requires-login"

// generationDataColors are the values GenerationDataColor answers ("" is a host with no color): one
// evaluation of the flag is kept for each.
var generationDataColors = []string{"", "green", "blue", "red"}

// GenerationDataColor is the `domain` targeting property the Node app evaluates the flag with for a
// request to host: getRequestBoardDomainColor (src/server/utils/server-domain.ts, through
// buildFliptContext's `domain`), "" when it is undefined (the property is then omitted). A host with
// a port is "": Node compares the whole Host header, port included, with the configured hosts, which
// carry none, so it matches no color (its localhost fallback, for a localhost primary only, is a
// development setup and not reproduced).
func GenerationDataColor(host string, hosts browsing.HostColors, primaries map[string]string) string {
	if strings.Contains(host, ":") {
		return ""
	}
	return hosts.BoardColorOf(host, primaries)
}

// GenerationDataContext is the context the Node app evaluates the flag with for a signed-out request
// (fliptuser.AnonymousContext plus `domain` when the host has a color).
func GenerationDataContext(color, deploymentID string) map[string]string {
	ctx := fliptuser.AnonymousContext(deploymentID)
	if color != "" {
		ctx["domain"] = color
	}
	return ctx
}

// generationDataState is what this service knows of the flag for a request.
type generationDataState int

const (
	// generationDataOff: the flag is known off (or no gate is configured): nothing changes.
	generationDataOff generationDataState = iota
	// generationDataOn: the flag is known on: generation data is withheld from a signed-out viewer.
	generationDataOn
	// generationDataUnknown: the flag has not been read yet, or its last read is too old to trust; a
	// request it could change is handed back to the Node app, which reads the flag itself.
	generationDataUnknown
)

// GenerationDataGate reads GenerationDataLoginFlag in the background, once per color, as the entity
// `anonymous`: requests only read the last value, never wait on Flipt. That is the evaluation Node
// makes for a signed-out caller only. Node evaluates the flag for a signed-in caller (and for a banned
// session on the tRPC routes) as that user, which this does not reproduce: while the anonymous answer
// is on or unknown, such a request the flag could change is handed back (`generation-data-viewer`) and
// Node decides it.
type GenerationDataGate struct {
	byColor map[string]*flipt.Switch
}

// NewGenerationDataGate builds a gate whose switch for each color reads read(ctx, color).
func NewGenerationDataGate(read func(ctx context.Context, color string) (bool, error)) *GenerationDataGate {
	g := &GenerationDataGate{byColor: make(map[string]*flipt.Switch, len(generationDataColors))}
	for _, color := range generationDataColors {
		g.byColor[color] = flipt.NewSwitch(func(ctx context.Context) (bool, error) { return read(ctx, color) })
	}
	return g
}

// Switches is each color's switch, for the caller to set its error hooks and start.
func (g *GenerationDataGate) Switches() map[string]*flipt.Switch { return g.byColor }

// Start reads every color now and then every flipt.RefreshInterval, until ctx ends.
func (g *GenerationDataGate) Start(ctx context.Context) {
	for _, sw := range g.byColor {
		sw.Start(ctx)
	}
}

// state is the flag for color. A nil gate (no Flipt configured) is off: this service then behaves as
// it did before the flag existed.
func (g *GenerationDataGate) state(color string) generationDataState {
	if g == nil {
		return generationDataOff
	}
	sw := g.byColor[color]
	switch {
	case sw == nil:
		return generationDataUnknown
	case sw.On():
		return generationDataOn
	case sw.Off():
		return generationDataOff
	default:
		return generationDataUnknown
	}
}

// generationDataStateFor is the flag for a request to host.
func (s *Server) generationDataStateFor(host string) generationDataState {
	return s.GenerationData.state(GenerationDataColor(host, s.Hosts, s.HostPrimaries))
}

// infiniteMetaSelect decides an image.getInfinite `metaSelect` (Node's imageFeedInputForViewer). A
// signed-in viewer keeps it whatever the flag says. A banned session is signed out there (ctx.user is
// unset) but its flags are evaluated as its user, not as `anonymous`: while the anonymous answer is on
// or unknown it is handed back (`generation-data-viewer`). A signed-out viewer: dropped while the flag
// is on, kept while it is off, handed back while it is unknown (`generation-data-flag`).
func infiniteMetaSelect(state generationDataState, signedIn, banned bool) (keep bool, err error) {
	if signedIn {
		return true, nil
	}
	if banned && state != generationDataOff {
		return false, fallback.New("generation-data-viewer")
	}
	switch state {
	case generationDataOn:
		return false, nil
	case generationDataUnknown:
		return false, fallback.New("generation-data-flag")
	default:
		return true, nil
	}
}

// errV1MetaViewer is the `generation-data-viewer` hand-back: a signed-in or keyed caller whose flag
// evaluation this service does not make (FEED_GO_V1_IMAGES_SERVE_META_VIEWER off, or no per-viewer
// reader), which Node makes as that user.
func errV1MetaViewer() error { return fallback.New("generation-data-viewer") }

// v1MetaDecision decides a served `withMeta=true` request while the flag can change it, before any
// compute. Off: nothing to do. A signed-in or keyed caller (full: its credential holds the full scope,
// a cookie session always does) is decided on the flag as evaluated for its user with
// V1ImagesServeMetaViewer (v1MetaViewerDecision); without it, while the anonymous answer is on or
// unknown, it is handed back (`generation-data-viewer`): Node evaluates the flag as that user and
// counts that user's window. A signed-out caller while unknown is handed back (`generation-data-flag`);
// while on, precheckV1Meta reads its window first. true: the answer is marked for the count
// (chargeV1Meta).
func (s *Server) v1MetaDecision(ctx context.Context, r *http.Request, user *auth.SessionUser, full bool) (bool, error) {
	signedIn := user != nil && !user.Banned
	if signedIn && s.V1ImagesServeMetaViewer && s.GenerationDataViewer != nil {
		return s.v1MetaViewerDecision(ctx, r, user, full)
	}
	state := s.generationDataStateFor(r.Host)
	if state == generationDataOff {
		return false, nil
	}
	if signedIn {
		return false, errV1MetaViewer()
	}
	if state == generationDataUnknown {
		return false, fallback.New("generation-data-flag")
	}
	return s.precheckV1Meta(ctx, r, nil)
}

// v1MetaViewerDecision is v1MetaDecision for a signed-in or keyed caller, as Node's getFeatureFlags({
// user, req }) evaluates the flag for it: entity the user's id, buildFliptContext(user, host) (the
// session's targeting properties, and `domain` when the host has a color). Off, or a flag Flipt does
// not have (Node's static evaluation of `availability: []`): served uncounted, whatever the anonymous
// answer is. On: precheckV1Meta reads the user's window first. A moderator on a credential short of
// the full scope is evaluated as a plain user (restFlagSubject), as applySessionScope withholds its
// `isModerator`.
//
// An evaluation this service cannot make is answered on the per-color answer instead
// (v1MetaViewerUnreadDecision, DESIGN.md §20.5): a failed read (V1MetaViewerUnreadReadFailed: the
// client's deadline, a reset connection, UserFlag's ErrBackoff after one, the caller's own
// cancellation) and a targeting property of a type Node's session does not carry
// (V1MetaViewerUnreadTargetingDoubt: fliptuser.TargetFromSession's doubt). Either way the answer carries
// the same `meta`; the flag only decides whether it is counted. Both were handed back (`generation-data-viewer`) until Node's
// implementation was deleted (§20.5) and the hand-back became a 503. Each is counted
// (feed_go_v1_images_meta_viewer_unread_total).
func (s *Server) v1MetaViewerDecision(ctx context.Context, r *http.Request, user *auth.SessionUser, full bool) (bool, error) {
	// The caller is signed in (v1MetaDecision): restFlagSubject evaluates it as its user.
	entity, evalCtx, ok := s.restFlagSubject(r, user, full)
	if !ok {
		s.countV1MetaViewerUnread(V1MetaViewerUnreadTargetingDoubt)
		return s.v1MetaViewerUnreadDecision(ctx, r, user)
	}
	on, err := s.GenerationDataViewer.Enabled(ctx, entity, evalCtx)
	switch {
	case errors.Is(err, flipt.ErrFlagNotFound):
		return false, nil
	case err != nil:
		s.countV1MetaViewerUnread(V1MetaViewerUnreadReadFailed)
		return s.v1MetaViewerUnreadDecision(ctx, r, user)
	case !on:
		return false, nil
	}
	return s.precheckV1Meta(ctx, r, user)
}

// v1MetaViewerUnreadDecision decides a signed-in or keyed `withMeta=true` whose per-viewer evaluation
// could not be made (a failed or backed-off Flipt read, or a targeting doubt). It is answered here,
// never handed back (Node no longer answers /api/v1/images, so a hand-back is a 503), on the PER-COLOR
// answer this service already polls (generationDataStateFor): counted when the flag is known ON for the
// host's color, uncounted otherwise. That is closer to what Node actually did than its static fallback
// alone: Node evaluated the flag from an in-memory snapshot (isEnabledSync), so its per-request answer
// almost never failed, and the flag's rules target the domain color — so a signed-in request on a color
// where the flag is on was counted. When the color's answer is off or unknown, hasFeature's static
// evaluation of a flag declared `availability: []` (off) applies: uncounted. civitai/civitai#12990.
func (s *Server) v1MetaViewerUnreadDecision(ctx context.Context, r *http.Request, user *auth.SessionUser) (bool, error) {
	if s.generationDataStateFor(r.Host) == generationDataOn {
		return s.precheckV1Meta(ctx, r, user)
	}
	return false, nil
}

// The causes of a signed-in or keyed `withMeta=true` decided on the per-color answer because its
// per-viewer evaluation could not be made (v1MetaViewerDecision; feed_go_v1_images_meta_viewer_unread_total).
const (
	V1MetaViewerUnreadReadFailed     = "read-failed"
	V1MetaViewerUnreadTargetingDoubt = "targeting-doubt"
)

// V1MetaViewerUnreadCauses is every cause, each seeded at 0.
var V1MetaViewerUnreadCauses = []string{V1MetaViewerUnreadReadFailed, V1MetaViewerUnreadTargetingDoubt}

func (s *Server) countV1MetaViewerUnread(cause string) {
	if s.Metrics != nil {
		s.Metrics.V1ImagesMetaViewerUnread.WithLabelValues(EndpointV1Images, cause).Inc()
	}
}

// The `/api/v1/images?withMeta=true` limit while the flag is on (checkPublicApiRateLimit's
// `images-meta` family, src/server/utils/public-api-rate-limit.ts): a fixed window on the cache
// cluster under `public-api:rate-limit:images-meta:<bucket>`, per user when the request resolves to
// one, else per client address. The windows are Node's own keys, so both sides count one budget.
const (
	v1MetaRateUserMax = 120
	v1MetaRateIPMax   = 30
	v1MetaRateWindow  = 60 * time.Second
)

// v1MetaRateKey is checkPublicApiRateLimit's key and ceiling for the `images-meta` family. user is the
// session or key user getApiAuthSession resolved (nil or banned: none, as `whenBanned: 'anonymous'`).
// The address is resolveClientIp's first source, `cf-connecting-ip` (edgeClientIP); a request without
// one Node keys by another derivation, not reproduced: `v1-images-meta-rate-ip`.
func v1MetaRateKey(prefix string, h http.Header, user *auth.SessionUser) (string, int64, error) {
	prefix += "public-api:rate-limit:images-meta:"
	if user != nil && !user.Banned {
		return prefix + "user:" + strconv.Itoa(user.ID), v1MetaRateUserMax, nil
	}
	ip, ok := edgeClientIP(h)
	if !ok {
		return "", 0, fallback.New("v1-images-meta-rate-ip")
	}
	return prefix + "ip:" + ip, v1MetaRateIPMax, nil
}

// V1MetaCounter is the part of the cache client the `images-meta` windows use: RateCounter plus the
// read of a window's count before compute (precheckV1Meta) and the removal of a refund that outlived
// its window (refundV1Meta).
type V1MetaCounter interface {
	RateCounter
	Get(ctx context.Context, key string) *redis.StringCmd
	Del(ctx context.Context, keys ...string) *redis.IntCmd
}

// precheckV1Meta is the window's read before compute (user: the caller's user, nil signed out). No
// usable address or no store is handed back at once, as chargeV1Meta would after the compute. A window
// already at its ceiling costs no page read: handed back (`v1-images-meta-rate-limited`), or with
// V1ImagesAnswerMetaRateLimited counted as Node counts it and answered its 429 (v1MetaRefusal). charge
// is true when the answer is still to be counted (chargeV1Meta); false with no error only when this
// request was counted here and Node would serve it (the window's TTL unreadable after the count). A
// read error goes on to the compute, as Node fails open.
func (s *Server) precheckV1Meta(ctx context.Context, r *http.Request, user *auth.SessionUser) (charge bool, err error) {
	if s.V1MetaRate == nil {
		return false, fallback.New("v1-images-meta-rate-unconfigured")
	}
	key, max, err := v1MetaRateKey(s.V1MetaRateKeyPrefix, r.Header, user)
	if err != nil {
		return false, err
	}
	n, err := s.V1MetaRate.Get(ctx, key).Int64()
	if err != nil || n < max {
		return true, nil
	}
	if !s.V1ImagesAnswerMetaRateLimited {
		return false, fallback.New("v1-images-meta-rate-limited")
	}
	count, err := s.countV1Meta(ctx, key)
	if err != nil {
		// Node fails open and counts nothing: the compute goes on, counted after it as any other.
		return true, nil
	}
	if count <= max {
		// The window turned over between the read and the count: taken back, counted after the compute.
		s.refundV1Meta(ctx, key)
		return true, nil
	}
	if err := s.v1MetaRefusal(ctx, key); err != nil {
		return false, err
	}
	return false, nil
}

// v1MetaCharge is the viewer a `withMeta=true` answer is counted for (computed.v1Meta).
type v1MetaCharge struct{ user *auth.SessionUser }

// chargeV1Meta counts a served `withMeta=true` request while the flag is on for its caller, as
// checkFixedWindowWith does (countV1Meta). The public route runs it once the answer is computed, so a
// request handed back before that, or one a probe computes, is counted by Node alone. Past the
// ceiling: with V1ImagesAnswerMetaRateLimited the count stays and Node's 429 is answered
// (v1MetaRefusal); without it the charge is taken back and the request handed back
// (`v1-images-meta-rate-limited`): Node counts it and answers its 429. A store error serves the
// request uncounted, as Node fails open.
func (s *Server) chargeV1Meta(ctx context.Context, r *http.Request, user *auth.SessionUser) error {
	if s.V1MetaRate == nil {
		return fallback.New("v1-images-meta-rate-unconfigured")
	}
	key, max, err := v1MetaRateKey(s.V1MetaRateKeyPrefix, r.Header, user)
	if err != nil {
		return err
	}
	count, err := s.countV1Meta(ctx, key)
	if err != nil || count <= max {
		return nil
	}
	if s.V1ImagesAnswerMetaRateLimited {
		return s.v1MetaRefusal(ctx, key)
	}
	s.refundV1Meta(ctx, key)
	return fallback.New("v1-images-meta-rate-limited")
}

// countV1Meta counts one request on key as checkFixedWindowWith does: INCR, and the window's expiry
// set on the first request or re-asserted when lost.
func (s *Server) countV1Meta(ctx context.Context, key string) (int64, error) {
	count, err := s.V1MetaRate.Incr(ctx, key).Result()
	if err != nil {
		return 0, err
	}
	if count == 1 {
		s.V1MetaRate.Expire(ctx, key, v1MetaRateWindow)
	} else if ttl, err := s.V1MetaRate.TTL(ctx, key).Result(); err == nil && ttl < 0 {
		s.V1MetaRate.Expire(ctx, key, v1MetaRateWindow)
	}
	return count, nil
}

// refundV1Meta takes back one count on key.
func (s *Server) refundV1Meta(ctx context.Context, key string) {
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	if n, err := s.V1MetaRate.Decr(rctx, key).Result(); err == nil && n <= 0 {
		// The window expired between the count and the refund: the DECR made a key with no expiry.
		s.V1MetaRate.Del(rctx, key)
	}
}

// v1MetaRateLimitedMessage is the images route's sendRestRateLimited message.
const v1MetaRateLimitedMessage = "Rate limit exceeded, please retry shortly."

// v1MetaRefusal is Node's 429 for a request counted past its window (key): checkFixedWindowWith's
// retry time (the key's TTL after the count, in whole seconds, when positive; else the window's), as
// sendRestRateLimited writes it (v1MetaRateLimitedAnswer), over the `v1-images-meta-rate-limited`
// hand-back. nil when the TTL cannot be read: Node's limiter then fails open and serves the request,
// which stays counted.
func (s *Server) v1MetaRefusal(ctx context.Context, key string) error {
	ttl, err := s.V1MetaRate.TTL(ctx, key).Result()
	if err != nil {
		return nil
	}
	secs := int64(v1MetaRateWindow / time.Second)
	if ttl >= time.Second {
		secs = int64(ttl / time.Second)
	}
	now := time.Now
	if s.v1MetaNow != nil {
		now = s.v1MetaNow
	}
	return nodeanswer.Wrap(fallback.New("v1-images-meta-rate-limited"), v1MetaRateLimitedAnswer(secs, now()))
}

// v1MetaRateLimitedAnswer is sendRestRateLimited(res, v1MetaRateLimitedMessage, rateLimitMetaFor(secs))
// at now: `Retry-After: <secs>`, noStore's Cache-Control, and JSON.stringify of restErrorBody's
// `{ error, message, code }` with `rateLimit: { retryAfterSeconds, retryAt }` (retryAt is
// Date.toISOString of now plus secs: UTC, milliseconds).
func v1MetaRateLimitedAnswer(secs int64, now time.Time) nodeanswer.Answer {
	return nodeanswer.Answer{
		Kind: nodeanswer.V1ImagesMetaRateLimited, Status: http.StatusTooManyRequests,
		Body: restRateLimitedBody(v1MetaRateLimitedMessage, secs, now), CacheControl: restNoStore,
		RetryAfter: strconv.FormatInt(secs, 10),
	}
}

// restNoStore is noStore's Cache-Control (src/server/utils/endpoint-helpers.ts).
const restNoStore = "no-store, max-age=0"

// restRateLimitedBody is sendRestRateLimited's body for message (a constant with no character
// JSON.stringify escapes) and rateLimitMetaFor(secs) at now: JSON.stringify of restErrorBody's
// `{ error, message, code }` with `rateLimit: { retryAfterSeconds, retryAt }` (retryAt is
// Date.toISOString of now plus secs: UTC, milliseconds).
func restRateLimitedBody(message string, secs int64, now time.Time) []byte {
	n := strconv.FormatInt(secs, 10)
	retryAt := now.Add(time.Duration(secs) * time.Second).UTC().Format("2006-01-02T15:04:05.000Z")
	return []byte(`{"error":"` + message + `","message":"` + message +
		`","code":"TOO_MANY_REQUESTS","rateLimit":{"retryAfterSeconds":` + n + `,"retryAt":"` + retryAt + `"}}`)
}

// v1MetaChargedError is an error computeV1For returns after it marked the request for the
// `images-meta` count (v1MetaDecision): Node's handler counts the request before its paging guard and
// before the page is read, so an answer of Node's own that comes after the count (the paging 429, the
// cursor and feed-refused 400s, the username 404) is a counted request there. The public route counts
// it here when it writes that answer itself (chargeV1MetaFixed); a hand-back is counted by Node.
type v1MetaChargedError struct {
	err    error
	charge v1MetaCharge
}

func (e *v1MetaChargedError) Error() string { return e.err.Error() }

// Unwrap is the error itself, so fallback.Reason and nodeanswer.From read through the mark.
func (e *v1MetaChargedError) Unwrap() error { return e.err }

// withV1MetaCharge marks err (non-nil) as returned after the count was decided for user; err itself
// when the request was not marked.
func withV1MetaCharge(err error, marked bool, user *auth.SessionUser) error {
	if !marked {
		return err
	}
	return &v1MetaChargedError{err: err, charge: v1MetaCharge{user: user}}
}

// chargeV1MetaFixed counts a marked request (v1MetaChargedError) whose fixed answer the public route is
// about to write (v1FixedAnswer), as chargeV1Meta counts a served one. Past the ceiling Node answers
// its 429 instead of the fixed answer: chargeV1Meta's own result (the 429, or the hand-back) replaces
// err. An unmarked error, or one the route hands back, is returned as it is.
func (s *Server) chargeV1MetaFixed(ctx context.Context, r *http.Request, err error) error {
	var marked *v1MetaChargedError
	if !errors.As(err, &marked) {
		return err
	}
	if _, ok := s.v1FixedAnswer(r, EndpointV1Images, err); !ok {
		return err
	}
	if cerr := s.chargeV1Meta(ctx, r, marked.charge.user); cerr != nil {
		return cerr
	}
	return err
}
