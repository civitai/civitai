package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
)

// The app's 400 to `limit=abc` (numericString's custom issue, the app's own stack, zod 4.6.7) and to a
// cursor in keysetCursorSchema's Date spelling; ETags are Next's generateETag over each body
// (next/dist/server/lib/etag.js, node, 2026-12-01).
const (
	limitNaNBody   = `{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'abc' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"limit\"\n    ]\n  }\n]"}}`
	limitNaNETag   = `"shlpjuvuov55"`
	dateCursorBody = `{"message":"Invalid cursor: not a feed offset \"2024-01-15T10:20:30.123Z\""}`
	dateCursorETag = `"uod5tdhe7424"`
)

func inputPortCount(t *testing.T, reg *prometheus.Registry, port, outcome string) float64 {
	t.Helper()
	v, found := metricValue(t, reg, "feed_go_v1_images_input_port_total", map[string]string{"feed_endpoint": EndpointV1Images, "port": port, "outcome": outcome})
	if !found {
		t.Fatalf("feed_go_v1_images_input_port_total{%s,%s} not exported", port, outcome)
	}
	return v
}

// FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER end to end (the real computeV1For): the app's 400 with the
// wrapper's headers (the handler returns it before its own Cache-Control), counted fixed_answer and
// input-number answered, nothing proxied. A shape the port leaves is handed back, counted handed-back.
// Off, v1-input-number, proxied, nothing counted on the port. Red before the change: proxied.
func TestV1ImagesAnswerInputNumberEndToEnd(t *testing.T) {
	json := "application/json; charset=utf-8"
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = nil
		s.V1 = &feed.V1Deps{Ports: feed.V1Ports{AnswerInputNumber: on}}
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?limit=abc", nil, nil))
		if !on {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, "v1-input-number") != 1 ||
				inputPortCount(t, reg, feed.V1PortInputNumber, V1ImagesPortHandedBack) != 0 {
				t.Errorf("off: code=%d proxied=%d, want 418, 1, nothing counted", w.Code, up.count())
			}
			continue
		}
		checkAnswer(t, "limit=abc", w, 400,
			restHeaders(map[string]string{"cache-control": publicCC, "etag": limitNaNETag, "content-type": json}), limitNaNBody)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Images) != 1 || inputPortCount(t, reg, feed.V1PortInputNumber, V1ImagesPortAnswered) != 1 {
			t.Errorf("proxied=%d fixed=%v, want 0, 1 and one input-number answered", up.count(), fixedCount(t, reg, EndpointV1Images))
		}
		// An exponent: Number reads it, this service does not.
		s.ServeV1ImagesHTTP(httptest.NewRecorder(), methodRequest(http.MethodGet, "/api/v1/images?limit=1e3", nil, nil))
		if up.count() != 1 || inputPortCount(t, reg, feed.V1PortInputNumber, V1ImagesPortHandedBack) != 1 {
			t.Errorf("limit=1e3: proxied=%d, want 1, counted handed-back", up.count())
		}
	}
}

// FEED_GO_V1_IMAGES_ANSWER_DATE_CURSOR: the date cursor's 400 under noStore's Cache-Control, counted
// date-cursor answered. Off (FEED_GO_V1_IMAGES_ANSWER_CURSOR on), the v1-cursor fallback.
func TestV1ImagesAnswerDateCursor(t *testing.T) {
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.V1 = &feed.V1Deps{Ports: feed.V1Ports{AnswerDateCursor: on}}
		s.computeV1Fn = func(context.Context, *http.Request) (*computed, error) {
			return nil, feed.AssertFeedOffsetCursorWith("2024-01-15T10:20:30.123Z", on)
		}
		s.V1ImagesAnswerCursor = true
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?cursor=2024-01-15T10%3A20%3A30.123Z", nil, nil))
		if !on {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, "v1-cursor") != 1 {
				t.Errorf("off: code=%d proxied=%d, want 418, 1", w.Code, up.count())
			}
			continue
		}
		checkAnswer(t, "date cursor", w, 400,
			restHeaders(map[string]string{"cache-control": "no-store, max-age=0", "etag": dateCursorETag, "content-type": "application/json; charset=utf-8"}), dateCursorBody)
		if up.count() != 0 || inputPortCount(t, reg, feed.V1PortDateCursor, V1ImagesPortAnswered) != 1 {
			t.Errorf("proxied=%d, want 0 and one date-cursor answered", up.count())
		}
	}
}

// FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS: PublicEndpoint has no method gate, so a bodyless PUT, PATCH or
// DELETE is computed as a GET, with the GET's headers; a body is `method-body` and any other method
// `method-other`, each counted. Off (FEED_GO_V1_IMAGES_SERVE_METHODS on), each is `method`, proxied.
// Red before the change: all `method`.
func TestV1ImagesServeOtherMethods(t *testing.T) {
	listHeaders := restHeaders(map[string]string{
		"cache-control": publicCC, "etag": v1ListETag, "content-type": "application/json; charset=utf-8",
	})
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.V1ImagesServeMethods, s.V1ImagesServeOtherMethods = true, on
		var methods []string
		s.computeV1Fn = func(_ context.Context, r *http.Request) (*computed, error) {
			methods = append(methods, r.Method)
			return &computed{payload: []byte(v1ListBody)}, nil
		}
		for _, m := range []string{http.MethodPut, http.MethodPatch, http.MethodDelete} {
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, methodRequest(m, "/api/v1/images?limit=2", nil, nil))
			if on {
				checkAnswer(t, m, w, 200, listHeaders, v1ListBody)
			}
		}
		withBody := methodRequest(http.MethodPut, "/api/v1/images?limit=2", strings.NewReader(`{"a":1}`), map[string]string{"Content-Type": "application/json"})
		s.ServeV1ImagesHTTP(httptest.NewRecorder(), withBody)
		s.ServeV1ImagesHTTP(httptest.NewRecorder(), methodRequest("LOCK", "/api/v1/images?limit=2", nil, nil))
		if !on {
			if len(methods) != 0 || up.count() != 5 || routeFallbacks(t, reg, EndpointV1Images, "method") != 5 {
				t.Errorf("off: computes %v proxied=%d, want none, 5 under method", methods, up.count())
			}
			continue
		}
		if len(methods) != 3 || methods[0] != http.MethodGet || methods[1] != http.MethodGet || methods[2] != http.MethodGet {
			t.Errorf("the compute saw %v, want three GETs", methods)
		}
		if up.count() != 2 || routeFallbacks(t, reg, EndpointV1Images, "method-body") != 1 || routeFallbacks(t, reg, EndpointV1Images, "method-other") != 1 {
			t.Errorf("proxied=%d, want 2: one method-body, one method-other", up.count())
		}
		if inputPortCount(t, reg, V1ImagesPortOtherMethods, V1ImagesPortAnswered) != 3 || inputPortCount(t, reg, V1ImagesPortOtherMethods, V1ImagesPortHandedBack) != 2 {
			t.Errorf("other-methods counts, want 3 answered, 2 handed back")
		}
	}
}

// FEED_GO_V1_IMAGES_SERVE_CRAWLERS: the verified-crawler header decided here as resolveVerifiedBotHeader
// decides it on an /api/v1 path, instead of the crawler-user-agent hand-back: a crawler in its
// published range is a verified crawler (PublicEndpoint's private Cache-Control), one outside it none
// (the public one); a request only the app reads exactly is crawler-unreadable. Each crawler user
// agent counted. Off, crawler-user-agent. Red before the change: every crawler user agent proxied.
func TestV1ImagesServeCrawlers(t *testing.T) {
	json := "application/json; charset=utf-8"
	for _, c := range []struct {
		name    string
		on      bool
		addr    string
		reason  string // "" = computed
		cc      string
		crawler bool
		counted string // the crawlers outcome counted ("" = none)
	}{
		{"off: handed back", false, googlebotAddr, "crawler-user-agent", "", false, ""},
		{"on: in its range, a verified crawler", true, googlebotAddr, "", privateCC, true, V1ImagesPortAnswered},
		{"on: outside it, none", true, outsideAddr, "", publicCC, false, V1ImagesPortAnswered},
		{"on: an address only the app reads", true, "0x22.22.85.1", "crawler-unreadable", "", false, V1ImagesPortHandedBack},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.V1ImagesServeCrawlers = c.on
			sawCrawler := false
			s.computeV1Fn = func(_ context.Context, r *http.Request) (*computed, error) {
				sawCrawler = verifiedCrawler(r)
				return &computed{payload: []byte(v1ListBody)}, nil
			}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?limit=2", nil, map[string]string{"User-Agent": crawlerUA, "Cf-Connecting-Ip": c.addr}))
			if c.reason != "" {
				if up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, c.reason) != 1 {
					t.Fatalf("proxied=%d, want 1 under %s", up.count(), c.reason)
				}
			} else {
				checkAnswer(t, c.name, w, 200, restHeaders(map[string]string{"cache-control": c.cc, "etag": v1ListETag, "content-type": json}), v1ListBody)
				if sawCrawler != c.crawler {
					t.Fatalf("verifiedCrawler %v, want %v", sawCrawler, c.crawler)
				}
			}
			for _, o := range []string{V1ImagesPortAnswered, V1ImagesPortHandedBack} {
				want := 0.0
				if o == c.counted {
					want = 1
				}
				if n := inputPortCount(t, reg, V1ImagesPortCrawlers, o); n != want {
					t.Fatalf("crawlers %s %v, want %v", o, n, want)
				}
			}
		})
	}
}

