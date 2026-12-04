package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// The public image.getImagesAsPostsInfinite route marks its computation for the full metrics wait
// (hydrate.WithMetricsFullWait) only with AsPostsMetricsFullWait on; off, the computation runs on an
// unmarked context, as before.
//
// Fails on the pre-change code (the field does not exist; the route never marks); on the mark set
// whatever the switch says.
func TestAsPostsMetricsFullWaitMarksTheServedCompute(t *testing.T) {
	for _, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s := serveServer(reg, nil, nil)
		s.AsPostsMetricsFullWait = on
		var marked, ran bool
		s.computeFn = func(ctx context.Context, r *http.Request) (*computed, error) {
			ran, marked = true, hydrate.MetricsFullWaitOn(ctx)
			return served(nil)(ctx, r)
		}
		s.ServeHTTP(httptest.NewRecorder(), publicRequest())
		if !ran || marked != on {
			t.Fatalf("switch %v: computed %v, marked %v, want marked %v", on, ran, marked, on)
		}
	}
}

// feed_go_metrics_full_wait_total exists at 0 on as-posts for each outcome, in hydrate.FullWaitOutcomes'
// order (filled, unknown, busy, failed), on no other route, and ObserveMetricsFullWait counts one on
// as-posts.
//
// Fails on the pre-change code (no such series); on an outcome left unseeded or renamed; on the
// family without its feed_endpoint label, or seeded or counted on another route.
func TestMetricsFullWaitIsSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	m := NewMetrics(reg)
	want := []string{"filled", "unknown", "busy", "failed"}
	if len(hydrate.FullWaitOutcomes) != len(want) {
		t.Fatalf("hydrate.FullWaitOutcomes = %v, want %v", hydrate.FullWaitOutcomes, want)
	}
	for i, o := range want {
		if hydrate.FullWaitOutcomes[i] != o {
			t.Fatalf("hydrate.FullWaitOutcomes = %v, want %v", hydrate.FullWaitOutcomes, want)
		}
		if v, found := metricValue(t, reg, "feed_go_metrics_full_wait_total", map[string]string{"feed_endpoint": "as-posts", "outcome": o}); !found || v != 0 {
			t.Errorf("feed_go_metrics_full_wait_total{feed_endpoint=as-posts,outcome=%q} = %v found=%v, want a 0 series", o, v, found)
		}
	}
	m.ObserveMetricsFullWait("unknown")
	if v, _ := metricValue(t, reg, "feed_go_metrics_full_wait_total", map[string]string{"feed_endpoint": "as-posts", "outcome": "unknown"}); v != 1 {
		t.Errorf("after one unknown: %v, want 1", v)
	}
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	series := 0
	for _, mf := range mfs {
		if mf.GetName() != "feed_go_metrics_full_wait_total" {
			continue
		}
		for _, metric := range mf.GetMetric() {
			series++
			for _, l := range metric.GetLabel() {
				if l.GetName() == "feed_endpoint" && l.GetValue() != "as-posts" {
					t.Errorf("a series on feed_endpoint=%q, want as-posts only", l.GetValue())
				}
			}
		}
	}
	if series != 4 {
		t.Errorf("%d feed_go_metrics_full_wait_total series, want 4 (one per outcome, on as-posts)", series)
	}
}
