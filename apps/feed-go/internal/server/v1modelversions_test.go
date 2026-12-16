package server

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The public `GET /api/v1/model-versions/{id}` route (DESIGN.md §37): its switch, the request
// shapes it hands back before computing, the headers and statuses it writes, and its serve-side
// parity replays (from day one, at the endpoint's own rate).

// versionServer is a Server with the route on per the argument, a V1Fallback that counts, and a
// compute that answers ans (nil: the real compute).
func versionServer(t *testing.T, reg *prometheus.Registry, on bool, ans *v1models.VersionAnswer) (*Server, *v1Upstream) {
	t.Helper()
	up := &v1Upstream{}
	s := &Server{
		Metrics:              NewMetrics(reg),
		Log:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
		ServeV1ModelVersions: on,
		V1Fallback:           up,
		Fallback: http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			t.Error("the model-versions route fell back to the tRPC upstream (FEED_GO_FALLBACK_URL)")
		}),
	}
	if ans != nil {
		s.computeV1ModelVersionsFn = func(_ context.Context, r *http.Request) (*computed, error) {
			return v1ModelVersionsAnswer(r, ans, false, "")
		}
	}
	return s, up
}

// v1DetailBody's object, the body the fake compute answers (its ETag measured on node: v1DetailETag).
var versionBody = superjson.Object{{Key: "id", Val: int64(42)}, {Key: "name", Val: "a"}}

func TestServeV1ModelVersionsOffHandsBack(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up := versionServer(t, reg, false, &v1models.VersionAnswer{Body: versionBody})
	w := httptest.NewRecorder()
	s.ServeV1ModelVersionsHTTP(w, v1Request("/api/v1/model-versions/42", nil))
	if up.count() != 1 || w.Code != http.StatusTeapot {
		t.Fatalf("handed back %d times, code %d; want 1, the app's 418", up.count(), w.Code)
	}
	if v := v1Count(t, reg, EndpointV1ModelVersions, "feed_go_fallback_total", map[string]string{"reason": "v1-model-versions-off"}); v != 1 {
		t.Errorf("v1-model-versions-off fallbacks = %v, want 1", v)
	}
}

// A served answer carries Node's headers for it, in the anonymous arm of MixedAuthEndpoint (Vary:
// Authorization, the public cache) unless the handler set its own `private, no-store`; a not-found
// answer is Node's 404 with the same headers.
func TestServeV1ModelVersionsWritesNodesAnswer(t *testing.T) {
	for _, c := range []struct {
		name   string
		ans    v1models.VersionAnswer
		status int
		cc     string
		out    string
	}{
		{"public", v1models.VersionAnswer{Body: versionBody}, http.StatusOK, v1PublicCC, "served"},
		{"handler's no-store", v1models.VersionAnswer{Body: versionBody, NoStore: true}, http.StatusOK, v1DetailCC, "served"},
		{"not found", v1models.VersionAnswer{Body: versionBody, NotFound: true}, http.StatusNotFound, v1PublicCC, OutcomeNotFound},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			ans := c.ans
			s, up := versionServer(t, reg, true, &ans)
			w := httptest.NewRecorder()
			s.ServeV1ModelVersionsHTTP(w, v1Request("/api/v1/model-versions/42", nil))
			if up.count() != 0 {
				t.Fatalf("handed back %d times", up.count())
			}
			if w.Code != c.status || w.Body.String() != v1DetailBody {
				t.Fatalf("code %d body %q", w.Code, w.Body.String())
			}
			want := map[string]string{
				"X-Frame-Options":              "DENY",
				"Vary":                         "Authorization",
				"Access-Control-Allow-Origin":  "*",
				"Access-Control-Allow-Headers": "Authorization, Content-Type, *",
				"Access-Control-Allow-Methods": "GET",
				"Cache-Control":                c.cc,
				"Etag":                         v1DetailETag,
				"Content-Type":                 "application/json; charset=utf-8",
				ServedByHeader:                 ServedByGo,
			}
			for k, v := range want {
				if got := w.Header().Get(k); got != v {
					t.Errorf("%s = %q, want %q", k, got, v)
				}
			}
			if v := v1Count(t, reg, EndpointV1ModelVersions, "feed_go_requests_total", map[string]string{"outcome": c.out}); v != 1 {
				t.Errorf("outcome %s = %v, want 1", c.out, v)
			}
			// Next's fresh: a conditional request the ETag satisfies is the 304.
			w = httptest.NewRecorder()
			s.ServeV1ModelVersionsHTTP(w, v1Request("/api/v1/model-versions/42", map[string]string{"If-None-Match": v1DetailETag}))
			if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
				t.Errorf("conditional: code %d body %q", w.Code, w.Body.String())
			}
		})
	}
}

