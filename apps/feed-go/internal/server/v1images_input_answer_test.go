package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The images route's schema 400 for a repeated `limit` (testdata/golden/v1-images-input/schema.json,
// the app's own body) and the cursor 400; ETags are Next's generateETag over each body
// (next/dist/server/lib/etag.js, node, 2026-11-29).
const (
	repeatedLimitBody = `{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Invalid input: expected number, received array\"\n  }\n]"}}`
	repeatedLimitETag = `"7ylkwm3th76f"`
	cursorBody        = `{"message":"Invalid cursor: not a feed offset \"abc\""}`
	cursorETag        = `"11ucth4wn5y1j"`
)

// FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY end to end: the public route parses the query (the real
// computeV1For, no stub) and writes the app's 400 with the wrapper's headers (the handler returns it
// before its own Cache-Control), counted fixed_answer, nothing proxied. Off (or with the deps
// missing), the v1-input-duplicate fallback, proxied. Red before the change: proxied with the switch
// on too.
func TestV1ImagesAnswerRepeatedKeyEndToEnd(t *testing.T) {
	json := "application/json; charset=utf-8"
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = nil
		s.V1 = &feed.V1Deps{Ports: feed.V1Ports{AnswerRepeatedKey: on}}
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?limit=10&limit=20", nil, nil))
		if !on {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, "v1-input-duplicate") != 1 {
				t.Errorf("off: code=%d proxied=%d, want 418, 1", w.Code, up.count())
			}
			continue
		}
		checkAnswer(t, "repeated limit", w, 400,
			restHeaders(map[string]string{"cache-control": publicCC, "etag": repeatedLimitETag, "content-type": json}), repeatedLimitBody)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Images) != 1 {
			t.Errorf("proxied=%d fixed=%v, want 0, 1", up.count(), fixedCount(t, reg, EndpointV1Images))
		}
	}
}

// FEED_GO_V1_IMAGES_ANSWER_CURSOR: the cursor 400 the port's v1-cursor fallback carries, under
// noStore's Cache-Control. Off, the fallback. Red before the change: proxied.
func TestV1ImagesAnswerCursor(t *testing.T) {
	json := "application/json; charset=utf-8"
	err := nodeanswer.Wrap(fallback.New("v1-cursor"), nodeanswer.Answer{
		Kind: nodeanswer.V1ImagesCursor, Status: 400, Body: []byte(cursorBody), CacheControl: "no-store, max-age=0",
	})
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = func(context.Context, *http.Request) (*computed, error) { return nil, err }
		s.V1ImagesAnswerCursor = on
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?cursor=abc", nil, nil))
		if !on {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, "v1-cursor") != 1 {
				t.Errorf("off: code=%d proxied=%d, want 418, 1", w.Code, up.count())
			}
			continue
		}
		checkAnswer(t, "cursor", w, 400,
			restHeaders(map[string]string{"cache-control": "no-store, max-age=0", "etag": cursorETag, "content-type": json}), cursorBody)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Images) != 1 {
			t.Errorf("proxied=%d fixed=%v, want 0, 1", up.count(), fixedCount(t, reg, EndpointV1Images))
		}
	}
}
