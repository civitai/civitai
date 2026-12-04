package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// FEED_GO_V1_MODELS_ID_SERVE_OTHER_METHODS: `/api/v1/models/{id}` (PublicEndpoint, no method gate)
// answers a PUT, PATCH or DELETE as a GET (civitai.com 2026-12-01: each `/api/v1/models/12` the GET's
// 200, `private, no-store`). On, a bodyless one is computed as a GET; one with a body, and any other
// method, stay `method`. Off, every one is `method`. Red before the change: all were handed back.
func TestV1ModelsIDServeOtherMethods(t *testing.T) {
	detailHeaders := restHeaders(map[string]string{
		"cache-control": "private, no-store", "etag": v1DetailETag, "content-type": "application/json; charset=utf-8",
	})
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1Server(t, reg, true)
		s.V1ModelsIDServeMethods, s.V1ModelsIDServeOtherMethods = true, on
		var methods []string
		s.computeV1ModelsFn = func(_ context.Context, r *http.Request) (*computed, error) {
			methods = append(methods, r.Method)
			return &computed{payload: []byte(v1DetailBody)}, nil
		}
		for _, m := range []string{http.MethodPut, http.MethodPatch, http.MethodDelete} {
			w := httptest.NewRecorder()
			s.ServeV1ModelsIDHTTP(w, methodRequest(m, "/api/v1/models/42", nil, nil))
			if on {
				checkAnswer(t, m, w, 200, detailHeaders, v1DetailBody)
			}
		}
		s.ServeV1ModelsIDHTTP(httptest.NewRecorder(), methodRequest(http.MethodPut, "/api/v1/models/42", strings.NewReader(`{"a":1}`), map[string]string{"Content-Type": "application/json"}))
		s.ServeV1ModelsIDHTTP(httptest.NewRecorder(), methodRequest("LOCK", "/api/v1/models/42", nil, nil))
		if !on {
			if len(methods) != 0 || up.count() != 5 || routeFallbacks(t, reg, EndpointV1ModelsID, "method") != 5 {
				t.Errorf("off: computes %v proxied=%d, want none, 5 under method", methods, up.count())
			}
			continue
		}
		if len(methods) != 3 || methods[0] != http.MethodGet || up.count() != 2 || routeFallbacks(t, reg, EndpointV1ModelsID, "method") != 2 {
			t.Errorf("on: computes %v proxied=%d, want three GETs and 2 handed back under method", methods, up.count())
		}
	}
}
