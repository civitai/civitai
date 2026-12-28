package server

import (
	"context"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/civitai/civitai/apps/feed-go/internal/apipolicy"
	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The fixed answers (DESIGN.md §6.3): a request the Node app answers with a response the request alone
// decides — a 405, a CORS preflight, a 401, a paging guard's 429, a refused feed cursor's 400 — is
// written here instead of handed back, each behaviour behind its own default-off switch
// (fixedAnswerOn). The fallback that carries the answer (nodeanswer.Error) is unchanged, so with the
// switch off the request is handed back with the same reason as before, and the shadow counts it as
// it always did.

// OutcomeFixedAnswer is the feed_go_requests_total outcome of a public request answered here with a
// fixed Node answer: neither `served` (nothing was computed) nor `fallback` (nothing went to the app).
// Serve mode, every public route (site search's is the profanity refusal, writeSearchRefusal).
const OutcomeFixedAnswer = "fixed_answer"

// attrFixedAnswer is the span attribute naming which fixed answer was written (nodeanswer.Kind).
var attrFixedAnswer = attribute.Key("feed_go.fixed_answer")

// attrErrorRef is the span attribute carrying the errorRef of a fixed 5xx answer (trpc.WriteAppError).
var attrErrorRef = attribute.Key("feed_go.error_ref")

// fixedAnswerOn reports whether the switch of a fixed answer's kind is on.
func (s *Server) fixedAnswerOn(k nodeanswer.Kind) bool {
	switch k {
	case nodeanswer.V1ModelsMethod:
		return s.V1ModelsAnswerMethod
	case nodeanswer.V1ModelsIDMethod:
		return s.V1ModelsIDServeMethods
	case nodeanswer.V1ModelVersionsMethod:
		return s.V1ModelVersionsAnswerMethod
	case nodeanswer.V1ImagesMethod:
		return s.V1ImagesServeMethods
	case nodeanswer.V1ModelsAuthedOnly:
		return s.V1ModelsAnswerAuthOnly
	case nodeanswer.V1ModelsOwnListUnauthorized:
		// A scoped key's (V1ModelsServeOwnList) and a credential's that stands for no session
		// (V1ModelsAnswerKeyOwnListNoSession): the same 401.
		return s.V1ModelsServeOwnList || s.V1ModelsAnswerKeyOwnListNoSession
	case nodeanswer.V1ModelsPageLimit:
		return s.V1ModelsAnswerPageLimit
	case nodeanswer.V1ModelsInputInvalid:
		// Marked only for the issue kinds whose switch is on (v1models.Config.AnswersInput).
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.AnswersInput()
	case nodeanswer.V1ModelsQueryPage:
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.AnswerQuery
	case nodeanswer.V1ModelsRecentlyAdded:
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.AnswerSortRecentlyAdded
	case nodeanswer.V1ModelsUserNotFound:
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.ServeUsernameMiss
	case nodeanswer.V1ModelsMalformed:
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.AnswerMalformed
	case nodeanswer.V1ModelsCursorRefused:
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.AnswerCursor
	case nodeanswer.V1ModelsIDInvalid:
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.AnswerID
	case nodeanswer.V1ModelsAvailabilityPrivate:
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.ServeAvailability
	case nodeanswer.V1ModelsSearchOverloaded:
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.AnswerSearchBusy
	case nodeanswer.V1ModelsIDsRefused:
		// Marked only with the ids answers on (v1models.ListPorts.AnswerIDs, FEED_GO_V1_MODELS_ANSWER_IDS).
		return s.V1Models != nil && s.V1Models.Deps != nil && s.V1Models.Deps.Config.AnswerIDs
	case nodeanswer.V1ImagesPageLimit:
		return s.V1ImagesAnswerPageLimit
	case nodeanswer.V1ImagesFeedRefused:
		return s.V1ImagesAnswerFeedRefused
	case nodeanswer.V1ImagesInputInvalid:
		// Marked only for the issue kinds whose switch is on (feed.V1Ports.AnswersInput).
		return s.V1 != nil && s.V1.Ports.AnswersInput()
	case nodeanswer.V1ImagesCursor:
		return s.V1ImagesAnswerCursor
	case nodeanswer.V1ImagesUserNotFound:
		return s.V1ImagesServeUsernameMiss
	case nodeanswer.V1ImagesMetaRateLimited:
		return s.V1ImagesAnswerMetaRateLimited
	case nodeanswer.TRPCOrigin:
		return s.TRPCAnswerOrigin
	case nodeanswer.GetAllInputPage:
		// Marked only with the port on (modelfeed.Ports.Page, FEED_GO_GETALL_SERVE_INPUT_PAGE).
		return s.Models != nil && s.Models.Config.Ports.Page
	case nodeanswer.GetAllInputNull:
		// Marked only with the port on (modelfeed.Ports.NullParity, FEED_GO_GETALL_NULL_PARITY).
		return s.Models != nil && s.Models.Config.Ports.NullParity
	case nodeanswer.InfiniteNoInput:
		return s.InfiniteServeInputEnvelope
	case nodeanswer.TRPCMalformed:
		return s.TRPCAnswerMalformed
	case nodeanswer.GallerySort:
		// Marked only with the port on (feed.GalleryPorts.UnmappedSorts).
		return s.galleryPorts().UnmappedSorts
	case nodeanswer.SearchMethod:
		return s.SearchAnswerMethod
	case nodeanswer.SearchInvalid:
		return s.SearchAnswerInvalid
	case nodeanswer.SearchUpstreamRejection:
		return s.SearchAnswerUpstreamRejection
	case nodeanswer.SearchRateLimited:
		return s.SearchAnswerRateLimited
	case nodeanswer.SearchBodyParser:
		return s.SearchAnswerBodyParser
	case nodeanswer.InfiniteFeedRefused:
		return s.InfiniteAnswerFeedRefused
	case nodeanswer.InfiniteUserNotFound:
		return s.InfiniteServeUsernameMiss
	case nodeanswer.InfiniteInputSort:
		return s.InfiniteAnswerInputSort
	case nodeanswer.InfiniteInputNull:
		return s.InfiniteNullParity
	case nodeanswer.InfiniteKeyScope:
		return s.InfiniteServeCredential
	case nodeanswer.GetAllKeyScope:
		return s.GetAllServeCredential
	case nodeanswer.GenerationDataKeyScope:
		return s.GenerationDataServeAPIKey
	case nodeanswer.GetAllUserNotFound:
		return s.GetAllServeUsernameMiss
	case nodeanswer.GetAllPublishedBoundRefused:
		// Marked only with the port on (modelfeed.Ports.PublishedRange,
		// FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE).
		return s.Models != nil && s.Models.Config.Ports.PublishedRange
	case nodeanswer.SearchBanned:
		return s.SearchAnswerBanned
	}
	return false
}

// v1FixedKinds are the kinds each REST route can answer; any other kind on that route is handed back.
var v1FixedKinds = map[string][]nodeanswer.Kind{
	EndpointV1Models: {
		nodeanswer.V1ModelsMethod, nodeanswer.V1ModelsAuthedOnly, nodeanswer.V1ModelsOwnListUnauthorized, nodeanswer.V1ModelsPageLimit,
		nodeanswer.V1ModelsInputInvalid, nodeanswer.V1ModelsQueryPage, nodeanswer.V1ModelsRecentlyAdded,
		nodeanswer.V1ModelsUserNotFound, nodeanswer.V1ModelsMalformed, nodeanswer.V1ModelsCursorRefused, nodeanswer.V1ModelsAvailabilityPrivate,
		nodeanswer.V1ModelsIDsRefused, nodeanswer.V1ModelsSearchOverloaded,
	},
	EndpointV1ModelsID:      {nodeanswer.V1ModelsIDMethod, nodeanswer.V1ModelsIDInvalid},
	EndpointV1ModelVersions: {nodeanswer.V1ModelVersionsMethod},
	EndpointV1Images: {
		nodeanswer.V1ImagesMethod, nodeanswer.V1ImagesPageLimit, nodeanswer.V1ImagesFeedRefused,
		nodeanswer.V1ImagesInputInvalid, nodeanswer.V1ImagesCursor, nodeanswer.V1ImagesUserNotFound,
		nodeanswer.V1ImagesMetaRateLimited,
	},
}

// answerV1Fixed writes the fixed answer err carries on a REST route (writeV1Fixed) when its switch is
// on and the route answers that kind, counts it (outcome fixed_answer) and reports true; otherwise it
// does nothing and reports false, and the request is handed back as before. A conditional request
// whose headers Next's fresh reads differently from v1models.Fresh is handed back too: the answer
// carries an ETag (a preflight excepted), so Next may answer it 304.
func (s *Server) answerV1Fixed(ctx context.Context, span trace.Span, start time.Time, w http.ResponseWriter, r *http.Request, endpoint string, err error) bool {
	a, ok := s.v1FixedAnswer(r, endpoint, err)
	if !ok {
		return false
	}
	writeV1Fixed(w, r, a)
	s.countFixed(ctx, span, start, endpoint, a, err)
	if endpoint == EndpointV1Images {
		for _, p := range a.Ports {
			s.countV1ImagesPort(p, V1ImagesPortAnswered)
		}
	}
	return true
}

// v1FixedAnswer is the fixed answer answerV1Fixed writes for err on a REST route, and whether it
// writes one: err carries one (nodeanswer.From), its switch is on, the route answers that kind, and the
// request is not a conditional one whose headers Next's fresh reads differently (a preflight excepted).
func (s *Server) v1FixedAnswer(r *http.Request, endpoint string, err error) (nodeanswer.Answer, bool) {
	a, ok := nodeanswer.From(err)
	if !ok || !s.fixedAnswerOn(a.Kind) || !slices.Contains(v1FixedKinds[endpoint], a.Kind) {
		return nodeanswer.Answer{}, false
	}
	if !a.Preflight && v1models.ConditionalUnsupported(r.Header) {
		return nodeanswer.Answer{}, false
	}
	return a, true
}

// countFixed counts a fixed answer: outcome fixed_answer, and on the span its kind and the fallback
// reason it stood in for.
func (s *Server) countFixed(ctx context.Context, span trace.Span, start time.Time, endpoint string, a nodeanswer.Answer, err error) {
	setOutcome(span, OutcomeFixedAnswer)
	if span.IsRecording() {
		span.SetAttributes(attrFixedAnswer.String(string(a.Kind)), attrReason.String(fallback.Reason(err)))
	}
	s.Metrics.Requests.WithLabelValues(endpoint, "serve", OutcomeFixedAnswer).Inc()
	tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, "serve", OutcomeFixedAnswer), time.Since(start).Seconds())
}

