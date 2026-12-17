package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The Node app's implementation of `GET /api/v1/model-versions/[id]` (EndpointV1ModelVersions) is
// deleted (DESIGN.md §20.8): it answers the route by forwarding to this service (no hand-back), so the
// serve-side parity sampler no longer replays it, signed or not (§37.3, §37.6). A replay would only
// compare this service with itself, and a signed key replay would also have this service bookkeep the
// key a second time. The control is the public model list: the same sampler, the same /api/v1
// upstream, still replayed.

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutModelVersions(t *testing.T) {
	want := []string{"infinite", "v1-models", "remix-gallery-visibility"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	stub := http.NotFoundHandler()
	p := &ServeParity{Rate: 1, Upstream: stub, V1Upstream: stub, Rates: map[string]float64{EndpointV1ModelVersions: 1},
		V1ModelVersionsKeys: true, KeyReplaySecret: replaySecret}
	if p.on(EndpointV1ModelVersions) {
		t.Fatal("the sampler is on for v1-model-versions, with its upstream, its own rate and the key switch set")
	}
	if !p.on(EndpointV1Models) { // control: the same sampler and upstream replay the list
		t.Fatal("the sampler is off for v1-models")
	}
}

// versionsParitySrv is v1ParitySrv with the model-versions route on over ans, its own rate 1 and the
// key-replay switch on with a secret: everything a replay of it needed before the deletion.
func versionsParitySrv(t *testing.T, reg *prometheus.Registry, node *nodeStub, ans *v1models.VersionAnswer) *Server {
	t.Helper()
	s, trpcNode := v1ParitySrv(t, reg, node)
	t.Cleanup(func() {
		if n := trpcNode.callCount(); n != 0 {
			t.Errorf("replays to the tRPC app = %d, want 0", n)
		}
	})
	s.ServeV1ModelVersions = true
	s.computeV1ModelVersionsFn = func(_ context.Context, r *http.Request) (*computed, error) {
		return v1ModelVersionsAnswer(r, ans, false, "")
	}
	s.Parity.Rates = map[string]float64{EndpointV1ModelVersions: 1}
	s.Parity.V1ModelVersionsKeys, s.Parity.KeyReplaySecret = true, replaySecret
	s.Parity.Now = func() time.Time { return time.Unix(replayNowS, 0) }
	return s
}

// listReplayedOnce is the control on the same server: a served list answer is replayed once to the
// same /api/v1 Node app.
func listReplayedOnce(t *testing.T, s *Server, reg *prometheus.Registry, node *nodeStub) {
	t.Helper()
	before := node.callCount()
	s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request("/api/v1/models?limit=2", nil))
	s.shadows.Wait()
	if n, v := node.callCount()-before, v1ParityTotal(t, reg, EndpointV1Models); n != 1 || v != 1 {
		t.Fatalf("control: list replays=%d outcomes=%v, want 1, 1", n, v)
	}
}

// A served model-versions answer (found, not found) is never replayed, at its own rate 1 with the
// /api/v1 upstream and the key switch set; before the deletion each was replayed once (compared,
// TestServeParityV1ModelVersions). The served answer is the positive control that the request reached
// the compute; the list on the same server is replayed once (the control that the sampler is on).
func TestServeParityNeverReplaysModelVersions(t *testing.T) {
	for _, c := range []struct {
		name   string
		ans    v1models.VersionAnswer
		status int
	}{
		{"found", v1models.VersionAnswer{Body: versionBody}, http.StatusOK},
		{"not found", v1models.VersionAnswer{Body: versionBody, NotFound: true}, http.StatusNotFound},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			node := restAnswer(http.StatusOK, v1DetailBody, v1PublicCC, v1DetailETag)
			ans := c.ans
			s := versionsParitySrv(t, reg, node, &ans)
			w := httptest.NewRecorder()
			s.ServeV1ModelVersionsHTTP(w, v1Request("/api/v1/model-versions/42", nil))
			s.shadows.Wait()
			if w.Code != c.status || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("precondition: code=%d served-by=%q, want Go's %d", w.Code, w.Header().Get(ServedByHeader), c.status)
			}
			if n := node.callCount(); n != 0 {
				t.Fatalf("model-versions replays = %d (%v), want 0", n, node.urls)
			}
			if v := v1ParityTotal(t, reg, EndpointV1ModelVersions); v != 0 {
				t.Fatalf("serve_parity{v1-model-versions} = %v, want 0", v)
			}
			listReplayedOnce(t, s, reg, node)
		})
	}
}

