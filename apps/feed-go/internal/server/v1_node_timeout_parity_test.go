package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/synctest"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

// FEED_GO_V1_NODE_TIMEOUT_PARITY on the REST routes, on a fake clock. The app's `/api/v1/models` and
// `/api/v1/images` handlers have no request deadline: they run their statements to the end (sampled
// `deadline` hand-backs of both routes: the app answered every one with a 200, after a further 0.4 s
// to 20 s). So with the switch on, a compute that takes 8 s (past the 6 s request budget) is served,
// where without it it is the `deadline` fallback and the app runs the whole request again; one that
// takes 95 s is the `deadline` fallback either way. The deadline the compute sees is 6 s away without
// the switch and 90 s away with it, and a request budget above 90 s is kept. FEED_GO_NODE_TIMEOUT_PARITY
// (the tRPC routes' switch) leaves these routes on the request budget, and `/api/v1/models/{id}` is
// not a route the switch covers.
func TestV1NodeTimeoutParityBudget(t *testing.T) {
	type route struct {
		name     string
		endpoint string
		target   string
		covered  bool
		build    func(t *testing.T, reg *prometheus.Registry) (*Server, *v1Upstream)
		set      func(s *Server, fn func(context.Context, *http.Request) (*computed, error))
		serve    func(s *Server, w http.ResponseWriter, r *http.Request)
	}
	modelsBuild := func(t *testing.T, reg *prometheus.Registry) (*Server, *v1Upstream) {
		s, up, _ := serveV1Server(t, reg, true)
		return s, up
	}
	modelsSet := func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) {
		s.computeV1ModelsFn = fn
	}
	routes := []route{
		{"v1-models", EndpointV1Models, "/api/v1/models?limit=2", true, modelsBuild, modelsSet,
			func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeV1ModelsHTTP(w, r) }},
		{"v1-images", EndpointV1Images, "/api/v1/images?limit=2", true,
			func(t *testing.T, reg *prometheus.Registry) (*Server, *v1Upstream) {
				s, up, _ := serveV1ImagesServer(t, reg, true)
				return s, up
			},
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) { s.computeV1Fn = fn },
			func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeV1ImagesHTTP(w, r) }},
		{"v1-models-id", EndpointV1ModelsID, "/api/v1/models/42", false, modelsBuild, modelsSet,
			func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeV1ModelsIDHTTP(w, r) }},
	}
	for _, rt := range routes {
		for _, c := range []struct {
			name       string
			v1, trpc   bool
			budget     time.Duration
			work       time.Duration
			wantLeft   time.Duration
			wantServed bool
		}{
			{"off, 8s", false, false, 0, 8 * time.Second, 6 * time.Second, false},
			{"off, 5s", false, false, 0, 5 * time.Second, 6 * time.Second, true},
			{"on, 8s", true, false, 0, 8 * time.Second, 90 * time.Second, true},
			{"on, 95s", true, false, 0, 95 * time.Second, 90 * time.Second, false},
			{"on, a 120s request budget, 95s", true, false, 120 * time.Second, 95 * time.Second, 120 * time.Second, true},
			{"the tRPC switch alone, 8s", false, true, 0, 8 * time.Second, 6 * time.Second, false},
		} {
			if !rt.covered && c.v1 {
				// Not covered: the request budget, as with the switch off.
				c.wantLeft = 6 * time.Second
				if c.budget > 0 {
					c.wantLeft = c.budget
				}
				c.wantServed = c.work < c.wantLeft
			}
			t.Run(rt.name+"/"+c.name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					reg := prometheus.NewRegistry()
					s, up := rt.build(t, reg)
					s.V1NodeTimeoutParity = c.v1
					s.NodeTimeoutParity = c.trpc
					s.RequestBudget = c.budget
					var left time.Duration
					rt.set(s, func(ctx context.Context, _ *http.Request) (*computed, error) {
						dl, ok := ctx.Deadline()
						if !ok {
							t.Error("the compute ran without a deadline")
						}
						left = time.Until(dl)
						body := v1ListBody
						if rt.endpoint == EndpointV1ModelsID {
							body = v1DetailBody
						}
						select {
						case <-time.After(c.work):
							return &computed{payload: []byte(body)}, nil
						case <-ctx.Done():
							return nil, ctx.Err()
						}
					})
					w := httptest.NewRecorder()
					start := time.Now()
					rt.serve(s, w, v1Request(rt.target, nil))
					elapsed := time.Since(start)
					if left != c.wantLeft {
						t.Errorf("the compute's deadline was %v away, want %v", left, c.wantLeft)
					}
					wantCode, wantProxied, wantDeadline, wantElapsed := http.StatusOK, 0, 0.0, c.work
					if !c.wantServed {
						wantCode, wantProxied, wantDeadline, wantElapsed = http.StatusTeapot, 1, 1, c.wantLeft
					}
					if w.Code != wantCode {
						t.Errorf("status %d, want %d", w.Code, wantCode)
					}
					if elapsed != wantElapsed {
						t.Errorf("answered after %v, want %v", elapsed, wantElapsed)
					}
					if up.count() != wantProxied {
						t.Errorf("proxied %d, want %d", up.count(), wantProxied)
					}
					if v := v1Count(t, reg, rt.endpoint, "feed_go_fallback_total", map[string]string{"reason": "deadline"}); v != wantDeadline {
						t.Errorf("fallback{%s,deadline} = %v, want %v", rt.endpoint, v, wantDeadline)
					}
				})
			})
		}
	}
}

