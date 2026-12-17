package server

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
	"github.com/prometheus/client_golang/prometheus"
)

// The list shapes ported behind FEED_GO_V1_MODELS_SERVE_PRICE and FEED_GO_V1_MODELS_SERVE_DOWNLOADABLE:
// with its switch on, a request naming `priceMin`, `priceMax` or `downloadable` is answered here; off,
// it is handed back as before. Neither is replayed: the list's Node implementation is deleted
// (DESIGN.md §20.6), so it is not in ParityEndpoints; image.getInfinite on the same server and
// sampler is replayed once (replaysInfiniteOnce: the control that the sampler is on). The compute is the stub (its body is
// v1ListBody); the shape is decided by the route's own parse of the query, which runs after the
// compute (v1ModelsCompute).

// withV1Switch turns on the v1models Config switch named name, when Config has it (read by name, so
// this file compiles where it does not exist yet: the request is then handed back).
func withV1Switch(c *v1models.Config, name string) {
	if f := reflect.ValueOf(c).Elem().FieldByName(name); f.IsValid() && f.Kind() == reflect.Bool {
		f.SetBool(true)
	}
}

func TestServeV1ModelsPortedShapesWithoutReplay(t *testing.T) {
	for _, c := range []struct {
		target, sw, reason string
	}{
		{"/api/v1/models?limit=2&priceMin=100&priceMax=500", "ServePrice", "v1-models-priceMin"},
		{"/api/v1/models?limit=2&priceMax=", "ServePrice", "v1-models-priceMax"},
		{"/api/v1/models?limit=2&downloadable=true", "ServeDownloadable", "v1-models-downloadable"},
	} {
		t.Run(c.target+" on", func(t *testing.T) {
			reg := prometheus.NewRegistry()
			node := restAnswer(http.StatusOK, v1ListBody, v1PublicCC, v1ListETag)
			s, trpcNode := v1ParitySrv(t, reg, node)
			cfg := v1models.Config{BaseURL: "https://s.example"}
			withV1Switch(&cfg, c.sw)
			s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: cfg}}
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, v1Request(c.target, nil))
			s.shadows.Wait()
			if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("code=%d served-by=%q fallback=%v, want Go's 200", w.Code, w.Header().Get(ServedByHeader),
					v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": c.reason}))
			}
			if n := node.callCount() + trpcNode.callCount(); n != 0 {
				t.Fatalf("replays %d (v1, %v), want none: the list is not replayed", n, node.urls)
			}
			if v := v1ParityTotal(t, reg, EndpointV1Models); v != 0 {
				t.Fatalf("serve_parity{v1-models} = %v, want 0", v)
			}
			replaysInfiniteOnce(t, s, reg, trpcNode)
		})
		t.Run(c.target+" off", func(t *testing.T) {
			reg := prometheus.NewRegistry()
			node := restAnswer(http.StatusOK, v1ListBody, v1PublicCC, v1ListETag)
			s, _ := v1ParitySrv(t, reg, node)
			s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: v1models.Config{BaseURL: "https://s.example"}}}
			up := s.V1Fallback.(*v1Upstream)
			s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request(c.target, nil))
			s.shadows.Wait()
			if up.count() != 1 || node.callCount() != 0 {
				t.Fatalf("proxied %d, replayed %d: want handed back, never replayed", up.count(), node.callCount())
			}
			if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": c.reason}); n != 1 {
				t.Fatalf("fallback{%s} = %v, want 1", c.reason, n)
			}
		})
	}
}
