package server

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The public serve path of `GET /api/v1/models` and `GET /api/v1/models/{id}` (DESIGN.md §16.8),
// behind ServeV1Models (FEED_GO_SERVE_V1_MODELS, default off). It is the model.getAll route's shape
// (ServeModelGetAllHTTP) for a REST answer: the switch first, then the API request policy (a blocked
// region or a crawler's user agent is handed to the Node app, which answers its 451 or decides the
// crawler), a serve slot from the one shared pool (MaxInFlight), the request budget, and the compute
// the shadow runs (v1ModelsCompute). An answer is the shadow-compared body and headers plus
// X-Feed-Go-Served: go, or, to a conditional request the answer's ETag satisfies, Next's 304
// (writeV1Models); every fallback is proxied to V1Fallback, the Node app that serves `/api/v1`.
// No origin allow-list (unlike model.getAll): the list answers any origin (CORS `*`); an `[id]`
// request with an Origin falls back (v1-models-origin), unless FEED_GO_V1_MODELS_SERVE_ORIGIN decides
// withBlockScope's CORS for it (v1models.BlockOrigins).

// OutcomeNotFound is the feed_go_requests_total outcome of a public `GET /api/v1/models/{id}` request
// answered here with Node's 404 (FEED_GO_V1_MODELS_ANSWER_NOT_FOUND: the model statement returned no
// row and the model's lag flag read clean; v1models.Answer.Absent). Kept apart from `served` (no model
// was answered) and from the fallbacks (nothing went to the app). Serve mode, `[id]` only.
const OutcomeNotFound = "not_found"

// OutcomeTrainingDataOmitted is the feed_go_requests_total outcome of a public model answer written
// here with every Training Data file left out because nothing vouched for this build's Training Data
// rules (FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT, on a hand-back-off route; computed
// trainingDataOmitted). Kept apart from `served` (it is not Node's answer while Node lists one of those
// files) and from the fallbacks (nothing went to the app, no 503 was written). Serve mode, the two model
// routes only.
const OutcomeTrainingDataOmitted = "training_data_omitted"

// errV1ModelsOff is the `v1-models-off` fallback: a public model route with ServeV1Models off.
var errV1ModelsOff = fallback.New("v1-models-off")

// ServeV1ModelsHTTP is the public `GET /api/v1/models` route.
func (s *Server) ServeV1ModelsHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveV1Models(w, r, EndpointV1Models)
}

// ServeV1ModelsIDHTTP is the public `GET /api/v1/models/{id}` route.
func (s *Server) ServeV1ModelsIDHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveV1Models(w, r, EndpointV1ModelsID)
}

// serveV1Models is serve (server.go) for a REST model route. With ServeV1Models off every request is
// the `v1-models-off` fallback: nothing is computed and no serve slot is taken.
func (s *Server) serveV1Models(w http.ResponseWriter, r *http.Request, endpoint string) {
	withProfileLabels(r.Context(), endpoint, "serve", func(ctx context.Context) {
		s.serveV1ModelsLabelled(w, r.WithContext(ctx), endpoint)
	})
}