// The port labels are literals, seeded in this order.
func TestV1ImagesPortLabels(t *testing.T) {
	want := "input-number,input-username,input-period,input-type,input-ids,tags,date-cursor,input-fraction,input-spelling,input-routing,other-methods,crawlers"
	if got := strings.Join(V1ImagesPorts(), ","); got != want {
		t.Fatalf("ports %s, want %s", got, want)
	}
}

// The app's 400s to `browsingLevel=1.5` (its `.int()` issue) and `limit=Infinity` (z.number()'s
// non-finite issue), the app's own stack, zod 4.6.7; ETags are Next's generateETag over each body
// (next/dist/server/lib/etag.js, node, 2026-12-01; the same call gives limitNaNETag for limitNaNBody).
const (
	browsingLevelFractionBody = `{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"int\",\n    \"format\": \"safeint\",\n    \"code\": \"invalid_type\",\n    \"path\": [\n      \"browsingLevel\"\n    ],\n    \"message\": \"Invalid input: expected int, received number\"\n  }\n]"}}`
	browsingLevelFractionETag = `"5t72xvt6ak7c"`
	limitInfinityBody         = `{"error":{"name":"ZodError","message":"[\n  {\n    \"expected\": \"number\",\n    \"code\": \"invalid_type\",\n    \"received\": \"Infinity\",\n    \"path\": [\n      \"limit\"\n    ],\n    \"message\": \"Invalid input: expected number, received Infinity\"\n  }\n]"}}`
	limitInfinityETag         = `"t2cgxwfzni7f"`
)

// FEED_GO_V1_IMAGES_ANSWER_INPUT_FRACTION and _ANSWER_INPUT_SPELLING end to end (the real
// computeV1For, FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER on): the app's 400 with the wrapper's headers,
// counted fixed_answer and on the widening's own port, nothing proxied; a value the schema takes is
// handed back under the spelling's reason, counted handed-back on that port. Off, each is the
// v1-input-number fallback, proxied, nothing counted on the new ports. Red before the change: proxied.
func TestV1ImagesAnswerInputSpellingEndToEnd(t *testing.T) {
	json := "application/json; charset=utf-8"
	for _, c := range []struct {
		name, query, port, body, etag, accepted, acceptedReason string
		ports                                                   feed.V1Ports
	}{
		{"fraction", "browsingLevel=1.5", feed.V1PortInputFraction, browsingLevelFractionBody, browsingLevelFractionETag,
			"page=1.5", "v1-input-fraction-other", feed.V1Ports{AnswerInputNumber: true, AnswerInputFraction: true}},
		{"spelling", "limit=Infinity", feed.V1PortInputSpelling, limitInfinityBody, limitInfinityETag,
			"page=1e2", "v1-input-spelling-other", feed.V1Ports{AnswerInputNumber: true, AnswerInputSpelling: true}},
	} {
		for _, on := range []bool{true, false} {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil
			ports := c.ports
			if !on {
				ports = feed.V1Ports{AnswerInputNumber: true}
			}
			s.V1 = &feed.V1Deps{Ports: ports}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?"+c.query, nil, nil))
			s.ServeV1ImagesHTTP(httptest.NewRecorder(), methodRequest(http.MethodGet, "/api/v1/images?"+c.accepted, nil, nil))
			if !on {
				if w.Code != http.StatusTeapot || up.count() != 2 || routeFallbacks(t, reg, EndpointV1Images, "v1-input-number") != 2 ||
					inputPortCount(t, reg, c.port, V1ImagesPortAnswered) != 0 || inputPortCount(t, reg, c.port, V1ImagesPortHandedBack) != 0 {
					t.Errorf("%s off: code=%d proxied=%d, want 418, 2 under v1-input-number, nothing counted on %s", c.name, w.Code, up.count(), c.port)
				}
				continue
			}
			checkAnswer(t, c.query, w, 400,
				restHeaders(map[string]string{"cache-control": publicCC, "etag": c.etag, "content-type": json}), c.body)
			if up.count() != 1 || fixedCount(t, reg, EndpointV1Images) != 1 || inputPortCount(t, reg, c.port, V1ImagesPortAnswered) != 1 ||
				inputPortCount(t, reg, feed.V1PortInputNumber, V1ImagesPortAnswered) != 0 {
				t.Errorf("%s: proxied=%d fixed=%v, want 1 (the accepted value), 1 and one %s answered (none input-number)",
					c.name, up.count(), fixedCount(t, reg, EndpointV1Images), c.port)
			}
			if routeFallbacks(t, reg, EndpointV1Images, c.acceptedReason) != 1 || inputPortCount(t, reg, c.port, V1ImagesPortHandedBack) != 1 {
				t.Errorf("%s: %s, want handed back under %s, counted handed-back on %s", c.name, c.accepted, c.acceptedReason, c.port)
			}
		}
	}
}