// writeV1Fixed writes a REST fixed answer as the Node route does: the status, the headers
// v1models.FixedHeaders gives it (the request's credential form and verified-crawler header decide
// the wrapper's Vary and Cache-Control), and the body under res.json's Content-Type; a preflight has
// no body and no Content-Type. An answer with a body has Next's ETag, and a conditional request that
// ETag satisfies gets Next's 304, as writeV1Models writes it (whatever the status the route set).
// Plus X-Feed-Go-Served: go. X-Handled-By (the app's pod name) is not written, as on every answer.
func writeV1Fixed(w http.ResponseWriter, r *http.Request, a nodeanswer.Answer) {
	in := v1models.HeaderInput{
		Credentialed:    v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery),
		VerifiedCrawler: verifiedCrawler(r),
	}
	h := w.Header()
	etag := ""
	for _, x := range v1models.FixedHeaders(in, a.Body, a.CacheControl, a.Preflight) {
		h.Set(x.Name, x.Value)
		if x.Name == "ETag" {
			etag = x.Value
		}
	}
	if a.BlockCORS {
		// setBlockCors's one header PublicEndpoint does not set again (v1models.BlockOrigins).
		h.Set("Access-Control-Expose-Headers", v1models.BlockCORSExposeHeaders)
	}
	if a.RetryAfter != "" {
		// sendRestRateLimited's own header (the images-meta 429).
		h.Set("Retry-After", a.RetryAfter)
	}
	h.Set(ServedByHeader, ServedByGo)
	if a.Preflight {
		h.Set("Content-Length", "0")
		w.WriteHeader(a.Status)
		return
	}
	if v1models.Fresh(r.Header, etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(a.Body)))
	w.WriteHeader(a.Status)
	_, _ = w.Write(a.Body) //nolint:gosec // G705: a constant JSON body under application/json, not reflected input
}

