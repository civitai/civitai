package server

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The public `GET /api/v1/model-versions/{id}` route (DESIGN.md §37), behind ServeV1ModelVersions
// (FEED_GO_SERVE_V1_MODEL_VERSIONS, default off), mounted with V1Fallback (FEED_GO_V1_FALLBACK_URL,
// the Node app that answers `/api/v1`, which every request it does not answer is handed back to).
// The list route's shape (serveV1ModelsLabelled) for one signed-out caller: the switch, the API
// request policy, a serve slot, the compute, then the body as res.json writes it with the headers
// MixedAuthEndpoint and the handler set, or Next's 304. Served answers are replayed to the Node app
// for parity from day one (ParityEndpoints, FEED_GO_SERVE_PARITY_ENDPOINT_RATES).
const (
	EndpointV1ModelVersions = "v1-model-versions" // REST GET /api/v1/model-versions/[id]

	V1ModelVersionsPath = "/api/v1/model-versions"
)

// errV1ModelVersionsOff is the `v1-model-versions-off` fallback: the route with its switch off.
var errV1ModelVersionsOff = fallback.New("v1-model-versions-off")

// V1ModelVersionsRequestReasons are the fallback reasons the request alone decides on this route
// (seeded, RequestFallbackReasons): the API request policy and method, a credential or session
// cookie, an `etag` query, a conditional request this service does not decide, the path, the id,
// the host, a restricted region.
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
	} else if err = s.apiRequestPolicy(r); err == nil {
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
		writeV1Models(w, c, notModified(r, c))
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
	if !s.serveFallback(ctx, span, start, endpoint, err) {
		return
	}
	s.handBack(s.V1Fallback, w, r, endpoint, err)
}

// computeV1ModelVersions answers a request this route can read as a signed-out caller's: a GET of
// `/api/v1/model-versions/<id>` with no API credential (an Authorization header of any value, a
// non-empty `token`), no session cookie (MixedAuthEndpoint would resolve it: a moderator reads
// unpublished versions, and the credentialed arm changes the headers), no `etag` query (it may add
// X-Expires read from the database) and no conditional request Next's fresh would decide otherwise.
// Every other request falls back under its own reason. The answer's headers are ResponseHeaders'
// anonymous arm with the handler's own `private, no-store` when it set one (v1models.VersionAnswer.NoStore).
func (s *Server) computeV1ModelVersions(ctx context.Context, r *http.Request) (*computed, error) {
	if s.V1Models == nil || s.V1Models.Deps == nil {
		return nil, fallback.New("v1-model-versions-unconfigured")
	}
	if r.Method != http.MethodGet {
		return nil, fallback.New("method")
	}
	if len(r.Header.Values("Authorization")) > 0 || auth.AnyQueryToken(r.URL.RawQuery) {
		return nil, fallback.New("bearer-token")
	}
	if v1models.HasSessionCookie(r.Header) {
		return nil, fallback.New("v1-model-versions-session-cookie")
	}
	// The query as the list reads it: one Node's lenient parser reads otherwise (a malformed escape) is
	// handed back too, as an `etag` Node might still see (and answer with X-Expires) hides in it.
	if _, err := v1models.ParseSearch(r.URL.RawQuery, v1models.QueryDecoding{}); err != nil || etagChecked(r) {
		return nil, fallback.New("v1-model-versions-etag")
	}
	if v1models.ConditionalUnsupported(r.Header) {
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
	ans, err := v1models.ServeModelVersion(ctx, s.V1Models.Deps, v1models.VersionRequest{
		ID: id, RegionRestricted: s.regionRestricted(r), Host: host, Serving: true,
		RedHost: s.Hosts.BoardColorOf(r.Host, s.HostPrimaries) == "red",
		Rules:   s.V1Models.Rules, HandBackOff: s.handBackOff(r, EndpointV1ModelVersions),
	})
	if err != nil {
		return nil, err
	}
	return v1ModelVersionsAnswer(r, ans)
}

// v1ModelVersionsAnswer encodes ans as res.json writes it, with the headers Node sends with it: the
// not-found bodies as Node's 404 (absent), counted as trivial (match_empty in a parity replay).
func v1ModelVersionsAnswer(r *http.Request, ans *v1models.VersionAnswer) (*computed, error) {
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
		VerifiedCrawler: verifiedCrawler(r),
		NoStore:         ans.NoStore,
	}, body)
	return c, nil
}
