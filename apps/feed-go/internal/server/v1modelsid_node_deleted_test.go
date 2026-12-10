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

// The Node app's implementation of GET /api/v1/models/[id] (EndpointV1ModelsID) is deleted: it answers
// the route by forwarding to this service (no hand-back), so nothing here may still treat the Node app
// as an independent answer for it. The serve-side parity sampler does not replay it, and its shadow
// endpoint is not mounted. The list (EndpointV1Models) keeps both.

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutTheModelID(t *testing.T) {
	want := []string{"infinite", "model-getall", "v1-models", "v1-model-versions", "v1-images", "remix-gallery-visibility"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	stub := http.NotFoundHandler()
	p := &ServeParity{Rate: 1, Upstream: stub, V1Upstream: stub, V1ImagesUpstream: stub}
	if p.on(EndpointV1ModelsID) {
		t.Fatal("the sampler is on for v1-models-id, with its upstream set")
	}
	if !p.on(EndpointV1Models) { // control: the same sampler, the same upstream, replays the list
		t.Fatal("the sampler is off for v1-models")
	}
}

// A served `[id]` answer is never replayed, at rate 1 with the /api/v1 upstream set: signed out, and the
// two credential forms the sampler used to replay or count (a `?token=` with no Authorization line,
// which it replayed with the token; a Bearer key, which it counted skipped_credential). Before the
// deletion the first two were replayed once (compared) and the third counted. The served 200 is the
// positive control that the request reached the compute and was answered; the list on the same server
// is replayed once (the control that the sampler is on).
func TestServeParityNeverReplaysTheModelID(t *testing.T) {
	for _, tc := range []struct {
		name, target string
		headers      map[string]string
	}{
		{"signed out", "/api/v1/models/42", nil},
		{"a ?token= with no Authorization line", "/api/v1/models/42?token=k-unknown", nil},
		{"a Bearer key", "/api/v1/models/42", map[string]string{"Authorization": "Bearer k-read"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			node := restAnswer(http.StatusOK, v1DetailBody, v1DetailCC, v1DetailETag)
			s, trpcNode := v1ParitySrv(t, reg, node)
			s.Resolver, _ = v1BearerResolver(t)
			s.V1BearerAuth = true
			w := httptest.NewRecorder()
			s.ServeV1ModelsIDHTTP(w, v1Request(tc.target, tc.headers))
			s.shadows.Wait()
			if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("precondition: code=%d served-by=%q, want Go's 200", w.Code, w.Header().Get(ServedByHeader))
			}
			if n := node.callCount() + trpcNode.callCount(); n != 0 {
				t.Fatalf("v1-models-id replays = %d, want 0", n)
			}
			if v := v1ParityTotal(t, reg, EndpointV1ModelsID); v != 0 {
				t.Fatalf("serve_parity{v1-models-id} = %v, want 0 (not even skipped_credential)", v)
			}
			// Control: the list on the same server and sampler is replayed once.
			s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request("/api/v1/models?limit=2", nil))
			s.shadows.Wait()
			if node.callCount() != 1 || v1ParityTotal(t, reg, EndpointV1Models) != 1 {
				t.Fatalf("control: list replays=%d outcomes=%v, want 1, 1", node.callCount(), v1ParityTotal(t, reg, EndpointV1Models))
			}
		})
	}
}

// No serve-parity series is seeded for `[id]`; the list's are (the control).
func TestServeParitySeriesWithoutTheModelID(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// 6 replayed routes x 11 outcomes, less node_not_found on the 5 that are not
	// remix-gallery-visibility and skipped_training_data_omitted on the 4 that are not the model list or
	// the model-versions route.
	if n := testutil.CollectAndCount(m.ServeParity); n != 6*11-5-4 {
		t.Fatalf("feed_go_serve_parity_total has %d series, want 57", n)
	}
	for _, o := range ServeParityOutcomes {
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1ModelsID, "outcome": o}); found {
			t.Errorf("serve_parity{v1-models-id,%s} is seeded", o)
		}
		if o == "node_not_found" {
			continue // remix-gallery-visibility's alone (DESIGN.md §7.2)
		}
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1Models, "outcome": o}); !found {
			t.Errorf("control: serve_parity{v1-models,%s} is not seeded", o)
		}
	}
	// Nor a serve-parity comparison or response series (source="serve-parity").
	for _, r := range []string{"match", "match_empty", "match_cached", "fields", "membership", "bad_request"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointV1ModelsID, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_compare{v1-models-id,%s,serve-parity} is seeded, but v1-models-id is not replayed", r)
		}
	}
	for _, r := range []string{"match", "mismatch", "uncompared"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_response_total", map[string]string{"feed_endpoint": EndpointV1ModelsID, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_response{v1-models-id,%s,serve-parity} is seeded, but v1-models-id is not replayed", r)
		}
	}
	if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointV1Models, "result": "match", SourceLabel: SourceServeParity}); !found {
		t.Error("control: shadow_compare{v1-models,match,serve-parity} is not seeded")
	}
}

// `[id]`'s shadow endpoint is not routed (the mux's 404, on POST as on GET); the list's is (a POST of a
// body that is not JSON reaches its handler: not a 404).
func TestModelIDShadowEndpointIsNotMounted(t *testing.T) {
	internal := InternalMux(muxServer(), okHandler(), false)
	post := func(path string) int {
		w := httptest.NewRecorder()
		internal.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader("not json")))
		return w.Code
	}
	if code := post("/internal/shadow" + V1ModelsPath + "/id"); code != http.StatusNotFound {
		t.Fatalf("POST /internal/shadow%s/id: %d, want 404", V1ModelsPath, code)
	}
	if code := post("/internal/shadow" + V1ModelsPath); code == http.StatusNotFound {
		t.Fatalf("control: POST /internal/shadow%s: 404, want it routed", V1ModelsPath)
	}
}
