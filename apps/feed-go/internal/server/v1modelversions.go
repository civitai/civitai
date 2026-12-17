package server

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The public `GET /api/v1/model-versions/{id}` route (DESIGN.md §37), behind ServeV1ModelVersions
// (FEED_GO_SERVE_V1_MODEL_VERSIONS, default off), mounted with V1Fallback (FEED_GO_V1_FALLBACK_URL,
// the Node app that answers `/api/v1`, which every request it does not answer is handed back to).
// The list route's shape (serveV1ModelsLabelled) for one signed-out caller: the switch, the API
// request policy, a serve slot, the compute, then the body as res.json writes it with the headers
// MixedAuthEndpoint and the handler set, or Next's 304. Served answers were replayed to the Node app
// for parity until its Node implementation was deleted (DESIGN.md §20.8); the route is no longer in
// ParityEndpoints.
const (
	EndpointV1ModelVersions = "v1-model-versions" // REST GET /api/v1/model-versions/[id]

	V1ModelVersionsPath = "/api/v1/model-versions"
)

// errV1ModelVersionsOff is the `v1-model-versions-off` fallback: the route with its switch off.
var errV1ModelVersionsOff = fallback.New("v1-model-versions-off")

// V1ModelVersionsRequestReasons are the fallback reasons the request alone decides on this route
// (seeded, RequestFallbackReasons): the API request policy and method, a credential or session
// cookie, an `etag` query, a conditional request this service does not decide, the path, the id,
// the host, a restricted region. With FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG on, the region and
// conditional reasons never fire, and the etag one only for a raw non-ASCII query byte.
var V1ModelVersionsRequestReasons = []string{
	"method", "region-blocked", "crawler-user-agent", "bearer-token", "v1-model-versions-session-cookie",
	"v1-model-versions-etag", "v1-model-versions-conditional", "v1-model-versions-path", "v1-model-versions-id",
	"v1-models-host", "v1-model-versions-region",
}

// ServeV1ModelVersionsHTTP is the public `GET /api/v1/model-versions/{id}` route.
func (s *Server) ServeV1ModelVersionsHTTP(w http.ResponseWriter, r *http.Request) {
	withProfileLabels(r.Context(), EndpointV1ModelVersions, "serve", func(ctx context.Context) {
		s.serveV1ModelVersions(w, r.WithContext(ctx))
	})
}

func (s *Server) serveV1ModelVersions(w http.ResponseWriter, r *http.Request) {
	const endpoint = EndpointV1ModelVersions
	start := time.Now()
	ctx, span := s.startSpan(r.Context(), r.Header, "serve", endpoint)
	defer span.End()
	if s.Tracer != nil {
		r = r.WithContext(ctx)
	}
	var (
		c   *computed
		err error
	)
	if !s.ServeV1ModelVersions {
		err = errV1ModelVersionsOff
	} else if err = s.apiRequestPolicy(r); err != nil {
		// The region block and the crawler first, whatever the method, as on the list: the app's proxy
		// answers a blocked region before any endpoint wrapper.
	} else if _, err = s.v1Method(r, endpoint); err != nil {
		// FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD: MixedAuthEndpoint's preflight or 405 (answered below),
		// else the `method` hand-back. A GET passes (this route computes no other method).
	} else {
		compute := s.computeV1ModelVersions
		if s.computeV1ModelVersionsFn != nil {
			compute = s.computeV1ModelVersionsFn
		}
		c, err = s.computeServe(r, endpoint, compute)
	}
	if err == nil {
		served := "served"
		switch {
		case c.trainingDataOmitted:
			served = OutcomeTrainingDataOmitted
		case c.absent:
			served = OutcomeNotFound
		}
		writeV1Models(w, c, s.v1ModelVersionsNotModified(r, c))
		// The serve-side parity sample copies what it compares before the release; its replay starts
		// only after the answer is written and never touches w.
		replay := s.sampleParity(r, endpoint, c, nil)
		c.release()
		setOutcome(span, served)
		s.Metrics.Requests.WithLabelValues(endpoint, "serve", served).Inc()
		tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, "serve", served), time.Since(start).Seconds())
		s.startParity(replay) //nolint:contextcheck // the replay runs after the answer, on the server's background context (Close cancels it): it must outlive the request
		return
	}
	if s.answerRegionBlocked(ctx, span, start, w, endpoint, err) {
		return
	}
	if s.answerV1Fixed(ctx, span, start, w, r, endpoint, err) {
		return
	}
	if !s.serveFallback(ctx, span, start, endpoint, err) {
		return
	}
	s.handBack(s.V1Fallback, w, r, endpoint, err)
}