// serveV1ModelsLabelled is serveV1Models under the request's profile labels (withProfileLabels).
func (s *Server) serveV1ModelsLabelled(w http.ResponseWriter, r *http.Request, endpoint string) {
	start := time.Now()
	ctx, span := s.startSpan(r.Context(), r.Header, "serve", endpoint)
	defer span.End()
	if s.Tracer != nil {
		r = r.WithContext(ctx)
	}
	// The eval capture reads the viewer the compute resolves (nil with the capture off: r unchanged).
	var viewer *viewerObs
	if s.EvalCapture.on() {
		var vctx context.Context
		vctx, viewer = s.observeViewer(r.Context())
		r = r.WithContext(vctx)
	}
	// The own-list observation (V1ModelsServeOwnList, the list only): the decision records the caller.
	var own *ownListObs
	if endpoint == EndpointV1Models && s.V1ModelsServeOwnList {
		own = &ownListObs{}
		r = r.WithContext(context.WithValue(r.Context(), ownListObsKey{}, own))
	}
	var (
		c   *computed
		err error
	)
	if !s.ServeV1Models {
		err = errV1ModelsOff
	} else if err = s.apiRequestPolicy(r); err == nil {
		c, err = s.computeServe(r, endpoint, s.v1ModelsCompute(endpoint, true))
	}
	if err == nil {
		served := "served"
		switch {
		case c.trainingDataOmitted:
			served = OutcomeTrainingDataOmitted
		case c.absent:
			served = OutcomeNotFound
		case c.trivial:
			served = "served_empty"
		case c.cached:
			served = "served_cached"
		}
		writeV1Models(w, c, notModified(r, c))
		// The serve-side parity sample (off by default) copies what it compares before the release,
		// a 304's full body included; its replay starts only after the answer is written and never
		// touches w. A HEAD or POST computed as a GET (v1Method) is not replayed: the replay would
		// repeat its method, whose answer has no body to compare.
		var replay *parityReplay
		if r.Method == http.MethodGet {
			replay = s.sampleParity(r, endpoint, c, viewer)
		}
		c.release()
		s.countOwnList(own, OwnListAnswered, "")
		setOutcome(span, served)
		s.Metrics.Requests.WithLabelValues(endpoint, "serve", served).Inc()
		tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, "serve", served), time.Since(start).Seconds())
		s.startParity(replay)                          //nolint:contextcheck // the replay runs after the answer, on the server's background context (Close cancels it): it must outlive the request
		s.sampleServeCapture(r, endpoint, viewer, nil) //nolint:contextcheck // the capture finishes after the answer, on the server's background context
		return
	}
	if s.answerRegionBlocked(ctx, span, start, w, endpoint, err) {
		return
	}
	if s.answerV1Fixed(ctx, span, start, w, r, endpoint, err) {
		outcome := OwnListFixed
		if a, _ := nodeanswer.From(err); a.Kind == nodeanswer.V1ModelsOwnListUnauthorized {
			outcome = OwnListUnauthorized
		}
		s.countOwnList(own, outcome, "")
		return
	}
	if fallback.Reason(err) == v1models.ErrFavoritesMissing {
		s.countOwnList(own, OwnListFavoritesMissing, "")
	} else {
		s.countOwnList(own, OwnListHandedBack, ownListReason(err))
	}
	if !s.serveFallback(ctx, span, start, endpoint, err) {
		return
	}
	s.handBack(s.V1Fallback, w, r, endpoint, err)
	s.sampleServeCapture(r, endpoint, viewer, err) //nolint:contextcheck // the capture finishes after the answer, on the server's background context
}

// countOwnList counts a public list request whose own-list caller was decided (o.caller set) under
// outcome and reason (feed_go_v1_models_own_list_total: "" but on handed-back, ownListReason); nothing
// for any other request.
func (s *Server) countOwnList(o *ownListObs, outcome, reason string) {
	if o == nil || o.caller == "" {
		return
	}
	s.Metrics.V1ModelsOwnList.WithLabelValues(EndpointV1Models, o.caller, outcome, reason).Inc()
}

// writeV1Models writes a computed answer as Node's res.json does: c.headers (v1models.ResponseHeaders),
// Next's JSON Content-Type, and the body bytes, with status 200, or 404 for the not-found answer
// (c.absent: `res.status(404).json(...)` in the `[id]` handler, the same headers). With is304 it is
// sendEtagResponse's 304: the same headers, no body. Next decides that 304 over the body's ETag
// whatever the status the handler set, so a 404 whose ETag the request names is a 304 too. Node's
// 304 also carries the Content-Type res.json set before sendData; Go's net/http drops Content-Type,
// Content-Length and Transfer-Encoding from every 304 it writes, so this one has none (the one known
// divergence, DESIGN.md §16.8). It is counted under the outcome of the answer it was computed from
// (served, served_empty, served_cached or not_found), as the same compute.
func writeV1Models(w http.ResponseWriter, c *computed, is304 bool) {
	h := w.Header()
	for _, x := range c.headers {
		h.Set(x.Name, x.Value)
	}
	if is304 {
		h.Set(ServedByHeader, ServedByGo)
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(c.payload)))
	h.Set(ServedByHeader, ServedByGo)
	status := http.StatusOK
	if c.absent {
		status = http.StatusNotFound
	}
	w.WriteHeader(status)
	_, _ = w.Write(c.payload) //nolint:gosec // G705: a computed JSON body under application/json, not reflected input
}

