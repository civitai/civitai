package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The Node app's implementation of the GET /api/v1/models list (EndpointV1Models) is deleted: it
// answers the route by forwarding to this service (no hand-back), so nothing here may still treat the
// Node app as an independent answer for it. The serve-side parity sampler does not replay it, and its
// shadow endpoint is not mounted. `[id]` (EndpointV1ModelsID) and the images route (EndpointV1Images)
// were deleted before it (v1modelsid_node_deleted_test.go, v1images_node_deleted_test.go), so no
// public REST route but model-versions is replayed, and none is shadowed; the controls below are the
// model-versions route (replayed) and image.getInfinite (shadowed).

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutTheModelList(t *testing.T) {
	want := []string{"infinite", "v1-model-versions", "remix-gallery-visibility"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	stub := http.NotFoundHandler()
	p := &ServeParity{Rate: 1, Upstream: stub, V1Upstream: stub, V1ImagesUpstream: stub}
	if p.on(EndpointV1Models) {
		t.Fatal("the sampler is on for v1-models, with its upstream set")
	}
	if !p.on(EndpointV1ModelVersions) { // control: the same sampler, the same upstream, replays model-versions
		t.Fatal("the sampler is off for v1-model-versions")
	}
}

// replaysModelVersionsOnce is the replay control on a v1ParitySrv server: the model-versions route,
// switched on over a fixed answer, served on the same server and sampler, is replayed once to the
// same /api/v1 Node app.
func replaysModelVersionsOnce(t *testing.T, s *Server, reg *prometheus.Registry, node *nodeStub) {
	t.Helper()
	before := node.callCount()
	s.ServeV1ModelVersions = true
	s.computeV1ModelVersionsFn = func(_ context.Context, r *http.Request) (*computed, error) {
		return v1ModelVersionsAnswer(r, &v1models.VersionAnswer{Body: versionBody}, false, "")
	}
	s.ServeV1ModelVersionsHTTP(httptest.NewRecorder(), v1Request("/api/v1/model-versions/42", nil))
	s.shadows.Wait()
	if n, v := node.callCount()-before, v1ParityTotal(t, reg, EndpointV1ModelVersions); n != 1 || v != 1 {
		t.Fatalf("control: model-versions replays=%d outcomes=%v, want 1, 1", n, v)
	}
}

// A served list answer, signed out or an API key's (decided as Node searches it, signed out), is never
// replayed, at rate 1 with the /api/v1 upstream set; before the deletion both were replayed once
// (compared). The served 200 is the positive control that the request reached the compute and was
// answered; the model-versions route on the same server is replayed once (the control that the
// sampler is on).
func TestServeParityNeverReplaysTheModelList(t *testing.T) {
	for _, tc := range []struct {
		name    string
		headers map[string]string
	}{
		{"signed out", nil},
		{"an API key", map[string]string{"Authorization": "Bearer k-read"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			node := restAnswer(http.StatusOK, v1ListBody, "max-age=0, private, no-cache", v1ListETag)
			s, trpcNode := v1ParitySrv(t, reg, node)
			s.Resolver, _ = v1BearerResolver(t)
			s.V1ModelsServeCredential = true
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", tc.headers))
			s.shadows.Wait()
			if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("precondition: code=%d served-by=%q, want Go's 200", w.Code, w.Header().Get(ServedByHeader))
			}
			if n := node.callCount() + trpcNode.callCount(); n != 0 {
				t.Fatalf("v1-models replays = %d, want 0", n)
			}
			if v := v1ParityTotal(t, reg, EndpointV1Models); v != 0 {
				t.Fatalf("serve_parity{v1-models} = %v, want 0", v)
			}
			replaysModelVersionsOnce(t, s, reg, node)
		})
	}
}

// No serve-parity series is seeded for the list; model-versions' are (the control).
func TestServeParitySeriesWithoutTheModelList(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// 3 replayed routes x 11 outcomes, less node_not_found on the 2 that are not
	// remix-gallery-visibility and skipped_training_data_omitted on the 2 that are not the model-versions
	// route.
	if n := testutil.CollectAndCount(m.ServeParity); n != 3*11-2-2 {
		t.Fatalf("feed_go_serve_parity_total has %d series, want 29", n)
	}
	for _, o := range ServeParityOutcomes {
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1Models, "outcome": o}); found {
			t.Errorf("serve_parity{v1-models,%s} is seeded", o)
		}
		if o == "node_not_found" {
			continue // remix-gallery-visibility's alone (DESIGN.md §7.2)
		}
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "outcome": o}); !found {
			t.Errorf("control: serve_parity{v1-model-versions,%s} is not seeded", o)
		}
	}
	// Nor a serve-parity comparison or response series (source="serve-parity").
	for _, r := range []string{"match", "fields", "order", "membership", "match_empty", "bad_request"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointV1Models, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_compare{v1-models,%s,serve-parity} is seeded, but v1-models is not replayed", r)
		}
	}
	for _, r := range []string{"match", "mismatch", "uncompared"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_response_total", map[string]string{"feed_endpoint": EndpointV1Models, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_response{v1-models,%s,serve-parity} is seeded, but v1-models is not replayed", r)
		}
	}
	if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "result": "match", SourceLabel: SourceServeParity}); !found {
		t.Error("control: shadow_compare{v1-model-versions,match,serve-parity} is not seeded")
	}
}

// The model list's shadow endpoint is not routed (the mux's 404, on POST as on GET), nor `[id]`'s;
// image.getInfinite's is (a POST of a body that is not JSON reaches its handler: not a 404).
func TestModelListShadowEndpointIsNotMounted(t *testing.T) {
	internal := InternalMux(muxServer(), okHandler(), false)
	post := func(path string) int {
		w := httptest.NewRecorder()
		internal.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader("not json")))
		return w.Code
	}
	for _, path := range []string{"/internal/shadow" + V1ModelsPath, "/internal/shadow" + V1ModelsPath + "/id"} {
		if code := post(path); code != http.StatusNotFound {
			t.Fatalf("POST %s: %d, want 404", path, code)
		}
	}
	if code := post("/internal/shadow/" + ProcedureInfinite); code == http.StatusNotFound {
		t.Fatalf("control: POST /internal/shadow/%s: 404, want it routed", ProcedureInfinite)
	}
}