// computeV1ModelVersions answers a request this route can read as a signed-out caller's: a GET of
// `/api/v1/model-versions/<id>` with no API credential (an Authorization header of any value, a
// non-empty `token`), no session cookie (MixedAuthEndpoint would resolve it: a moderator reads
// unpublished versions, and the credentialed arm changes the headers), no `etag` query (it may add
// X-Expires read from the database), no conditional request Next's fresh would decide otherwise, from a
// region that is not restricted; with FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG the last three are
// answered too (the `etag` query's X-Expires read on V1ModelVersionsPrimary).
// Every other request falls back under its own reason. The answer's headers are ResponseHeaders'
// anonymous arm with the handler's own `private, no-store` when it set one (v1models.VersionAnswer.NoStore).
func (s *Server) computeV1ModelVersions(ctx context.Context, r *http.Request) (*computed, error) {
	if s.V1Models == nil || s.V1Models.Deps == nil {
		return nil, fallback.New("v1-model-versions-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	// With FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL the caller is decided below
	// (v1ModelVersionsCaller), after the request checks that hand back whatever the caller.
	decide := s.V1ModelVersionsServeCredential
	if !decide && (len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery)) {
		return nil, fallback.New("bearer-token")
	}
	if !decide && v1models.HasSessionCookie(r.Header) {
		return nil, fallback.New("v1-model-versions-session-cookie")
	}
	// The query: off FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG, as the list's strict decoder reads it,
	// and one Node's lenient parser reads otherwise (a malformed escape) is handed back too, as an
	// `etag` Node might still see (and answer with X-Expires) hides in it. With the switch, as Next
	// reads it (parseReqUrl: URLSearchParams, so a malformed escape is kept as written and escaped
	// bytes that are not UTF-8 read as U+FFFD), and an `etag` is checked below; only a raw byte outside
	// ASCII, which no decoder here reads as the app would, is still handed back.
	regionEtag := s.V1ModelVersionsServeRegionEtag
	dec := v1models.QueryDecoding{}
	if regionEtag {
		dec = v1models.QueryDecoding{Lenient: true, UTF8: true}
	}
	params, err := v1models.ParseSearch(r.URL.RawQuery, dec)
	if err != nil {
		return nil, fallback.New("v1-model-versions-etag")
	}
	etag, checkEtag := etagQuery(params)
	if checkEtag && (!regionEtag || s.V1ModelVersionsPrimary == nil) {
		return nil, fallback.New("v1-model-versions-etag")
	}
	if !regionEtag && v1models.ConditionalUnsupported(r.Header) {
		return nil, fallback.New("v1-model-versions-conditional")
	}
	id, ok := strings.CutPrefix(r.URL.Path, V1ModelVersionsPath+"/")
	if !ok || id == "" || strings.Contains(id, "/") {
		// The app's other pages under the prefix (by-hash, mini, gifts, …), and anything deeper.
		return nil, fallback.New("v1-model-versions-path")
	}
	host, err := v1ModelsHost(r)
	if err != nil {
		return nil, err
	}
	var viewer *v1models.VersionViewer
	if decide {
		if viewer, err = s.v1ModelVersionsCaller(ctx, r); err != nil {
			return nil, err
		}
	}
	port := v1models.ServeModelVersion
	if s.serveModelVersionFn != nil {
		port = s.serveModelVersionFn
	}
	ans, err := port(ctx, s.V1Models.Deps, v1models.VersionRequest{
		ID: id, RegionRestricted: s.regionRestricted(r), ServeRegion: regionEtag, Host: host, Serving: true,
		RedHost: s.Hosts.BoardColorOf(r.Host, s.HostPrimaries) == "red",
		Rules:   s.V1Models.Rules, HandBackOff: s.handBackOff(r, EndpointV1ModelVersions),
		DecideViewer: decide, Viewer: viewer,
	})
	if err != nil {
		return nil, err
	}
	// MixedAuthEndpoint's credentialed arm (Vary, the private cache) for a request carrying a caller
	// credential; only reachable with the caller decided above.
	credentialed := decide && v1models.CarriesCallerCredentials(r.Header, r.URL.RawQuery)
	expires := ""
	if checkEtag {
		behind, outcome := s.v1ModelVersionsReplicationStatus().Check(ctx, etag)
		if s.Metrics != nil {
			s.Metrics.V1ModelVersionsEtagChecks.WithLabelValues(EndpointV1ModelVersions, outcome).Inc()
		}
		if behind {
			expires = v1models.XExpires(s.v1ModelVersionsClock())
		}
	}
	return v1ModelVersionsAnswer(r, ans, credentialed, expires)
}

// V1ModelVersionsEtagTimeout is the `etag` check's own deadline, apart from the request budget: the
// check is one small read on the primary, so a slow or unreachable primary should cost a request a
// bounded moment, not its budget. A check past it is answered as Node's catch answers a failed one
// (X-Expires) and counted `timeout`.
const V1ModelVersionsEtagTimeout = 200 * time.Millisecond

// v1ModelVersionsReplicationStatus is the route's one shared read of the replicas' positions on
// V1ModelVersionsPrimary (v1models.ReplicationStatus: one read a window, single-flight), built on first use.
func (s *Server) v1ModelVersionsReplicationStatus() *v1models.ReplicationStatus {
	s.v1ModelVersionsReplicationOnce.Do(func() {
		if s.v1ModelVersionsReplication == nil {
			s.v1ModelVersionsReplication = &v1models.ReplicationStatus{Primary: s.V1ModelVersionsPrimary, Timeout: s.v1ModelVersionsEtagCheckTimeout()}
		}
	})
	return s.v1ModelVersionsReplication
}

func (s *Server) v1ModelVersionsEtagCheckTimeout() time.Duration {
	if s.v1ModelVersionsEtagTimeout > 0 {
		return s.v1ModelVersionsEtagTimeout
	}
	return V1ModelVersionsEtagTimeout
}

// v1ModelVersionsClock is the time MixedAuthEndpoint's etag check reads (dayjs()).
func (s *Server) v1ModelVersionsClock() time.Time {
	if s.v1ModelVersionsNow != nil {
		return s.v1ModelVersionsNow()
	}
	return clock.Now()
}

// etagQuery is MixedAuthEndpoint's `!!req.query.etag && req.query.etag !== ""` over the query as
// parsed, and the value checkNotUpToDate is given: `req.query.etag` is the lone value, or with more
// than one the array, which is truthy whatever it holds, read at [0].
func etagQuery(params []feed.QueryParam) (string, bool) {
	for _, p := range params {
		if p.Key != "etag" {
			continue
		}
		switch {
		case len(p.Values) > 1:
			return p.Values[0], true
		case len(p.Values) == 1 && p.Values[0] != "":
			return p.Values[0], true
		}
	}
	return "", false
}

// v1ModelVersionsNotModified is notModified for this route: with
// FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG every conditional request reaches it, so fresh reads
// the headers as Node hands them to Next (v1models.NodeConditionalHeaders); off, only those
// ConditionalUnsupported let through, which read the same either way.
func (s *Server) v1ModelVersionsNotModified(r *http.Request, c *computed) bool {
	if !s.V1ModelVersionsServeRegionEtag {
		return notModified(r, c)
	}
	nr := r.Clone(r.Context())
	nr.Header = v1models.NodeConditionalHeaders(r.Header)
	return notModified(nr, c)
}

// v1ModelVersionsCaller decides a public model-versions request's caller as MixedAuthEndpoint's
// getApiAuthSession and the handler's restOwnerOrModeratorViewer do (FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL;
// DESIGN.md §37.5), reusing the list's readings: the returned viewer is the one the handler checks a
// `poi` or Private version against, and whose moderator flag drops the Published filter.
//
//   - A token readRequestBearerToken reads (an Authorization header's second part, else the first
//     non-empty `?token=`): auth.Resolver.ListCredentialKey with the list's switches, read once (the
//     principal cache, its miss fill and the due lastUsedAt write exactly as on the list). A full-scope
//     personal key's user (ListKeyFullViewer) is the viewer, moderator rights kept
//     (withModeratorRightsFor keeps them on a full-scope key). Every other key the reading answers (a
//     scoped key, an OAuth client's or uncacheable key, a key standing for no session, a provider or
//     service token with FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER) is no viewer: restOwnerOrModeratorViewer
//     drops it and withholdsModerator takes a moderator's rights from it (the system account, which
//     keeps them, never gets past readPrincipal). A key with no ApiKey row is no viewer with
//     FEED_GO_V1_ANSWER_UNKNOWN_KEY (answerUnknownKey); every other refusal is handed back under its
//     own reason. A `?token=` beside a session cookie is handed back
//     (`v1-model-versions-session-cookie`): a webhook token there is no bearer to Node, which then
//     reads the cookie, and this service does not hold that secret.
//   - No token (no credential, or an Authorization header with no token part, auth.ListKeyNone): the
//     session cookie, if any, through Resolver.Resolve (with the credential stripped, as resolveSession
//     reads the cookies alone): its user is the viewer, moderator rights kept; a banned user is
//     getApiAuthSession's 403, handed back (`v1-model-versions-session-banned`); nobody is no viewer.
func (s *Server) v1ModelVersionsCaller(ctx context.Context, r *http.Request) (*v1models.VersionViewer, error) {
	keyNone := carriesListCredential(r) && auth.ListKeyNone(r)
	if carriesListCredential(r) && !keyNone {
		if s.Resolver == nil {
			return nil, fallback.New("bearer-token")
		}
		if v1models.HasSessionCookie(r.Header) && !auth.ListHeaderBearer(r) {
			return nil, fallback.New("v1-model-versions-session-cookie")
		}
		key, err := s.Resolver.ListCredentialKey(ctx, r, auth.ListOptions{SignedIn: true,
			Uncacheable: s.V1ModelsServeOAuthKey, NoSessionToken: s.V1ModelsServeKeyProvider})
		if err = s.answerUnknownKey(EndpointV1ModelVersions, r, err); err != nil {
			return nil, err
		}
		if key.User == nil {
			return nil, nil
		}
		return &v1models.VersionViewer{ID: key.User.ID, Moderator: key.User.IsModerator}, nil
	}
	if !v1models.HasSessionCookie(r.Header) {
		return nil, nil
	}
	if s.Resolver == nil {
		return nil, fallback.New("v1-model-versions-unconfigured")
	}
	sr := r
	if keyNone {
		// resolveSession reads the cookies alone once readRequestBearerToken gave no token.
		sr = withoutCredential(r.Clone(ctx))
	}
	user, err := s.Resolver.Resolve(ctx, sr)
	switch {
	case err != nil:
		return nil, err
	case user == nil:
		return nil, nil
	case user.Banned:
		return nil, fallback.New("v1-model-versions-session-banned")
	}
	return &v1models.VersionViewer{ID: user.ID, Moderator: user.IsModerator}, nil
}

// v1ModelVersionsAnswer encodes ans as res.json writes it, with the headers Node sends with it: the
// not-found bodies as Node's 404 (absent), counted as trivial (match_empty in a parity replay).
func v1ModelVersionsAnswer(r *http.Request, ans *v1models.VersionAnswer, credentialed bool, xExpires string) (*computed, error) {
	buf, err := superjson.PlainBuffer(ans.Body)
	if err != nil {
		return nil, err
	}
	c := &computed{payload: buf.Bytes(), buf: buf, trivial: ans.NotFound, notFound: ans.NotFound, absent: ans.NotFound,
		trainingDataOmitted: ans.TrainingDataOmitted}
	body, ok := v1models.NodeBody(c.payload)
	if !ok {
		c.release()
		return nil, fallback.New("v1-models-invalid-utf8")
	}
	c.payload = body
	c.headers = v1models.ResponseHeaders(v1models.HeaderInput{
		Credentialed:    credentialed,
		VerifiedCrawler: verifiedCrawler(r),
		NoStore:         ans.NoStore,
		XExpires:        xExpires,
	}, body)
	return c, nil
}
