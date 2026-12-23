package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// searchOverloadedETag is Next's ETag for nodeanswer.SearchOverloadedBody (next/dist/server/lib/etag.js
// generateETag over the JSON.stringify of the handler's object, node, 2026-12-23; the same call gives
// queryPageETag for QueryPageBody, the control).
const searchOverloadedETag = `"rszh6k87301u"`

// FEED_GO_V1_MODELS_ANSWER_SEARCH_BUSY written end to end: a text query whose search the guard refused
// is the deleted handler's transient-search 503 (src/pages/api/v1/models/index.ts before
// civitai#11218: `Cache-Control: no-store` over every earlier one, nsfw's included, `Retry-After: 2`,
// the wrapper's Vary and CORS headers, Next's ETag), counted fixed_answer. Off, the
// `v1-models-query` hand-back. Red at the base: handed back in every row.
func TestV1ModelsSearchBusyAnswer(t *testing.T) {
	want := restHeaders(map[string]string{"cache-control": "no-store", "retry-after": "2", "etag": searchOverloadedETag,
		"content-type": v1ModelsJSONContent})
	for _, c := range []struct {
		name, query string
		on          bool
	}{
		{"on", "query=cat", true},
		{"on, nsfw: still no-store", "query=cat&nsfw=true", true},
		{"off", "query=cat", false},
	} {
		reg := prometheus.NewRegistry()
		s, up := inputAnswerServer(t, reg, v1models.Config{AnswerSearchBusy: c.on}, v1models.ErrSearchBusy(c.on))
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+c.query, nil, nil))
		if !c.on {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Models, "v1-models-query") != 1 {
				t.Errorf("%s: code=%d proxied=%d, want handed back as v1-models-query", c.name, w.Code, up.count())
			}
			continue
		}
		checkAnswer(t, c.name, w, http.StatusServiceUnavailable, want, nodeanswer.SearchOverloadedBody)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Models) != 1 {
			t.Errorf("%s: proxied=%d fixed=%v, want 0, 1", c.name, up.count(), fixedCount(t, reg, EndpointV1Models))
		}
	}
}
