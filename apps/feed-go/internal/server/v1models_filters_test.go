package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_SERVE_AVAILABILITY end to end: getModelsRaw's 401 to a Private listing that is not
// the viewer's own, as civitai.com answered `username=civitai&availability=Private` signed out
// (2026-12-01): `{"message":"You are not authorized to perform this action"}`, `no-store, max-age=0`,
// ETag "18978c37y7g1n", the wrapper's Vary and CORS headers. Counted fixed_answer; off, handed back
// `v1-models-availability`. Red before the change: proxied.
func TestV1ModelsAvailabilityPrivateAnswer(t *testing.T) {
	const (
		body = `{"message":"You are not authorized to perform this action"}`
		etag = `"18978c37y7g1n"`
	)
	for _, c := range []struct {
		name   string
		cfg    v1models.Config
		status int
	}{
		{"on", v1models.Config{ServeAvailability: true}, 401},
		{"off", v1models.Config{ServeFilters: true, ServeUser: true}, 0},
	} {
		reg := prometheus.NewRegistry()
		ret := v1models.ErrAvailabilityPrivate()
		s, up := inputAnswerServer(t, reg, c.cfg, ret)
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?username=civitai&availability=Private", nil, nil))
		if c.status == 0 {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Models, "v1-models-availability") != 1 {
				t.Errorf("%s: code=%d proxied=%d, want 418 and one v1-models-availability fallback", c.name, w.Code, up.count())
			}
			continue
		}
		checkAnswer(t, c.name, w, c.status,
			restHeaders(map[string]string{"cache-control": handlerErrorCC, "etag": etag, "content-type": v1ModelsJSONContent}), body)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Models) != 1 {
			t.Errorf("%s: proxied=%d fixed=%v, want 0 and 1", c.name, up.count(), fixedCount(t, reg, EndpointV1Models))
		}
	}
}
