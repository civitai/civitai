package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_ANSWER_MALFORMED and _ANSWER_CURSOR end to end: the app's status (measured on
// civitai.com 2026-12-01: `browsingLevel=1` 400 under the wrapper's public Cache-Control, `sort=Newest
// &cursor=abc|5` 400 under `no-store, max-age=0`, both with the wrapper's Vary and CORS headers), this
// service's own body, and Next's ETag over it (next/dist/server/lib/etag.js, node, 2026-12-01).
// Counted fixed_answer; off, each is handed back with the reason it had. Red before the change: every
// one was proxied.

const (
	malformedBrowsingLevelBody = `{"error":"Invalid query parameter: browsingLevel"}`
	malformedBrowsingLevelETag = `"mhr14mkagp1e"`
	malformedTagBody           = `{"error":"Invalid query parameter: tag"}`
	malformedTagETag           = `"pip6rdpj1d14"`
	cursorRefusedBody          = `{"message":"Invalid cursor: the cursor does not fit this sort"}`
	cursorRefusedETag          = `"izdb59z1q71r"`
)

func TestV1ModelsMalformedAnswers(t *testing.T) {
	_, _, cursorErr := v1models.RawQuery(&v1models.RawInput{Sort: v1models.SortNewest, Cursor: "abc|5"})
	malformed := v1models.Config{AnswerMalformed: true}
	cursor := v1models.Config{AnswerCursor: true}
	for _, c := range []struct {
		name, query string
		cfg         v1models.Config
		ret         error
		status      int
		headers     map[string]string
		body        string
		reason      string
	}{
		{"browsingLevel", "browsingLevel=1", malformed, nil, 400,
			restHeaders(map[string]string{"cache-control": v1ModelsPublicCC, "etag": malformedBrowsingLevelETag, "content-type": v1ModelsJSONContent}),
			malformedBrowsingLevelBody, "v1-models-browsingLevel"},
		// Before the handler sets nsfw's Cache-Control: the wrapper's.
		{"browsingLevel, nsfw", "nsfw=true&browsingLevel=31", malformed, nil, 400,
			restHeaders(map[string]string{"cache-control": v1ModelsPublicCC, "etag": malformedBrowsingLevelETag, "content-type": v1ModelsJSONContent}),
			malformedBrowsingLevelBody, "v1-models-browsingLevel"},
		{"repeated tag", "tag=assets&tag=tool&limit=20", malformed, nil, 400,
			restHeaders(map[string]string{"cache-control": v1ModelsPublicCC, "etag": malformedTagETag, "content-type": v1ModelsJSONContent}),
			malformedTagBody, "v1-models-input-duplicate"},
		{"cursor", "sort=Newest&cursor=abc%7C5", cursor, cursorErr, 400,
			restHeaders(map[string]string{"cache-control": handlerErrorCC, "etag": cursorRefusedETag, "content-type": v1ModelsJSONContent}),
			cursorRefusedBody, "v1-models-cursor"},
		// Each switch answers only its own kind.
		{"browsingLevel, only the cursor switch", "browsingLevel=1", cursor, nil, 0, nil, "", "v1-models-browsingLevel"},
		{"cursor, only the malformed switch", "sort=Newest&cursor=abc%7C5", malformed, cursorErr, 0, nil, "", "v1-models-cursor"},
		{"every switch off", "browsingLevel=1", v1models.Config{}, nil, 0, nil, "", "v1-models-browsingLevel"},
		// The handler's authedOnly 401 comes before its schema: not this answer.
		{"favorites first", "browsingLevel=1&favorites=true", malformed, nil, 0, nil, "", "v1-models-authed-only"},
	} {
		reg := prometheus.NewRegistry()
		s, up := inputAnswerServer(t, reg, c.cfg, c.ret)
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+c.query, nil, nil))
		if c.status == 0 {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Models, c.reason) != 1 || fixedCount(t, reg, EndpointV1Models) != 0 {
				t.Errorf("%s: code=%d proxied=%d, want 418, 1 and one %s fallback", c.name, w.Code, up.count(), c.reason)
			}
			continue
		}
		checkAnswer(t, c.name, w, c.status, c.headers, c.body)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Models) != 1 || routeFallbacks(t, reg, EndpointV1Models, c.reason) != 0 {
			t.Errorf("%s: proxied=%d fixed=%v fallback=%v, want 0, 1, 0", c.name, up.count(), fixedCount(t, reg, EndpointV1Models), routeFallbacks(t, reg, EndpointV1Models, c.reason))
		}
		// The answer carries Next's ETag: a conditional request it satisfies is Next's 304.
		w = httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+c.query, nil, map[string]string{"If-None-Match": c.headers["etag"]}))
		if w.Code != http.StatusNotModified || w.Body.Len() != 0 {
			t.Errorf("%s conditional: code=%d body=%q, want 304", c.name, w.Code, w.Body.String())
		}
	}
}
