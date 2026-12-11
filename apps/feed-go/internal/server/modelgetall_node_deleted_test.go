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

// The Node app's implementation of model.getAll (EndpointModelGetAll) is deleted: it answers the
// procedure by forwarding to this service (no hand-back), so nothing here may still treat the Node
// app as an independent answer for it. The serve-side parity sampler does not replay it, and its
// shadow endpoint is not mounted.

// modelsRequest is a public model.getAll request, as the browser sends it.
func modelsRequest() *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureModelGetAll+"?input=%7B%7D", nil)
	r.Header.Set("Origin", "https://site.example")
	return r
}

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutModelGetAll(t *testing.T) {
	want := []string{"infinite", "v1-models", "v1-model-versions", "v1-images", "remix-gallery-visibility"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	p := &ServeParity{Rate: 1, Upstream: http.NotFoundHandler()}
	if p.on(EndpointModelGetAll) {
		t.Fatal("the sampler is on for model-getall")
	}
	if !p.on(EndpointInfinite) { // control: the same sampler and upstream replay image.getInfinite
		t.Fatal("the sampler is off for infinite")
	}
}

// A served model.getAll answer is never replayed, at rate 1 with an upstream; the same server
// replays a served image.getInfinite answer (positive control: the sampler and the upstream work).
func TestServeParityNeverReplaysModelGetAll(t *testing.T) {
	reg := prometheus.NewRegistry()
	node := nodeAnswering(servedPayload)
	s, fb := paritySrv(reg, served(nil), node)
	s.ServeInfinite, s.ServeModelGetAll = true, true
	s.computeInfiniteFn, s.computeModelsFn = served(nil), served(nil)
	w := httptest.NewRecorder()
	s.ServeModelGetAllHTTP(w, modelsRequest())
	s.shadows.Wait()
	if w.Code != http.StatusOK || fb.calls != 0 {
		t.Fatalf("model.getAll: code=%d proxied=%d, want Go's 200", w.Code, fb.calls)
	}
	if n := node.callCount(); n != 0 {
		t.Fatalf("model.getAll replays = %d, want 0", n)
	}
	for _, o := range ServeParityOutcomes {
		if v := parityOutcome(t, reg, EndpointModelGetAll, o); v != 0 {
			t.Fatalf("serve_parity{model-getall,%s} = %v, want 0", o, v)
		}
	}
	w = httptest.NewRecorder()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureInfinite+"?input=%7B%7D", nil)
	r.Header.Set("Origin", "https://site.example")
	s.ServeInfiniteHTTP(w, r)
	s.shadows.Wait()
	if w.Code != http.StatusOK {
		t.Fatalf("control: infinite code=%d, want 200", w.Code)
	}
	if n := node.callCount(); n != 1 {
		t.Fatalf("control: infinite replays = %d, want 1", n)
	}
}

// No serve-parity series is seeded for model.getAll; image.getInfinite's are (the control).
func TestServeParitySeriesWithoutModelGetAll(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// 5 replayed routes x 11 outcomes, less node_not_found on the 4 that are not
	// remix-gallery-visibility and skipped_training_data_omitted on the 3 that are not the model list or
	// the model-versions route.
	if n := testutil.CollectAndCount(m.ServeParity); n != 5*11-4-3 {
		t.Fatalf("feed_go_serve_parity_total has %d series, want 48", n)
	}
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	infinite := 0
	for _, mf := range mfs {
		if mf.GetName() != "feed_go_serve_parity_total" {
			continue
		}
		for _, mt := range mf.GetMetric() {
			for _, l := range mt.GetLabel() {
				if l.GetName() != EndpointLabel {
					continue
				}
				switch l.GetValue() {
				case EndpointModelGetAll:
					t.Errorf("a serve-parity series is seeded for model-getall: %v", mt.GetLabel())
				case EndpointInfinite:
					infinite++
				}
			}
		}
	}
	// Every outcome but node_not_found (remix-gallery-visibility's alone) and skipped_training_data_omitted
	// (the model list's and model-versions' alone).
	if infinite != len(ServeParityOutcomes)-2 {
		t.Fatalf("control: %d infinite serve-parity series, want %d", infinite, len(ServeParityOutcomes)-2)
	}
	// Nor a serve-parity comparison series (source="serve-parity" of feed_go_shadow_compare_total).
	for _, r := range []string{"match", "fields", "order", "membership", "match_empty"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointModelGetAll, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_compare{model-getall,%s,serve-parity} is seeded, but model-getall is not replayed", r)
		}
	}
	if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointInfinite, "result": "match", SourceLabel: SourceServeParity}); !found {
		t.Error("control: shadow_compare{infinite,match,serve-parity} is not seeded")
	}
}

// model.getAll's shadow endpoint is not routed (the mux's 404); image.getInfinite's is (a POST of a
// body that is not JSON reaches its handler: not a 404).
func TestModelGetAllShadowEndpointIsNotMounted(t *testing.T) {
	internal := InternalMux(muxServer(), okHandler(), false)
	post := func(path string) int {
		w := httptest.NewRecorder()
		internal.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader("not json")))
		return w.Code
	}
	if code := post("/internal/shadow/" + ProcedureModelGetAll); code != http.StatusNotFound {
		t.Fatalf("POST /internal/shadow/%s: %d, want 404", ProcedureModelGetAll, code)
	}
	if code := post("/internal/shadow/" + ProcedureInfinite); code == http.StatusNotFound {
		t.Fatalf("control: POST /internal/shadow/%s: 404, want it routed", ProcedureInfinite)
	}
}