// v1MethodPreflight and v1MethodNotAllowed are the two answers an endpoint wrapper gives a method it
// does not take, before the wrapper's own Cache-Control write: so with the API policy's default
// (getApiDefaultResponseHeaders), which every /api/v1 answer starts with.
func v1MethodPreflight(k nodeanswer.Kind) nodeanswer.Answer {
	return nodeanswer.Answer{Kind: k, Status: http.StatusOK, CacheControl: apipolicy.PrivateCacheControl(), Preflight: true}
}

func v1MethodNotAllowed(k nodeanswer.Kind) nodeanswer.Answer {
	return nodeanswer.Answer{
		Kind: k, Status: http.StatusMethodNotAllowed, Body: []byte(nodeanswer.MethodNotAllowedBody),
		CacheControl: apipolicy.PrivateCacheControl(),
	}
}

// errMethod is the `method` fallback: a REST request whose method the route does not compute.
func errMethod() error { return fallback.New("method") }

// v1Method decides a public REST request's method before anything else is read (serving only; the
// shadow only ever sees a GET). A GET is r. Otherwise, by route and with its switch on:
//
//   - `/api/v1/models` (MixedAuthEndpoint, ['GET']), V1ModelsAnswerMethod: OPTIONS is the CORS
//     preflight's 200, any other method the wrapper's 405; neither reads a credential, so both are
//     answered whatever the request carries (its credential form only picks the Vary). The same for
//     `/api/v1/model-versions/{id}` (the same wrapper and methods), V1ModelVersionsAnswerMethod;
//   - `/api/v1/models/{id}` (PublicEndpoint, no method gate, under withBlockScope),
//     V1ModelsIDServeMethods: HEAD and a POST run the handler as a GET does, so they
//     are computed as a GET (a clone of r with that method; net/http drops a HEAD's body); OPTIONS is
//     the preflight's 200 when withBlockScope passes it through: no Authorization (a bearer is a block
//     token the middleware verifies first) and no Origin (an allowed origin's preflight is the
//     middleware's 204, decided from the database), or with V1ModelsIDServeOriginPreflight an Origin
//     the block-app allow-list does not accept (v1ModelsIDPreflightOrigin);
//   - `/api/v1/images` (PublicEndpoint, no method gate, no middleware), V1ImagesServeMethods: HEAD and
//     an empty POST as a GET; OPTIONS is the preflight's 200 whatever the request carries.
//
// Each only for a request Next's body parser cannot refuse (bodyless): the API resolver parses the
// body before the route runs, whatever the method, and answers a 400 (JSON it cannot parse, a charset
// it cannot decode) or a 413 (past its size limit) first, so a request with a body, or naming a
// charset other than UTF-8, stays `method`. Every other case is `method`, as before. A returned error
// is final: an answer (nodeanswer.Error over `method`), or the fallback.
func (s *Server) v1Method(r *http.Request, endpoint string) (*http.Request, error) {
	if r.Method == http.MethodGet {
		return r, nil
	}
	var on bool
	switch endpoint {
	case EndpointV1Models:
		on = s.V1ModelsAnswerMethod
	case EndpointV1ModelsID:
		on = s.V1ModelsIDServeMethods
	case EndpointV1Images:
		on = s.V1ImagesServeMethods
	case EndpointV1ModelVersions:
		on = s.V1ModelVersionsAnswerMethod
	}
	// Next's API resolver parses the body before any route code runs, whatever the method, and can
	// answer first (a 400 for JSON it cannot parse or a charset it cannot decode, a 413 past its size
	// limit), so only a request it cannot refuse is decided here (bodyless).
	images := endpoint == EndpointV1Images
	other := (images && s.V1ImagesServeOtherMethods) || (endpoint == EndpointV1ModelsID && s.V1ModelsIDServeOtherMethods)
	if !on || !bodyless(r) {
		if on && other && images {
			// FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS: a body Next's parser reads before the handler.
			s.countV1ImagesPort(V1ImagesPortOtherMethods, V1ImagesPortHandedBack)
			return nil, fallback.New("method-body")
		}
		return nil, errMethod()
	}
	switch endpoint {
	case EndpointV1Models, EndpointV1ModelVersions:
		// Both MixedAuthEndpoint with ['GET']: the same preflight and 405, each under its own kind.
		k := nodeanswer.V1ModelsMethod
		if endpoint == EndpointV1ModelVersions {
			k = nodeanswer.V1ModelVersionsMethod
		}
		if r.Method == http.MethodOptions {
			return nil, nodeanswer.Wrap(errMethod(), v1MethodPreflight(k))
		}
		return nil, nodeanswer.Wrap(errMethod(), v1MethodNotAllowed(k))
	case EndpointV1ModelsID:
		if r.Method == http.MethodOptions {
			if len(r.Header.Values("Authorization")) > 0 {
				return nil, errMethod()
			}
			if origins := r.Header.Values("Origin"); len(origins) > 0 {
				if err := s.v1ModelsIDPreflightOrigin(r, origins); err != nil {
					return nil, err
				}
			}
			return nil, nodeanswer.Wrap(errMethod(), v1MethodPreflight(nodeanswer.V1ModelsIDMethod))
		}
	case EndpointV1Images:
		if r.Method == http.MethodOptions {
			return nil, nodeanswer.Wrap(errMethod(), v1MethodPreflight(nodeanswer.V1ImagesMethod))
		}
	}
	if r.Method == http.MethodHead || r.Method == http.MethodPost {
		return asGet(r), nil
	}
	if other {
		// PublicEndpoint has no method gate: the handler runs a bodyless PUT, PATCH or DELETE as it runs
		// a GET (nothing it reads depends on the method).
		switch r.Method {
		case http.MethodPut, http.MethodPatch, http.MethodDelete:
			if images {
				s.countV1ImagesPort(V1ImagesPortOtherMethods, V1ImagesPortAnswered)
			}
			return asGet(r), nil
		}
		if images {
			s.countV1ImagesPort(V1ImagesPortOtherMethods, V1ImagesPortHandedBack)
			return nil, fallback.New("method-other")
		}
	}
	return nil, errMethod()
}

