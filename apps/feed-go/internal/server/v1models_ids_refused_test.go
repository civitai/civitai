package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The app's 500 to an `ids` value the database refuses (v1models.ErrIDsRefused), end to end, with
// FEED_GO_V1_MODELS_ANSWER_IDS on: the generic envelope handleEndpointError wrote for a driver error,
// under noStore with the wrapper's Vary and CORS headers and Next's ETag of that body (computed with
// the app's own next/dist/server/lib/etag.js, which gives the measured `"ajjl2k5x861r"` for the cursor
// answer as a control). Counted fixed_answer, never a fallback; off, handed back as
// `v1-models-ids-db-error` as before. Red before the change: proxied with every switch.

const (
	idsRefusedBody = `{"error":"An unexpected error occurred","message":"An unexpected error occurred","code":"INTERNAL_SERVER_ERROR"}`
	idsRefusedETag = `"owcq6lhv8c34"`
)

func TestV1ModelsIDsRefusedAnswer(t *testing.T) {
	const query = "limit=100&nsfw=true&ids=1353533&ids=3000000000"
	headers := restHeaders(map[string]string{"cache-control": handlerErrorCC, "etag": idsRefusedETag, "content-type": v1ModelsJSONContent})

	reg := prometheus.NewRegistry()
	s, up := inputAnswerServer(t, reg, v1models.Config{AnswerIDs: true}, v1models.ErrIDsRefused())
	w := httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+query, nil, nil))
	checkAnswer(t, "on", w, http.StatusInternalServerError, headers, idsRefusedBody)
	if up.count() != 0 || fixedCount(t, reg, EndpointV1Models) != 1 || routeFallbacks(t, reg, EndpointV1Models, "v1-models-ids-db-error") != 0 {
		t.Errorf("on: proxied=%d fixed=%v fallback=%v, want 0, 1, 0", up.count(), fixedCount(t, reg, EndpointV1Models),
			routeFallbacks(t, reg, EndpointV1Models, "v1-models-ids-db-error"))
	}
	// The answer carries Next's ETag: a conditional request it satisfies is Next's 304.
	w = httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+query, nil, map[string]string{"If-None-Match": idsRefusedETag}))
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
		t.Errorf("conditional: code=%d body=%q, want 304", w.Code, w.Body.String())
	}

	// The app's forwarder turns hand-back off for its request: still this answer, not the 503.
	w = httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+query, nil, map[string]string{NoHandbackHeader: "1"}))
	if w.Code != http.StatusInternalServerError || w.Body.String() != idsRefusedBody || up.count() != 0 {
		t.Errorf("no hand-back: code=%d body=%q proxied=%d, want the 500", w.Code, w.Body.String(), up.count())
	}

	// Off: the same error is the hand-back it always was, the 503 with hand-back off.
	reg = prometheus.NewRegistry()
	s, up = inputAnswerServer(t, reg, v1models.Config{}, v1models.ErrIDsRefused())
	w = httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+query, nil, nil))
	if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Models, "v1-models-ids-db-error") != 1 || fixedCount(t, reg, EndpointV1Models) != 0 {
		t.Errorf("off: code=%d proxied=%d, want 418, 1 and one v1-models-ids-db-error fallback", w.Code, up.count())
	}
	w = httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+query, nil, map[string]string{NoHandbackHeader: "1"}))
	if w.Code != http.StatusServiceUnavailable || up.count() != 1 {
		t.Errorf("off, no hand-back: code=%d proxied=%d, want 503 and nothing more proxied", w.Code, up.count())
	}
}
