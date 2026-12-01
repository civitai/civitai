package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
)

// The switch wires the empty-hydrate retry into the public gallery's compute (only there), and its
// outcomes are counted under as-posts.
func TestServeHTTPHydrateRetryWiring(t *testing.T) {
	for _, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		var hooked bool
		s := serveServer(reg, func(ctx context.Context, _ *http.Request) (*computed, error) {
			observe, ok := feed.HydrateRetryFrom(ctx)
			hooked = ok
			if ok {
				observe(feed.HydrateRescued)
			}
			return &computed{payload: []byte(servedPayload)}, nil
		}, &proxyRecorder{})
		s.AsPostsHydrateEmptyRetry = on
		w := httptest.NewRecorder()
		s.ServeHTTP(w, publicRequest())
		if w.Code != 200 || hooked != on {
			t.Fatalf("switch %v: code %d, hook on the compute's context %v; want 200, %v", on, w.Code, hooked, on)
		}
		v, _ := metricValue(t, reg, "feed_go_feed_hydrate_retry_total", map[string]string{"feed_endpoint": EndpointAsPosts, "outcome": feed.HydrateRescued})
		if want := map[bool]float64{false: 0, true: 1}[on]; v != want {
			t.Fatalf("switch %v: rescued count %v, want %v", on, v, want)
		}
	}
}