// v1ModelsIDPreflightOrigin decides an `[id]` preflight (OPTIONS, no Authorization) that carries an
// Origin, with V1ModelsIDServeOriginPreflight on: withBlockScope's setBlockCors answers it itself (a
// 204 with its own CORS headers) only for an origin its originAllowed accepts, and otherwise passes it
// through untouched to PublicEndpoint, whose addCorsHeaders writes the preflight's 200 without reading
// the Origin (allowCredentials is off): the same answer a preflight with no Origin gets. So nil (that
// 200) for an origin the block-app allow-list does not accept (v1models.BlockOrigins.Allowed, the
// decision GET makes under FEED_GO_V1_MODELS_SERVE_ORIGIN); an accepted origin's 204 is not written
// here (`method`), and an Origin that decision does not make is handed back under its own reason
// (`v1-models-origin-unparsed`, `-list`, `-session`). With the switch off, or the decision not
// available, every such preflight is `method`, as before.
func (s *Server) v1ModelsIDPreflightOrigin(r *http.Request, origins []string) error {
	if !s.V1ModelsIDServeOriginPreflight || !s.V1ModelsServeOrigin || s.BlockOrigins == nil {
		return errMethod()
	}
	allowed, err := s.BlockOrigins.Allowed(r.Context(), origins)
	if err != nil {
		return err
	}
	if allowed {
		// setBlockCors's own 204: not written here.
		return errMethod()
	}
	return nil
}

