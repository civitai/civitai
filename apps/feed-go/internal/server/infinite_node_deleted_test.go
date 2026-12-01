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

// The Node app's implementation of image.getInfinite (EndpointInfinite) is deleted: it answers the
// procedure by forwarding to this service (no hand-back), so nothing here may still treat the Node
// app as an independent answer for it. The serve-side parity sampler does not replay it, and its
// shadow and SSR serve endpoints are not mounted.

// infiniteRequest is a public image.getInfinite request, as the browser sends it.
func infiniteRequest() *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureInfinite+"?input=%7B%7D", nil)
	r.Header.Set("Origin", "https://site.example")
	return r
}

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutInfinite(t *testing.T) {
	want := []string{"as-posts", "model-getall", "v1-models", "v1-models-id", "v1-images", "site-search"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	p := &ServeParity{Rate: 1, Upstream: http.NotFoundHandler()}
	if p.on(EndpointInfinite) {
		t.Fatal("the sampler is on for infinite")
	}
	if !p.on(EndpointModelGetAll) { // control: the same sampler and upstream replay model.getAll
		t.Fatal("the sampler is off for model-getall")
	}
}

// A served image.getInfinite answer is never replayed, at rate 1 with an upstream; the same server
// replays a served model.getAll answer (positive control: the sampler and the upstream work).
func TestServeParityNeverReplaysInfinite(t *testing.T) {
	reg := prometheus.NewRegistry()
	node := nodeAnswering(servedPayload)
	s, fb := paritySrv(reg, served(nil), node)
	s.ServeInfinite, s.ServeModelGetAll = true, true
	s.computeInfiniteFn, s.computeModelsFn = served(nil), served(nil)
	w := httptest.NewRecorder()
	s.ServeInfiniteHTTP(w, infiniteRequest())
	s.shadows.Wait()
	if w.Code != http.StatusOK || fb.calls != 0 {
		t.Fatalf("image.getInfinite: code=%d proxied=%d, want Go's 200", w.Code, fb.calls)
	}
	if n := node.callCount(); n != 0 {
		t.Fatalf("image.getInfinite replays = %d, want 0", n)
	}
	for _, o := range ServeParityOutcomes {
		if v := parityOutcome(t, reg, EndpointInfinite, o); v != 0 {
			t.Fatalf("serve_parity{infinite,%s} = %v, want 0", o, v)
		}
	}
	w = httptest.NewRecorder()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureModelGetAll+"?input=%7B%7D", nil)
	r.Header.Set("Origin", "https://site.example")
	s.ServeModelGetAllHTTP(w, r)
	s.shadows.Wait()
	if w.Code != http.StatusOK {
		t.Fatalf("control: model.getAll code=%d, want 200", w.Code)
	}
	if n := node.callCount(); n != 1 {
		t.Fatalf("control: model.getAll replays = %d, want 1", n)
	}
}

// No serve-parity series is seeded for image.getInfinite; model.getAll's are (the control).
func TestServeParitySeriesWithoutInfinite(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	if n := testutil.CollectAndCount(m.ServeParity); n != len(ParityEndpoints)*len(ServeParityOutcomes) {
		t.Fatalf("feed_go_serve_parity_total has %d series, want %d", n, len(ParityEndpoints)*len(ServeParityOutcomes))
	}
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	models := 0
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
				case EndpointInfinite:
					t.Errorf("a serve-parity series is seeded for infinite: %v", mt.GetLabel())
				case EndpointModelGetAll:
					models++
				}
			}
		}
	}
	if models != len(ServeParityOutcomes) {
		t.Fatalf("control: %d model-getall serve-parity series, want %d", models, len(ServeParityOutcomes))
	}
	// Nor a serve-parity comparison series (source="serve-parity" of feed_go_shadow_compare_total).
	for _, r := range []string{"match", "fields", "order", "membership", "match_empty"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointInfinite, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_compare{infinite,%s,serve-parity} is seeded, but infinite is not replayed", r)
		}
	}
	if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointModelGetAll, "result": "match", SourceLabel: SourceServeParity}); !found {
		t.Error("control: shadow_compare{model-getall,match,serve-parity} is not seeded")
	}
}

// image.getInfinite's shadow and SSR serve endpoints are not routed (the mux's 404); model.getAll's
// shadow endpoint is (a POST of a body that is not JSON reaches its handler: not a 404).
func TestInfiniteInternalEndpointsAreNotMounted(t *testing.T) {
	internal := InternalMux(muxServer(), okHandler(), false)
	post := func(path string) int {
		w := httptest.NewRecorder()
		internal.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader("not json")))
		return w.Code
	}
	for _, path := range []string{"/internal/shadow/" + ProcedureInfinite, SSRServePathPrefix + ProcedureInfinite} {
		if code := post(path); code != http.StatusNotFound {
			t.Fatalf("POST %s: %d, want 404", path, code)
		}
	}
	if code := post("/internal/shadow/" + ProcedureModelGetAll); code == http.StatusNotFound {
		t.Fatalf("control: POST /internal/shadow/%s: 404, want it routed", ProcedureModelGetAll)
	}
}
