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

// The Node app's implementation of image.getImagesAsPostsInfinite (EndpointAsPosts) is deleted: it
// answers the procedure by forwarding to this service (no hand-back), so nothing here may still treat
// the Node app as an independent answer for it. The serve-side parity sampler does not replay it, and
// its shadow endpoint is not mounted.

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutTheGallery(t *testing.T) {
	want := []string{"infinite", "model-getall", "v1-models", "v1-model-versions", "v1-images", "remix-gallery-visibility"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	p := &ServeParity{Rate: 1, Upstream: http.NotFoundHandler()}
	if p.on(EndpointAsPosts) {
		t.Fatal("the sampler is on for as-posts")
	}
	if !p.on(EndpointInfinite) { // control: the same sampler and upstream replay image.getInfinite
		t.Fatal("the sampler is off for infinite")
	}
}

// A served gallery answer is never replayed, at rate 1 with an upstream; the same server replays a
// served image.getInfinite answer (positive control: the sampler and the upstream work).
func TestServeParityNeverReplaysTheGallery(t *testing.T) {
	reg := prometheus.NewRegistry()
	node := nodeAnswering(servedPayload)
	s, fb := paritySrv(reg, served(nil), node)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, publicRequest())
	s.shadows.Wait()
	if w.Code != http.StatusOK || fb.calls != 0 {
		t.Fatalf("gallery: code=%d proxied=%d, want Go's 200", w.Code, fb.calls)
	}
	if n := node.callCount(); n != 0 {
		t.Fatalf("gallery replays = %d, want 0", n)
	}
	for _, o := range ServeParityOutcomes {
		if v := parityOutcome(t, reg, EndpointAsPosts, o); v != 0 {
			t.Fatalf("serve_parity{as-posts,%s} = %v, want 0", o, v)
		}
	}
	w = httptest.NewRecorder()
	s.ServeInfiniteHTTP(w, parityRequest())
	s.shadows.Wait()
	if n := node.callCount(); n != 1 {
		t.Fatalf("control: infinite replays = %d, want 1", n)
	}
}

// No serve-parity series is seeded for the gallery; image.getInfinite's are (the control).
func TestServeParitySeriesWithoutTheGallery(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// 6 replayed routes x 11 outcomes, less node_not_found on the 5 that are not
	// remix-gallery-visibility and skipped_training_data_omitted on the 4 that are not the model list or
	// the model-versions route.
	if n := testutil.CollectAndCount(m.ServeParity); n != 6*11-5-4 {
		t.Fatalf("feed_go_serve_parity_total has %d series, want 57", n)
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
				case EndpointAsPosts:
					t.Errorf("a serve-parity series is seeded for as-posts: %v", mt.GetLabel())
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
}

// The gallery's shadow endpoint is not routed (the mux's 404); image.getInfinite's is (a POST of a
// body that is not JSON reaches its handler: 400).
func TestGalleryShadowEndpointIsNotMounted(t *testing.T) {
	internal := InternalMux(muxServer(), okHandler(), false)
	post := func(path string) int {
		w := httptest.NewRecorder()
		internal.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader("not json")))
		return w.Code
	}
	if code := post("/internal/shadow/" + Procedure); code != http.StatusNotFound {
		t.Fatalf("POST /internal/shadow/%s: %d, want 404", Procedure, code)
	}
	if code := post("/internal/shadow/" + ProcedureInfinite); code == http.StatusNotFound {
		t.Fatalf("control: POST /internal/shadow/%s: 404, want it routed", ProcedureInfinite)
	}
}