// FEED_GO_V1_NODE_TIMEOUT_PARITY alone leaves the tRPC model.getAll route on the request budget: an
// 8 s compute there is still the `deadline` fallback at 6 s.
func TestV1NodeTimeoutParityLeavesTRPCRoutes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reg := prometheus.NewRegistry()
		s, proxied, _ := serveModelsServer(reg, true, nil)
		s.V1NodeTimeoutParity = true
		var left time.Duration
		s.computeModelsFn = func(ctx context.Context, _ *http.Request) (*computed, error) {
			dl, _ := ctx.Deadline()
			left = time.Until(dl)
			select {
			case <-time.After(8 * time.Second):
				return &computed{payload: []byte(modelsEnvelope)}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, modelsServeRequest("https://site.example"))
		if left != 6*time.Second || w.Code != http.StatusTeapot || *proxied != 1 {
			t.Errorf("model.getAll under the v1 switch alone: deadline %v away, status %d, proxied %d; want 6s, 418, 1", left, w.Code, *proxied)
		}
	})
}

// The REST routes share the pod's long slots (FEED_GO_NODE_PARITY_LONG_IN_FLIGHT) with the tRPC
// routes: with the one slot taken, an 8 s `/api/v1/models` compute is the `deadline` fallback at 6 s,
// as without the switch, and is counted on feed_go_parity_long_refused_total{feed_endpoint=v1-models};
// with it free the same compute is served at 8 s and gives the slot back. That series, and the
// images route's, are exported from the start at 0.
func TestV1NodeTimeoutParityLongSlots(t *testing.T) {
	for _, e := range []string{EndpointV1Models, EndpointV1Images} {
		reg := prometheus.NewRegistry()
		NewMetrics(reg)
		if v, found := metricValue(t, reg, "feed_go_parity_long_refused_total", map[string]string{"feed_endpoint": e}); !found || v != 0 {
			t.Errorf("feed_go_parity_long_refused_total{%s} = %v (found %v), want an exported 0", e, v, found)
		}
	}
	synctest.Test(t, func(t *testing.T) {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1Server(t, reg, true)
		s.V1NodeTimeoutParity = true
		s.ParityLongInFlight = 1
		s.computeV1ModelsFn = func(ctx context.Context, _ *http.Request) (*computed, error) {
			select {
			case <-time.After(8 * time.Second):
				return &computed{payload: []byte(v1ListBody)}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		s.parityLongInFlight.Store(1) // the one long slot, held by another route
		w := httptest.NewRecorder()
		start := time.Now()
		s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", nil))
		if w.Code != http.StatusTeapot || time.Since(start) != 6*time.Second || up.count() != 1 {
			t.Errorf("no long slot free: status %d after %v, proxied %d; want 418 after 6s, 1", w.Code, time.Since(start), up.count())
		}
		if v := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": "deadline"}); v != 1 {
			t.Errorf("fallback{v1-models,deadline} = %v, want 1", v)
		}
		if v, _ := metricValue(t, reg, "feed_go_parity_long_refused_total", map[string]string{"feed_endpoint": EndpointV1Models}); v != 1 {
			t.Errorf("feed_go_parity_long_refused_total{v1-models} = %v, want 1", v)
		}
		s.parityLongInFlight.Store(0)
		w = httptest.NewRecorder()
		start = time.Now()
		s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", nil))
		if w.Code != http.StatusOK || time.Since(start) != 8*time.Second {
			t.Errorf("a long slot free: status %d after %v, want 200 after 8s", w.Code, time.Since(start))
		}
		if s.parityLongInFlight.Load() != 0 {
			t.Errorf("long slots held after the compute ended: %d, want 0", s.parityLongInFlight.Load())
		}
	})
}