// v1ModelsCompute is the compute of a model route, the shadow's and the public route's alike (serving
// tells them apart): the request checks of v1ModelsPreflight (on `[id]` with V1BearerAuth, only its
// method check), then, serving only, those of v1ModelsServeOnly; on `[id]` with V1BearerAuth, the
// credential decision (v1DetailCredential, DESIGN.md §16.10), and on the public list with
// V1ModelsServeCredential a credentialed request's (v1ListCredential, §16.12), and with
// V1ListAnonSessions a session cookie's on a request with no API credential (v1ListSession,
// §16.13); the port (computeV1Models / computeV1ModelsID); then the body as JSON.stringify
// writes it (v1models.NodeBody) and the headers Node sends with it (v1models.ResponseHeaders).
// Serving, a not-found `[id]` is answered with Node's 404 when the port knows Node answers it so
// (c.absent, FEED_GO_V1_MODELS_ANSWER_NOT_FOUND: the statement finds no row, or with
// FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED a row getModelsWithVersions drops), and falls back
// (`v1-models-not-found`) otherwise; its headers are computed over the not-found body as over any other. In the shadow a list
// sample with a session cookie or an `etag` query is still computed and its body compared; an `etag` query's headers are not computed (v1ModelsHeadersUnknown),
// so its response compare is `uncompared`.
func (s *Server) v1ModelsCompute(endpoint string, serving bool) func(context.Context, *http.Request) (*computed, error) {
	detail := endpoint == EndpointV1ModelsID
	inner := s.computeV1Models
	if detail {
		inner = s.computeV1ModelsID
	}
	if s.computeV1ModelsFn != nil {
		inner = s.computeV1ModelsFn
	}
	return func(ctx context.Context, r *http.Request) (*computed, error) {
		if serving {
			// The method first, as the wrappers decide it (v1Method): an answer, a fallback, or r as a
			// GET for the checks and the port below.
			var err error
			if r, err = s.v1Method(r, endpoint); err != nil {
				return nil, err
			}
		}
		bearer := s.V1BearerAuth && detail
		// V1ModelsServeCredential, the public list only: a credentialed request is decided below
		// (v1ListCredential) instead of preflight's `bearer-token`.
		// V1ModelsServeKeyNone, the public list only: an Authorization header with no token part is read
		// as resolveSession reads it, by the cookies (keyNone), not as an API credential.
		keyNone := serving && !detail && s.V1ModelsServeKeyNone && carriesListCredential(r) && auth.ListKeyNone(r)
		listKey := serving && !detail && s.V1ModelsServeCredential && carriesListCredential(r) && !keyNone
		// V1ListAnonSessions, the public list only: a session cookie on a request carrying no API
		// credential is read below (v1ListSession) instead of the serve-only `v1-models-session-cookie`.
		listSession := serving && !detail && s.V1ListAnonSessions && (keyNone || !carriesListCredential(r)) && v1models.HasSessionCookie(r.Header)
		// V1ModelsServeBearerWithCookie, the public list only: an Authorization header that gives
		// readRequestBearerToken a token makes resolveSession skip the cookies, so a session cookie beside
		// it is not the serve-only `v1-models-session-cookie`: the request is decided as the token alone
		// (v1ListCredential below). The cookie is never read; the headers stay the credentialed arm.
		bearerCookie := listKey && s.V1ModelsServeBearerWithCookie && auth.ListHeaderBearer(r)
		if keyNone && v1models.HasSessionCookie(r.Header) && !listSession {
			return nil, fallback.New("v1-models-key-none")
		}
		switch {
		case !keyNone && !bearer && !listKey:
			if err := v1ModelsPreflight(r); err != nil {
				return nil, err
			}
		case r.Method != http.MethodGet:
			// A credential decided below (or none, keyNone): only preflight's method check.
			return nil, fallback.New("method")
		}
		blockCORS := false
		if serving {
			var err error
			if blockCORS, err = s.v1ModelsServeOnly(ctx, r, detail, listSession || bearerCookie); err != nil {
				return nil, err
			}
		}
		if listKey {
			// After the serve-only checks (a session cookie unless bearerCookie, an `etag` query, a
			// conditional request this service does not decide all still fall back first) and before
			// the port, whose 400s and 429 Node writes only after MixedAuthEndpoint resolved the session.
			var err error
			if ctx, err = s.v1ListCredential(ctx, r); err != nil {
				return nil, err
			}
		}
		if listSession {
			// After the serve-only checks (an `etag` query and a conditional request this service does not
			// decide still fall back first) and before the port, whose 400s and 429 Node writes only after
			// MixedAuthEndpoint resolved the session (and refused a banned one).
			sr := r
			if keyNone {
				// resolveSession reads the cookies alone once readRequestBearerToken gave no token.
				sr = withoutCredential(r.Clone(ctx))
			}
			var err error
			if ctx, err = s.v1ListSession(ctx, sr); err != nil {
				return nil, err
			}
		}
		if keyNone && listViewer(ctx) == nil {
			// No session (no cookie, or one that resolves to nobody): the signed-out body, as for a
			// request carrying no credential at all.
			ctx = context.WithValue(ctx, listSignedOutKey{}, true)
		}
		// V1BearerAuth, `[id]` only: the credential decided as the Node route decides it, after the
		// checks above and before the port (which then answers as for any caller).
		apiKey := false
		if bearer {
			var err error
			if ctx, apiKey, err = s.v1DetailCredential(ctx, r); err != nil {
				return nil, err
			}
		}
		c, err := inner(ctx, r)
		if err != nil {
			if blockCORS {
				// An answer the port marked is written after setBlockCors too (writeV1Fixed).
				err = nodeanswer.WithBlockCORS(err)
			}
			return nil, err
		}
		if apiKey {
			c.viewerClass = V1ViewerAPIKey
		}
		if listKey {
			// Decided above as a key Node searches for signed out, or (V1ListSignedIn) a full-scope key
			// answered for its user: either answer is replayed with the key by the serve-side parity
			// sampler (parityReplaysCredential).
			c.viewerClass = V1ModelsViewerAPIKeySignedOut
			if listViewer(ctx) != nil {
				c.viewerClass = V1ModelsViewerFullKey
			}
			if scopedOwnListAnswer(ctx) {
				// A scoped key's own list, answered for the key's user (scopedOwnList).
				c.viewerClass = V1ModelsViewerScopedKeyOwnList
			}
		}
		if serving && c.notFound && !c.absent {
			c.release()
			return nil, fallback.Safef("v1-models-not-found", "%s", c.notFoundWhy)
		}
		in := v1models.HeaderInput{
			Detail:          detail,
			Credentialed:    v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery),
			VerifiedCrawler: verifiedCrawler(r),
		}
		if !detail {
			// nsfw, for the headers; the port already parsed this query.
			list, err := s.v1ModelsDeps().ParseListOwn(r.URL.RawQuery, !sampledRequest(r), listOwnList(ctx))
			if err != nil {
				c.release()
				return nil, err
			}
			in.Nsfw = list.Nsfw
			// Node's downloadNameVariesByRegion: file names follow the caller's region on a red board.
			in.NoStore = s.Hosts.BoardColorOf(r.Host, s.HostPrimaries) == "red"
		}
		body, ok := v1models.NodeBody(c.payload)
		if !ok {
			c.release()
			return nil, fallback.New("v1-models-invalid-utf8")
		}
		// body is c.payload, or a copy when an escape was rewritten; c.buf still owns the pooled bytes.
		c.payload = body
		if !s.v1ModelsHeadersUnknown(r, detail) {
			c.headers = v1models.ResponseHeaders(in, body)
			if blockCORS {
				// setBlockCors's one header PublicEndpoint does not set again (v1models.BlockOrigins).
				c.headers = append(c.headers, v1models.Header{Name: "Access-Control-Expose-Headers", Value: v1models.BlockCORSExposeHeaders})
			}
		}
		return c, nil
	}
}

