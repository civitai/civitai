package server

import (
	"context"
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
// its window (chargeV1Meta).
type V1MetaCounter interface {
	RateCounter
	Get(ctx context.Context, key string) *redis.StringCmd
	Del(ctx context.Context, keys ...string) *redis.IntCmd
}

// v1MetaDecision decides a served `withMeta=true` request while the flag can change it, before any
// compute. Off: nothing to do. A signed-in or keyed caller while the anonymous answer is on or unknown
// is handed back (`generation-data-viewer`): Node evaluates the flag as that user and counts that
// user's window. A signed-out caller while unknown is handed back (`generation-data-flag`); while on,
// precheckV1Meta reads its window first, and the answer is marked for the count (true).
func (s *Server) v1MetaDecision(ctx context.Context, r *http.Request, user *auth.SessionUser) (bool, error) {
	state := s.generationDataStateFor(r.Host)
	if state == generationDataOff {
		return false, nil
	}
	if user != nil && !user.Banned {
		return false, fallback.New("generation-data-viewer")
	}
	if state == generationDataUnknown {
		return false, fallback.New("generation-data-flag")
	}
	if err := s.precheckV1Meta(ctx, r); err != nil {
		return false, err
	}
	return true, nil
}

// precheckV1Meta is the signed-out window's read before compute: no usable address, no store, or a
// window already at its ceiling is handed back at once (as chargeV1Meta would hand it back after the
// compute), so such a request costs no page read here. It counts nothing. A read error goes on to the
// compute, as Node fails open.
func (s *Server) precheckV1Meta(ctx context.Context, r *http.Request) error {
	if s.V1MetaRate == nil {
		return fallback.New("v1-images-meta-rate-unconfigured")
	}
	key, max, err := v1MetaRateKey(s.V1MetaRateKeyPrefix, r.Header, nil)
	if err != nil {
		return err
	}
	n, err := s.V1MetaRate.Get(ctx, key).Int64()
	if err == nil && n >= max {
		return fallback.New("v1-images-meta-rate-limited")
	}
	return nil
}

// v1MetaCharge is the viewer a `withMeta=true` answer is counted for (computed.v1Meta).
type v1MetaCharge struct{ user *auth.SessionUser }

// chargeV1Meta counts a served `withMeta=true` request while the flag is on, as checkFixedWindowWith
// does (INCR, the window's expiry set on the first request or re-asserted when lost). The public
// route runs it once the answer is computed, so a request handed back before that, or one a probe
// computes, is counted by Node alone. Past the ceiling the charge is taken back and the request
// handed back (`v1-images-meta-rate-limited`): Node counts it and answers its 429. A store error
// serves the request uncounted, as Node fails open.
func (s *Server) chargeV1Meta(ctx context.Context, r *http.Request, user *auth.SessionUser) error {
	if s.V1MetaRate == nil {
		return fallback.New("v1-images-meta-rate-unconfigured")
	}
	key, max, err := v1MetaRateKey(s.V1MetaRateKeyPrefix, r.Header, user)
	if err != nil {
		return err
	}
	count, err := s.V1MetaRate.Incr(ctx, key).Result()
	if err != nil {
		return nil
	}
	if count == 1 {
		s.V1MetaRate.Expire(ctx, key, v1MetaRateWindow)
	} else if ttl, err := s.V1MetaRate.TTL(ctx, key).Result(); err == nil && ttl < 0 {
		s.V1MetaRate.Expire(ctx, key, v1MetaRateWindow)
	}
	if count <= max {
		return nil
	}
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	if n, err := s.V1MetaRate.Decr(rctx, key).Result(); err == nil && n <= 0 {
		// The window expired between the count and the refund: the DECR made a key with no expiry.
		s.V1MetaRate.Del(rctx, key)
	}
	return fallback.New("v1-images-meta-rate-limited")
}
