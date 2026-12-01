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
)

// The Node app's implementation of the GET /api/v1/models list (EndpointV1Models) is deleted: it
// answers the route by forwarding to this service (no hand-back), so nothing here may still treat the
// Node app as an independent answer for it. The serve-side parity sampler does not replay it, and its
// shadow endpoint is not mounted. `[id]` (EndpointV1ModelsID) keeps both.

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutTheModelList(t *testing.T) {
	want := []string{"as-posts", "infinite", "model-getall", "v1-models-id", "v1-images", "site-search"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	stub := http.NotFoundHandler()
	p := &ServeParity{Rate: 1, Upstream: stub, V1Upstream: stub, V1ImagesUpstream: stub}
	if p.on(EndpointV1Models) {
		t.Fatal("the sampler is on for v1-models, with its upstream set")
	}
	if !p.on(EndpointV1ModelsID) { // control: the same sampler, the same upstream, replays [id]
		t.Fatal("the sampler is off for v1-models-id")
	}
}

// A served list answer, signed out or an API key's (decided as Node searches it, signed out), is never
// replayed, at rate 1 with the /api/v1 upstream set; before the deletion both were replayed once
// (compared). The served 200 is the positive control that the request reached the compute and was
// answered; `[id]` on the same server is replayed once (the control that the sampler is on).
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
			// Control: [id] on the same server and sampler is replayed once.
			s.ServeV1ModelsIDHTTP(httptest.NewRecorder(), v1Request("/api/v1/models/42", nil))
			s.shadows.Wait()
			if node.callCount() != 1 || v1ParityTotal(t, reg, EndpointV1ModelsID) != 1 {
				t.Fatalf("control: [id] replays=%d outcomes=%v, want 1, 1", node.callCount(), v1ParityTotal(t, reg, EndpointV1ModelsID))
			}
		})
	}
}

// No serve-parity series is seeded for the list; [id]'s are (the control).
func TestServeParitySeriesWithoutTheModelList(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	if n := testutil.CollectAndCount(m.ServeParity); n != len(ParityEndpoints)*len(ServeParityOutcomes) {
		t.Fatalf("feed_go_serve_parity_total has %d series, want %d", n, len(ParityEndpoints)*len(ServeParityOutcomes))
	}
	for _, o := range ServeParityOutcomes {
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1Models, "outcome": o}); found {
			t.Errorf("serve_parity{v1-models,%s} is seeded", o)
		}
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1ModelsID, "outcome": o}); !found {
			t.Errorf("control: serve_parity{v1-models-id,%s} is not seeded", o)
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
	if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointV1ModelsID, "result": "match", SourceLabel: SourceServeParity}); !found {
		t.Error("control: shadow_compare{v1-models-id,match,serve-parity} is not seeded")
	}
}

// The model list's shadow endpoint is not routed (the mux's 404, on POST as on GET); `[id]`'s is (a
// POST of a body that is not JSON reaches its handler: not a 404).
func TestModelListShadowEndpointIsNotMounted(t *testing.T) {
	internal := InternalMux(muxServer(), okHandler(), false)
	post := func(path string) int {
		w := httptest.NewRecorder()
		internal.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader("not json")))
		return w.Code
	}
	if code := post("/internal/shadow" + V1ModelsPath); code != http.StatusNotFound {
		t.Fatalf("POST /internal/shadow%s: %d, want 404", V1ModelsPath, code)
	}
	if code := post("/internal/shadow" + V1ModelsPath + "/id"); code == http.StatusNotFound {
		t.Fatalf("control: POST /internal/shadow%s/id: 404, want it routed", V1ModelsPath)
	}
}