// v1ModelsDeps is the model port's deps, nil when not configured (v1models.Deps.ParseList then parses
// with every list switch off).
func (s *Server) v1ModelsDeps() *v1models.Deps {
	if s.V1Models == nil {
		return nil
	}
	return s.V1Models.Deps
}

// v1ListDecoding is FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING and FEED_GO_V1_MODELS_SERVE_QUERY_UTF8
// (v1models.Config.ServeQueryEncoding, ServeQueryUTF8): every reader of the list query decodes it as
// the port does.
func (s *Server) v1ListDecoding() v1models.QueryDecoding {
	d := s.v1ModelsDeps()
	if d == nil {
		return v1models.QueryDecoding{}
	}
	return v1models.QueryDecoding{Lenient: d.Config.ServeQueryEncoding, UTF8: d.Config.ServeQueryUTF8}
}

// notModified is Next's `fresh(req.headers, { etag })` for the answer c (v1models.Fresh, over the
// ETag of c.headers). v1ModelsServeOnly has already handed every conditional request Fresh does not
// decide as Next does to the app.
func notModified(r *http.Request, c *computed) bool {
	etag := ""
	for _, x := range c.headers {
		if x.Name == "ETag" {
			etag = x.Value
		}
	}
	return v1models.Fresh(r.Header, etag)
}

// v1ModelsPreflight falls back, in the shadow and serving alike, on a request that is not a GET
// (`method`) or carries any API credential: an Authorization header of any value, or any non-empty
// `token` query value, read as loosely as the endpoint wrappers read it (auth.AnyQueryToken)
// (`bearer-token`). Used on `[id]` with V1BearerAuth off, and on the list except a credentialed
// public request with V1ModelsServeCredential on; otherwise the credential is decided as Node decides
// it (v1DetailCredential, v1ListCredential).
func v1ModelsPreflight(r *http.Request) error {
	if r.Method != http.MethodGet {
		return fallback.New("method")
	}
	if len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery) {
		return fallback.New("bearer-token")
	}
	return nil
}