// bodyless reports whether Next's body parser cannot refuse r: it declares no body (no Content-Length
// above 0, no Transfer-Encoding) and names no charset other than UTF-8 (parseBody decodes even an
// empty body with the Content-Type's charset, and refuses one it does not support; a Content-Type it
// cannot parse is read as text/plain, UTF-8).
func bodyless(r *http.Request) bool {
	if r.ContentLength != 0 || len(r.TransferEncoding) > 0 {
		return false
	}
	for _, ct := range r.Header.Values("Content-Type") {
		if _, params, err := mime.ParseMediaType(ct); err == nil {
			if cs, ok := params["charset"]; ok && !strings.EqualFold(cs, "utf-8") {
				return false
			}
		} else if strings.Contains(strings.ToLower(ct), "charset") {
			// Not parsed here: whether Next's parser reads a charset from it is not decided here.
			return false
		}
	}
	return true
}

// asGet is a copy of r as a GET with no body, for the computes, which compute GETs only.
func asGet(r *http.Request) *http.Request {
	g := r.Clone(r.Context())
	g.Method = http.MethodGet
	g.Body = http.NoBody
	g.ContentLength = 0
	return g
}

// trpcOriginError is the TRPCError isAcceptableOrigin (src/server/trpc.ts) throws.
var trpcOriginError = trpc.Error{
	Code:       "UNAUTHORIZED",
	HTTPStatus: http.StatusUnauthorized,
	Message:    "Please use the public API instead: https://developer.civitai.com/",
}