// The app's 400 to `imageId=12ab34cd&nsfw=X&limit=1` (numericString's custom issue on imageId, the
// app's own imagesEndpointSchema over Next's req.query, zod 4.6.7, 2026-12-02); the ETag is Next's
// generateETag over the body (next/dist/server/lib/etag.js, node; the same call gives limitNaNETag).
const (
	imageIDNaNBody = `{"error":{"name":"ZodError","message":"[\n  {\n    \"message\": \"'12ab34cd' cannot be converted to a number\",\n    \"code\": \"custom\",\n    \"path\": [\n      \"imageId\"\n    ]\n  }\n]"}}`
	imageIDNaNETag = `"27d5y3lo5g5c"`
)

// FEED_GO_V1_IMAGES_ANSWER_INPUT_ROUTING end to end (the real computeV1For, the production switches
// FEED_GO_V1_IMAGES_SERVE_IMAGE_ID and _ANSWER_INPUT_NUMBER on): an imageId Number() reads as NaN
// is the app's 400 with the wrapper's headers, counted fixed_answer and answered on input-number and
// input-routing, nothing proxied. `imageId=0` alone (no issue) is still handed back v1-image-id,
// counted nowhere on input-routing. Off, the NaN imageId is the v1-input-number fallback, proxied.
// Red before the change: proxied with the switch on too.
func TestV1ImagesAnswerInputRoutingEndToEnd(t *testing.T) {
	json := "application/json; charset=utf-8"
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = nil
		s.V1 = &feed.V1Deps{Ports: feed.V1Ports{ImageID: true, AnswerInputNumber: true, AnswerInputRouting: on}}
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?imageId=12ab34cd&nsfw=X&limit=1", nil, nil))
		s.ServeV1ImagesHTTP(httptest.NewRecorder(), methodRequest(http.MethodGet, "/api/v1/images?imageId=0", nil, nil))
		if !on {
			if w.Code != http.StatusTeapot || up.count() != 2 || routeFallbacks(t, reg, EndpointV1Images, "v1-input-number") != 1 ||
				routeFallbacks(t, reg, EndpointV1Images, "v1-image-id") != 1 ||
				inputPortCount(t, reg, feed.V1PortInputRouting, V1ImagesPortAnswered) != 0 {
				t.Errorf("off: code=%d proxied=%d, want 418, 2 (v1-input-number, v1-image-id), nothing on input-routing", w.Code, up.count())
			}
			continue
		}
		checkAnswer(t, "imageId=12ab34cd&nsfw=X&limit=1", w, 400,
			restHeaders(map[string]string{"cache-control": publicCC, "etag": imageIDNaNETag, "content-type": json}), imageIDNaNBody)
		if up.count() != 1 || fixedCount(t, reg, EndpointV1Images) != 1 ||
			inputPortCount(t, reg, feed.V1PortInputNumber, V1ImagesPortAnswered) != 1 ||
			inputPortCount(t, reg, feed.V1PortInputRouting, V1ImagesPortAnswered) != 1 {
			t.Errorf("proxied=%d fixed=%v, want 1 (imageId=0), 1, answered once on input-number and input-routing",
				up.count(), fixedCount(t, reg, EndpointV1Images))
		}
		if routeFallbacks(t, reg, EndpointV1Images, "v1-image-id") != 1 || inputPortCount(t, reg, feed.V1PortInputRouting, V1ImagesPortHandedBack) != 0 {
			t.Errorf("imageId=0: want handed back v1-image-id, not counted on input-routing")
		}
	}
}