// Every request this route cannot read as a signed-out caller's falls back under its own reason
// before the port runs; the control reaches the port (here unconfigured: no image location).
func TestComputeV1ModelVersionsHandsBack(t *testing.T) {
	s := &Server{V1Models: &V1ModelsDeps{Deps: &v1models.Deps{}}}
	for _, c := range []struct {
		name    string
		method  string
		target  string
		headers map[string]string
		reason  string
	}{
		{"control", http.MethodGet, "/api/v1/model-versions/42", nil, "v1-model-versions-unconfigured-urls"},
		{"post", http.MethodPost, "/api/v1/model-versions/42", nil, "method"},
		{"authorization", http.MethodGet, "/api/v1/model-versions/42", map[string]string{"Authorization": "Bearer k"}, "bearer-token"},
		{"empty authorization", http.MethodGet, "/api/v1/model-versions/42", map[string]string{"Authorization": ""}, "bearer-token"},
		{"token", http.MethodGet, "/api/v1/model-versions/42?token=k", nil, "bearer-token"},
		{"empty token", http.MethodGet, "/api/v1/model-versions/42?token=", nil, "v1-model-versions-unconfigured-urls"},
		{"session cookie", http.MethodGet, "/api/v1/model-versions/42", map[string]string{"Cookie": "__Secure-civitai-token=x"}, "v1-model-versions-session-cookie"},
		{"other cookie", http.MethodGet, "/api/v1/model-versions/42", map[string]string{"Cookie": "theme=dark"}, "v1-model-versions-unconfigured-urls"},
		{"etag", http.MethodGet, "/api/v1/model-versions/42?etag=abc", nil, "v1-model-versions-etag"},
		// A query the strict decoder refuses may still carry an etag Node reads: handed back.
		{"malformed etag", http.MethodGet, "/api/v1/model-versions/42?etag=%zz", nil, "v1-model-versions-etag"},
		{"malformed other key", http.MethodGet, "/api/v1/model-versions/42?etag=1&x=%zz", nil, "v1-model-versions-etag"},
		{"by-hash", http.MethodGet, "/api/v1/model-versions/by-hash/ABC", nil, "v1-model-versions-path"},
		{"mini", http.MethodGet, "/api/v1/model-versions/mini/42", nil, "v1-model-versions-path"},
		{"trailing slash", http.MethodGet, "/api/v1/model-versions/42/", nil, "v1-model-versions-path"},
		{"not a number", http.MethodGet, "/api/v1/model-versions/abc", nil, "v1-model-versions-id"},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequestWithContext(context.Background(), c.method, c.target, nil)
			r.Host = "site.example.test"
			for k, v := range c.headers {
				r.Header[k] = []string{v}
			}
			_, err := s.computeV1ModelVersions(r.Context(), r)
			if got := fallback.Reason(err); got != c.reason {
				t.Errorf("reason %q (%v), want %q", got, err, c.reason)
			}
		})
	}
}

// The route is mounted with V1Fallback, beside the model routes; with the switch off a request there
// reaches the Node app through it.
func TestPublicMuxMountsV1ModelVersions(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up := versionServer(t, reg, false, nil)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, v1Request("/api/v1/model-versions/42", nil))
	if up.count() != 1 || up.paths[0] != "/api/v1/model-versions/42" {
		t.Fatalf("handed back %d (%v), want the one request", up.count(), up.paths)
	}
	if got := PublicEndpoint("/api/v1/model-versions/42"); got != EndpointV1ModelVersions {
		t.Errorf("PublicEndpoint = %q", got)
	}
}

// A served answer is replayed to the /api/v1 Node app; Node's identical body and headers are a
// match, its 404 to a not-found answer too (compared, never upstream_status).
func TestServeParityV1ModelVersions(t *testing.T) {
	for _, c := range []struct {
		name   string
		ans    v1models.VersionAnswer
		status int
		result string
	}{
		{"found", v1models.VersionAnswer{Body: versionBody}, http.StatusOK, "match"},
		{"not found", v1models.VersionAnswer{Body: versionBody, NotFound: true}, http.StatusNotFound, "match_empty"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			ans := c.ans
			s, _ := versionServer(t, reg, true, &ans)
			node := restAnswer(c.status, v1DetailBody, v1PublicCC, v1DetailETag)
			s.Parity = &ServeParity{V1Upstream: node, Queue: make(chan struct{}, 4), Timeout: 2 * time.Second,
				Rates: map[string]float64{EndpointV1ModelVersions: 1}, Random: func() float64 { return 0 }}
			w := httptest.NewRecorder()
			s.ServeV1ModelVersionsHTTP(w, v1Request("/api/v1/model-versions/42", nil))
			s.shadows.Wait()
			if node.callCount() != 1 || node.urls[0] != "/api/v1/model-versions/42" {
				t.Fatalf("replays %d (%v), want 1", node.callCount(), node.urls)
			}
			if v := v1ParityOutcome(t, reg, EndpointV1ModelVersions, ParityCompared); v != 1 {
				t.Errorf("compared = %v, want 1", v)
			}
			v, _ := metricValue(t, reg, "feed_go_shadow_compare_total",
				map[string]string{"feed_endpoint": EndpointV1ModelVersions, "result": c.result, SourceLabel: SourceServeParity})
			if v != 1 {
				t.Errorf("result %s = %v, want 1", c.result, v)
			}
		})
	}
}

// FEED_GO_SERVE_PARITY_ENDPOINT_RATES: an endpoint's own rate wins over the global one, both ways.
func TestServeParityEndpointRates(t *testing.T) {
	up := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	half := func() float64 { return 0.5 }
	for _, c := range []struct {
		name     string
		rate     float64
		rates    map[string]float64
		endpoint string
		want     bool
	}{
		{"global only", 0.6, nil, EndpointV1ModelVersions, true},
		{"global below the draw", 0.4, nil, EndpointV1ModelVersions, false},
		{"own rate above, global off", 0, map[string]float64{EndpointV1ModelVersions: 0.6}, EndpointV1ModelVersions, true},
		{"own rate below, global above", 0.6, map[string]float64{EndpointV1ModelVersions: 0.4}, EndpointV1ModelVersions, false},
		{"own rate 0 turns it off", 1, map[string]float64{EndpointV1ModelVersions: 0}, EndpointV1ModelVersions, false},
		{"another endpoint's rate", 0.4, map[string]float64{EndpointV1Models: 1}, EndpointV1ModelVersions, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			p := &ServeParity{Rate: c.rate, Rates: c.rates, V1Upstream: up, Random: half}
			if got := p.on(c.endpoint) && p.draw(c.endpoint); got != c.want {
				t.Errorf("sampled %v, want %v", got, c.want)
			}
		})
	}
}