// errOriginFor is the `origin` fallback of a tRPC request whose origin the allow-list does not hold
// and which carries no API key, marked with the app's 401 when that is the app's answer whatever its
// state: a production build (createContext's `acceptableOrigin = !isProd || isBearerAuth ||
// isAllowedOriginRequest(req)`; the switch is only for a deployment in front of one), a GET (another
// method is refused by tRPC before any middleware), unbatched (a batch answers an array), and no
// credential at all (no Authorization, no `?token=`, no session cookie: createContext resolves a
// session first, which may write a cookie; a bearer may resolve to an API key, which the app accepts
// from any origin), and an Origin and Referer this service reads the host of as the app does
// (originHeadersDecided). With an empty allow-list nothing is marked: every origin would be refused.
//
// The fallback's safe detail names the branch (originUndecided), so the hand-backs left can be split
// by shape: `no-credential` is the decided one (the 401, a fallback only with TRPCAnswerOrigin off).
func (s *Server) errOriginFor(r *http.Request) error {
	if why := originUndecided(s.AllowedOrigins, r); why != "" {
		fb := fallback.Safef("origin", "%s", why)
		// A session cookie alone: the app resolves it, then refuses the origin (TRPCAnswerMalformed).
		if why == "credential-cookie" && originRefusedCertain(s.AllowedOrigins, r, true) {
			return originMalformed(fb)
		}
		return fb
	}
	err := fallback.Safef("origin", "%s", "no-credential")
	return nodeanswer.Wrap(err, nodeanswer.Answer{Kind: nodeanswer.TRPCOrigin, Status: http.StatusUnauthorized})
}

// originUndecided names the first reason errOriginFor cannot write the app's 401 for r, or "" when it
// can: an empty allow-list (`no-allowlist`), a method other than GET (`method`), a batch (`batch`), a
// caller credential (`credential-cookie`, `credential-token` or `credential-authorization`: the app
// resolves it first), or an Origin or Referer this service does not read as the app does (`headers`).
// Each value is a fixed string, safe to log.
func originUndecided(allowed map[string]bool, r *http.Request) string {
	switch {
	case len(allowed) == 0:
		return "no-allowlist"
	case r.Method != http.MethodGet:
		return "method"
	case batched(r.URL):
		return "batch"
	case v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery):
		switch {
		case v1models.HasSessionCookie(r.Header):
			return "credential-cookie"
		case auth.AnyQueryToken(r.URL.RawQuery):
			return "credential-token"
		}
		return "credential-authorization"
	case !originHeadersDecided(r.Header):
		return "headers"
	}
	return ""
}

// originHeadersDecided reports whether AcceptableOrigin's reading of the Origin and Referer headers is
// the app's (hostFromUrl: WHATWG `new URL(v).host`): each is absent or empty, or is one line of
// printable ASCII without a backslash (WHATWG reads `\` as `/` in a special URL, Go does not) whose
// host config.HostFromURL reads. A value Go's url.Parse refuses where WHATWG may accept it (a stray
// `%`, as in `https://site.example/tag/100%`) would read as no host here and a host there, so such a
// request is never answered. Several lines of one header (Node joins them) are not read here either.
func originHeadersDecided(h http.Header) bool {
	for _, name := range []string{"Origin", "Referer"} {
		vals := h.Values(name)
		switch {
		case len(vals) > 1:
			return false
		case len(vals) == 0 || vals[0] == "":
			continue
		}
		v := vals[0]
		for i := 0; i < len(v); i++ {
			if c := v[i]; c < 0x21 || c > 0x7e || c == '\\' {
				return false
			}
		}
		if config.HostFromURL(v) == "" {
			return false
		}
	}
	return true
}

