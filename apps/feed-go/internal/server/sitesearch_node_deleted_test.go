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
)

// The Node app's implementation of site search (EndpointSearch) is deleted (DESIGN.md §20.3): its
// /api/search route forwards to this service with the no-hand-back header, so nothing here may still
// treat the Node app as an independent answer for it. The serve-side parity sampler does not replay
// it (a replay would reach the forwarder, come back here, compare this service with itself and count
// the viewer's rate-limit window twice), and its shadow endpoint is not mounted.

// The replayed routes, as a literal: a route added or removed must be named here.
func TestServeParityEndpointsWithoutSiteSearch(t *testing.T) {
	want := []string{"infinite", "model-getall", "v1-model-versions", "v1-images", "remix-gallery-visibility"}
	if !reflect.DeepEqual(ParityEndpoints, want) {
		t.Fatalf("ParityEndpoints = %v, want %v", ParityEndpoints, want)
	}
	p := &ServeParity{Rate: 1, Upstream: http.NotFoundHandler(), V1Upstream: http.NotFoundHandler(), V1ImagesUpstream: http.NotFoundHandler()}
	if p.on(EndpointSearch) || p.upstream(EndpointSearch) != nil {
		t.Fatal("the sampler is on for site-search, or has an upstream for it")
	}
	if !p.on(EndpointV1ModelVersions) { // control: the same sampler, with its upstreams, replays /api/v1/model-versions
		t.Fatal("the sampler is off for v1-model-versions")
	}
}

// A served search is never replayed, at rate 1 with every other route's upstream set (a replay could
// reach no app), and stays counted once in the viewer's rate-limit window: the charge the public route
// made when it served it, and nothing else.
func TestServeParityNeverReplaysSiteSearch(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, rate, fallbackNode := searchServer(t, reg, true)
	replayNode := &bodyRecorder{}
	s.Parity = &ServeParity{Rate: 1, Upstream: replayNode, V1Upstream: replayNode, V1ImagesUpstream: replayNode,
		Queue: make(chan struct{}, 4), Timeout: 2 * time.Second, Random: func() float64 { return 0 }}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, nil))
	s.shadows.Wait()
	// Positive control: the search was served here (so it is a request the sampler would draw).
	if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo || w.Body.String() != searchToolsHits {
		t.Fatalf("served code=%d served-by=%q body=%q, want Go's 200", w.Code, w.Header().Get(ServedByHeader), w.Body.String())
	}
	if replayNode.calls != 0 || fallbackNode.calls != 0 {
		t.Fatalf("replays=%d hand-backs=%d, want 0, 0", replayNode.calls, fallbackNode.calls)
	}
	for _, o := range ServeParityOutcomes {
		if v, _ := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointSearch, "outcome": o}); v != 0 {
			t.Fatalf("serve_parity{site-search,%s} = %v, want 0", o, v)
		}
	}
	if got := rate.counts["site-search:rate-limit:ip:192.0.2.7"]; got != 1 {
		t.Fatalf("rate-limit window = %d, want 1 (the served request, counted once)", got)
	}
}

// No serve-parity series is seeded for site search, nor its churn check's; /api/v1/model-versions's
// are (the control).
func TestServeParitySeriesWithoutSiteSearch(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, o := range ServeParityOutcomes {
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointSearch, "outcome": o}); found {
			t.Errorf("serve_parity{site-search,%s} is seeded, but site-search is not replayed", o)
		}
		if o == "node_not_found" {
			continue // remix-gallery-visibility's alone (DESIGN.md §7.2)
		}
		if _, found := metricValue(t, reg, "feed_go_serve_parity_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "outcome": o}); !found {
			t.Errorf("control: serve_parity{v1-model-versions,%s} is not seeded", o)
		}
	}
	for _, r := range []string{"match", "fields", "order", "membership", "facet_counts", "bad_request"} {
		if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointSearch, "result": r, SourceLabel: SourceServeParity}); found {
			t.Errorf("shadow_compare{site-search,%s,serve-parity} is seeded, but site-search is not replayed", r)
		}
	}
	if _, found := metricValue(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointV1ModelVersions, "result": "match", SourceLabel: SourceServeParity}); !found {
		t.Error("control: shadow_compare{v1-model-versions,match,serve-parity} is not seeded")
	}
	// The churn check's and the shadow servable probe's families export no series.
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		switch mf.GetName() {
		case "feed_go_search_parity_index_reads_total", "feed_go_search_parity_churn_total", "feed_go_shadow_servable_total":
			t.Errorf("%s exports %d series, want none", mf.GetName(), len(mf.GetMetric()))
		}
	}
}

// Site search's shadow endpoint is not routed (the mux's 404); /api/v1/images's is (a POST of a body
// that is not JSON reaches its handler: not a 404).
func TestSiteSearchShadowEndpointIsNotMounted(t *testing.T) {
	internal := InternalMux(muxServer(), okHandler(), false)
	post := func(path string) int {
		w := httptest.NewRecorder()
		internal.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader("not json")))
		return w.Code
	}
	if code := post("/internal/shadow" + SearchPath); code != http.StatusNotFound {
		t.Fatalf("POST /internal/shadow%s: %d, want 404", SearchPath, code)
	}
	if code := post("/internal/shadow" + V1ImagesPath); code == http.StatusNotFound {
		t.Fatalf("control: POST /internal/shadow%s: 404, want it routed", V1ImagesPath)
	}
}
