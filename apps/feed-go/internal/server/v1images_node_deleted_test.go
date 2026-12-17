package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

// The Node app's implementation of GET /api/v1/images (EndpointV1Images) is deleted: it answers the
// route by forwarding to this service (no hand-back), so nothing here may still treat the Node app as
// an independent answer for it. The serve-side parity sampler does not replay it, and its shadow
// endpoint is not mounted.

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutV1Images(t *testing.T) {
	want := []string{"infinite", "remix-gallery-visibility"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	stub := http.NotFoundHandler()
	p := &ServeParity{Rate: 1, Upstream: stub, V1Upstream: stub, V1ImagesUpstream: stub}
	if p.on(EndpointV1Images) {
		t.Fatal("the sampler is on for v1-images, with its upstream set")
	}
	if !p.on(EndpointInfinite) { // control: the same sampler replays image.getInfinite
		t.Fatal("the sampler is off for infinite")
	}
}

// A served images answer, signed out or an API key's, is never replayed, at rate 1 with the images
// upstream set (FEED_GO_SERVE_PARITY_V1_IMAGES); before the deletion both were replayed once
// (compared). The served 200 is the positive control: the request reached the compute and was answered.
func TestServeParityNeverReplaysV1Images(t *testing.T) {
	for _, tc := range []struct {
		name    string
		headers map[string]string
	}{
		{"signed out", nil},
		{"an API key", map[string]string{"Authorization": "Bearer k-media-read"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil
			resolver, _ := bearerResolver(t)
			s.Resolver, s.V1, s.ServeV1ImagesBearer = resolver, keyedV1Deps(&recordingFeed{}), true
			node := restAnswer(http.StatusOK, `{"items":[],"metadata":{}}`, "max-age=0, private, no-cache", `"x"`)
			s.Parity = &ServeParity{Rate: 1, Upstream: nodeAnswering(servedPayload), V1Upstream: node, V1ImagesUpstream: node,
				Queue: make(chan struct{}, 4), Timeout: 2 * time.Second, Random: func() float64 { return 0 }}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, v1Request("/api/v1/images?userId=42", tc.headers))
			s.shadows.Wait()
			if w.Code != http.StatusOK || up.count() != 0 {
				t.Fatalf("code %d proxied %d, want a served 200", w.Code, up.count())
			}
			if n := node.callCount(); n != 0 {
				t.Fatalf("v1-images replays = %d, want 0", n)
			}
			if v := v1ParityTotal(t, reg, EndpointV1Images); v != 0 {
				t.Fatalf("serve_parity{v1-images} = %v, want 0", v)
			}
		})
	}
}

// No serve-parity series is seeded for v1-images; image.getInfinite's are (the control).
func TestServeParitySeriesWithoutV1Images(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	// 2 replayed routes x 11 outcomes, less node_not_found on the 1 that is not
	// remix-gallery-visibility and skipped_training_data_omitted on both (the model list's and
	// model-versions', neither replayed: modellist_ and modelversions_node_deleted_test.go).
	if n := testutil.CollectAndCount(m.ServeParity); n != 2*11-1-2 {
		t.Fatalf("feed_go_serve_parity_total has %d series, want 19", n)
	}
	for _, o := range ServeParityOutcomes {
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1Images, "outcome": o}); found {
			t.Errorf("serve_parity{v1-images,%s} is seeded", o)
		}
		if o == ParityNodeNotFound || o == ParitySkippedTrainingDataOmitted {
			continue // remix-gallery-visibility's alone (DESIGN.md §7.2); the model routes' alone, neither replayed
		}
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointInfinite, "outcome": o}); !found {
			t.Errorf("control: serve_parity{infinite,%s} is not seeded", o)
		}
	}
	// Nor a serve-parity comparison series (source="serve-parity" of feed_go_shadow_compare_total).
	for _, r := range []string{"match", "fields", "order", "membership", "match_empty", "bad_request"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointV1Images, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_compare{v1-images,%s,serve-parity} is seeded, but v1-images is not replayed", r)
		}
	}
	if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointInfinite, "result": "match", SourceLabel: SourceServeParity}); !found {
		t.Error("control: shadow_compare{infinite,match,serve-parity} is not seeded")
	}
}

// The images route's shadow endpoint is not routed (the mux's 404, on POST as on GET); image.getInfinite's
// is (a POST of a body that is not JSON reaches its handler: not a 404).
func TestV1ImagesShadowEndpointIsNotMounted(t *testing.T) {
	internal := InternalMux(muxServer(), okHandler(), false)
	post := func(path string) int {
		w := httptest.NewRecorder()
		internal.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader("not json")))
		return w.Code
	}
	if code := post("/internal/shadow" + V1ImagesPath); code != http.StatusNotFound {
		t.Fatalf("POST /internal/shadow%s: %d, want 404", V1ImagesPath, code)
	}
	if code := post("/internal/shadow/" + ProcedureInfinite); code == http.StatusNotFound {
		t.Fatalf("control: POST /internal/shadow/%s: 404, want it routed", ProcedureInfinite)
	}
}