// infiniteNoInputError is the TRPCError image.getInfinite's input parser throws for a GET with no
// `input` (or an empty one): resolveResponse's jsonContentTypeHandler leaves the call's input
// `undefined` (`if (queryInput) inputs = JSON.parse(queryInput)`; nothing is deserialized), and
// getInfiniteImagesSchema rejects it; the TRPCError's message is the ZodError's (zod 4's
// JSON.stringify(issues, null, 2)). Pinned against the app's own stack in
// testdata/golden/zod-errors/infinite-no-input.json (gen-zod-errors.mjs).
var infiniteNoInputError = trpc.Error{
	Code:       "BAD_REQUEST",
	HTTPStatus: http.StatusBadRequest,
	Message: "[\n  {\n    \"expected\": \"object\",\n    \"code\": \"invalid_type\",\n    \"path\": [],\n" +
		"    \"message\": \"Invalid input: expected object, received undefined\"\n  }\n]",
}

// errNoInputFor is the `input-envelope` fallback of an image.getInfinite GET with no `input` (err,
// trpc.ErrNoInput), marked with the app's 400 (infiniteNoInputError) when that is the app's answer
// whatever its state: unbatched (ParseInput refuses a batch first), and no credential at all (no
// Authorization, no `?token=`, no session cookie: createContext resolves a session first, which may
// write a cookie, and enforceTokenScope reads a key before the input is parsed). The origin has
// already been accepted (computeServe runs only then), so isAcceptableOrigin's 401 is not the answer.
// Every middleware ahead of the input parser (publicProcedure, heavyProcedure's bulkhead) reads no
// input but applyDomainFeature, which reads an absent one as `{}`.
func errNoInputFor(r *http.Request, err error) error {
	fb := envelopeFallback(r, err)
	if !errors.Is(err, trpc.ErrNoInput) || r.Method != http.MethodGet || batched(r.URL) ||
		v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery) || !queryReadAsNode(r.URL.RawQuery) ||
		!bodyless(r) || !jsonHandlerRequest(r.Header) {
		return fb
	}
	return nodeanswer.Wrap(fb, nodeanswer.Answer{Kind: nodeanswer.InfiniteNoInput, Status: http.StatusBadRequest})
}

// queryReadAsNode reports whether Go's query parsing reads every pair WHATWG URLSearchParams reads:
// url.ParseQuery drops a pair holding a `;` or a malformed `%` escape (and says so), where the app
// keeps it, so an `input` Go never saw may be one the app parses and serves.
func queryReadAsNode(raw string) bool {
	_, err := url.ParseQuery(raw)
	return err == nil && !strings.Contains(raw, ";")
}

// jsonHandlerRequest reports whether tRPC's resolveResponse reads r with its JSON content-type handler
// (the one whose `input` this answer is about): a Content-Type starting with application/json, or none
// (a GET no handler matches falls to it). A form-data or octet-stream Content-Type is that handler's
// own refusal (405 METHOD_NOT_SUPPORTED) before any procedure runs; anything else is not decided here.
func jsonHandlerRequest(h http.Header) bool {
	vals := h.Values("Content-Type")
	switch {
	case len(vals) == 0:
		return true
	case len(vals) > 1:
		return false
	}
	return strings.HasPrefix(vals[0], "application/json")
}

// batched reports whether a tRPC request names `batch` in its query. The app's adapter batches only
// on `batch=1`; any `batch` key is handed back, the side that never answers a batch as one call.
func batched(u *url.URL) bool {
	_, ok := u.Query()["batch"]
	return ok
}