// The seam with the credential port (#12440) and the key switch (#12453): the REAL compute decides a
// full-scope key's caller (v1ModelVersionsCaller over the real resolver), the port (stubbed) answers it,
// the answer is served, and with FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS on and a secret it is never
// replayed, signed or not, and no signed outcome is counted. Before the deletion it was replayed once,
// signed (TestServedKeyAnswerIsReplayedSigned), so this service never bookkeeps the key a second time.
func TestServedKeyAnswerIsNeverReplayed(t *testing.T) {
	r, _ := v1BearerResolver(t)
	for _, c := range []struct {
		name, target string
		headers      map[string]string
	}{
		{"an Authorization key", "/api/v1/model-versions/42", map[string]string{"Authorization": "Bearer k-full"}},
		{"a ?token= key", "/api/v1/model-versions/42?token=k-full", nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			node := restAnswer(http.StatusOK, v1DetailBody, v1PublicCC, v1DetailETag)
			s, _ := versionServer(t, reg, true, nil)
			s.Resolver, s.V1ModelVersionsServeCredential = r, true
			s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{}}
			var viewers []*v1models.VersionViewer
			s.serveModelVersionFn = func(_ context.Context, _ *v1models.Deps, req v1models.VersionRequest) (*v1models.VersionAnswer, error) {
				viewers = append(viewers, req.Viewer)
				return &v1models.VersionAnswer{Body: versionBody}, nil
			}
			s.Parity = &ServeParity{V1Upstream: node, Queue: make(chan struct{}, 4), Timeout: 2 * time.Second,
				Rates: map[string]float64{EndpointV1ModelVersions: 1}, Random: func() float64 { return 0 },
				V1ModelVersionsKeys: true, KeyReplaySecret: replaySecret, Now: func() time.Time { return time.Unix(replayNowS, 0) }}
			w := httptest.NewRecorder()
			s.ServeV1ModelVersionsHTTP(w, v1Request(c.target, c.headers))
			s.shadows.Wait()
			if w.Code != http.StatusOK || len(viewers) != 1 || viewers[0] == nil || viewers[0].ID != 61 {
				t.Fatalf("precondition: code %d, viewers %+v; want the key's user served", w.Code, viewers)
			}
			if n := node.callCount(); n != 0 {
				t.Fatalf("replays = %d, headers %v; want 0", n, node.headers)
			}
			if v := v1ParityTotal(t, reg, EndpointV1ModelVersions); v != 0 {
				t.Fatalf("serve_parity{v1-model-versions} = %v, want 0", v)
			}
			if n := testutil.CollectAndCount(s.Metrics.ServeParitySigned); n != 0 {
				t.Fatalf("feed_go_serve_parity_signed_total has %d series, want 0", n)
			}
		})
	}
}

// No serve-parity series is seeded for model-versions, signed or not; the list's are (the control).
func TestServeParitySeriesWithoutModelVersions(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// 3 replayed routes x 11 outcomes, less node_not_found on the 2 that are not
	// remix-gallery-visibility and skipped_training_data_omitted on the 2 that are not the model list.
	if n := testutil.CollectAndCount(m.ServeParity); n != 3*11-2-2 {
		t.Fatalf("feed_go_serve_parity_total has %d series, want 29", n)
	}
	if n := testutil.CollectAndCount(m.ServeParitySigned); n != 0 {
		t.Fatalf("feed_go_serve_parity_signed_total has %d series, want 0 (model-versions alone was signed)", n)
	}
	for _, o := range ServeParityOutcomes {
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "outcome": o}); found {
			t.Errorf("serve_parity{v1-model-versions,%s} is seeded", o)
		}
		if o == ParityNodeNotFound {
			continue // remix-gallery-visibility's alone (DESIGN.md §7.2)
		}
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1Models, "outcome": o}); !found {
			t.Errorf("control: serve_parity{v1-models,%s} is not seeded", o)
		}
	}
	for _, r := range []string{"match", "fields", "membership", "match_empty", "bad_request"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_compare{v1-model-versions,%s,serve-parity} is seeded, but it is not replayed", r)
		}
	}
}