// v1ModelsServeOnly falls back, on the public route only, on a request whose answer or headers depend
// on something this service does not read, before anything is computed:
//
//   - a conditional request (If-None-Match or If-Modified-Since) whose headers fresh reads are not
//     each one ASCII line (`v1-models-conditional`, v1models.ConditionalUnsupported); every other
//     conditional request is computed and answered 304 or 200 as Next's fresh decides (notModified);
//   - the list: a cookie under a session cookie name (`v1-models-session-cookie`): the list serves
//     signed-out callers only, and the cookie, valid or not, also switches Node's cache headers to the
//     credentialed arm. With cookieDecided the cookie is not this check's: FEED_GO_V1_MODELS_SERVE_SESSION_ANON
//     on a request carrying no API credential (the cookie is read instead, v1ListSession), or
//     FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE on an Authorization header that gives a token (Node
//     never reads the cookie then, auth.ListHeaderBearer); either way the headers are computed on the
//     credentialed arm (v1models.CarriesCallerCredentials); an `etag` query value (`v1-models-etag`):
//     MixedAuthEndpoint checks it against the database and may add X-Expires;
//   - `[id]`: an Origin header (`v1-models-origin`): withBlockScope adds its CORS headers for an
//     origin on the block-app allow-list, which is read from the database. With
//     FEED_GO_V1_MODELS_SERVE_ORIGIN on, that allow-list is decided here instead (s.BlockOrigins,
//     v1models.BlockOrigins.Allowed): blockCORS reports an allowed origin, whose answer carries
//     setBlockCors's Access-Control-Expose-Headers; an Origin not decided here falls back with that
//     decision's own reason (`v1-models-origin-unparsed`, `-list`, `-session`).
//
// In the shadow these do not drop a sample: of them the sampler forwards only the session cookie and
// the query, and such a list sample is computed and compared (v1ModelsHeadersUnknown for its headers).
func (s *Server) v1ModelsServeOnly(ctx context.Context, r *http.Request, detail, cookieDecided bool) (blockCORS bool, err error) {
	if v1models.ConditionalUnsupported(r.Header) {
		return false, fallback.New("v1-models-conditional")
	}
	if detail {
		origins := r.Header.Values("Origin")
		if len(origins) == 0 {
			return false, nil
		}
		if !s.V1ModelsServeOrigin {
			return false, fallback.New("v1-models-origin")
		}
		if s.BlockOrigins == nil {
			return false, fallback.New("v1-models-origin-list")
		}
		return s.BlockOrigins.Allowed(ctx, origins)
	}
	if !cookieDecided && v1models.HasSessionCookie(r.Header) {
		return false, fallback.New("v1-models-session-cookie")
	}
	if etagCheckedWith(r, s.v1ListDecoding()) {
		return false, fallback.New("v1-models-etag")
	}
	return false, nil
}

// v1ModelsHeadersUnknown: on the list, an `etag` query lets Node add X-Expires read from its
// database, so the headers are not computed here and the shadow's response compare is `uncompared`.
func (s *Server) v1ModelsHeadersUnknown(r *http.Request, detail bool) bool {
	return !detail && etagCheckedWith(r, s.v1ListDecoding())
}

// etagChecked is MixedAuthEndpoint's `!!req.query.etag && req.query.etag !== ""`: one empty value is
// no check; a non-empty value, or the key repeated (an array, truthy), is.
func etagChecked(r *http.Request) bool {
	return etagCheckedWith(r, v1models.QueryDecoding{})
}

// etagCheckedWith is etagChecked over the list query as the list reads it (v1models.ParseSearch).
func etagCheckedWith(r *http.Request, dec v1models.QueryDecoding) bool {
	params, err := v1models.ParseSearch(r.URL.RawQuery, dec)
	if err != nil {
		return false
	}
	for _, p := range params {
		if p.Key == "etag" && (len(p.Values) > 1 || (len(p.Values) == 1 && p.Values[0] != "")) {
			return true
		}
	}
	return false
}

// withoutCredential is r with its Authorization header and `token` query values removed: what
// resolveSession reads once readRequestBearerToken gave no token (the cookies alone).
func withoutCredential(r *http.Request) *http.Request {
	r.Header.Del("Authorization")
	u := *r.URL
	var kept []string
	for _, pair := range strings.Split(u.RawQuery, "&") {
		key, _, _ := strings.Cut(pair, "=")
		if k, err := url.QueryUnescape(key); err == nil && k == "token" {
			continue
		}
		kept = append(kept, pair)
	}
	u.RawQuery = strings.Join(kept, "&")
	r.URL = &u
	return r
}