// answerTRPCFixed writes the app's 401 for an unacceptable origin (errOriginFor) on a public tRPC
// route when TRPCAnswerOrigin is on, and image.getInfinite's 400 to a GET with no input
// (errNoInputFor) when InfiniteServeInputEnvelope is on: the tRPC error envelope of the error as the
// route writes it for one unbatched query (trpc.WriteAppError, in the request's write format), after
// the next.config.mjs headers (v1models.ConfigHeaders), as writeFeedUnavailable writes its 503.
// Counted as outcome fixed_answer.
func (s *Server) answerTRPCFixed(ctx context.Context, span trace.Span, start time.Time, w http.ResponseWriter, endpoint, procedure string, asDevalue bool, err error) bool {
	a, ok := nodeanswer.From(err)
	if !ok || !s.fixedAnswerOn(a.Kind) {
		return false
	}
	var e trpc.Error
	switch {
	case a.Kind == nodeanswer.TRPCOrigin:
		e = trpcOriginError
	case a.Kind == nodeanswer.GetAllInputPage || a.Kind == nodeanswer.GetAllInputNull:
		// The schema's BAD_REQUEST (a 4xx: errorFormatter leaves it as getErrorShape builds it).
		e = trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}
	case a.Kind == nodeanswer.InfiniteNoInput && endpoint == EndpointInfinite:
		e = infiniteNoInputError
	case a.Kind == nodeanswer.TRPCMalformed:
		// The app's status and code, this service's message (malformedAnswer).
		e = trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}
	case endpoint == EndpointInfinite && (a.Kind == nodeanswer.InfiniteFeedRefused ||
		a.Kind == nodeanswer.InfiniteUserNotFound || a.Kind == nodeanswer.InfiniteInputSort ||
		a.Kind == nodeanswer.InfiniteInputNull || a.Kind == nodeanswer.InfiniteKeyScope):
		// The app's own BAD_REQUEST / NOT_FOUND (answerWithoutFeed's, getAllImagesIndex's), the input
		// schema's BAD_REQUEST with this service's message, and enforceTokenScope's FORBIDDEN (its own
		// message).
		e = trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}
	case a.Kind == nodeanswer.GetAllKeyScope && endpoint == EndpointModelGetAll:
		// enforceTokenScope's FORBIDDEN, its own message, ahead of model.getAll's input schema.
		e = trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}
	case a.Kind == nodeanswer.GenerationDataKeyScope && endpoint == EndpointGenerationData:
		// enforceTokenScope's FORBIDDEN, its own message (the input was read first here; every input
		// the schema refuses was handed back before the key was decided).
		e = trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}
	case a.Kind == nodeanswer.GetAllUserNotFound && endpoint == EndpointModelGetAll:
		// getModelsRaw's NOT_FOUND `User not found`, rethrown by getModelsFeed as the TRPCError it is.
		e = trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}
	case a.Kind == nodeanswer.GetAllPublishedBoundRefused && endpoint == EndpointModelGetAll:
		// getModelsFeed's throwDbError over the page query's pg error: a 500, which WriteAppError
		// writes client-safe (its own message is never sent).
		e = trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}
	case a.Kind == nodeanswer.GallerySort && endpoint == EndpointAsPosts:
		// The app's own BAD_REQUEST, message included (answerWithoutFeed's throwBadRequestError).
		e = trpc.Error{Code: a.TRPCCode, HTTPStatus: a.Status, Message: a.TRPCMessage}
	default:
		return false
	}
	h := w.Header()
	for _, x := range v1models.ConfigHeaders() {
		h.Set(x.Name, x.Value)
	}
	h.Set(ServedByHeader, ServedByGo)
	if ref := trpc.WriteAppError(w, procedure, &e, asDevalue); ref != "" {
		// A server fault the app's onError would log with its errorRef: the ref a user quotes reaches
		// this line and the span. e.Message is the fault's (never sent to the client).
		if span.IsRecording() {
			span.SetAttributes(attrErrorRef.String(ref))
		}
		if s.Log != nil {
			s.Log.Warn("fixed answer: server fault", "endpoint", endpoint, "kind", string(a.Kind), "error_ref", ref,
				"status", e.HTTPStatus, "message", e.Message)
		}
	}
	s.countFixed(ctx, span, start, endpoint, a, err)
	return true
}
