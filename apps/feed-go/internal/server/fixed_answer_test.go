package server

import (
	"context"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The fixed answers (fixed_answer.go): each Node response below is the route's own, read from the
// Node source (src/server/utils/endpoint-helpers.ts: MixedAuthEndpoint, PublicEndpoint,
// addCorsHeaders; src/pages/api/v1/models/index.ts; src/pages/api/v1/images/index.ts;
// src/server/trpc.ts: isAcceptableOrigin), with the next.config.mjs header (configheaders.json) and,
// for an answer the wrapper writes before its own Cache-Control, the API policy's default
// (getApiDefaultResponseHeaders). ETags are Next's generateETag over each body, computed with
// next/dist/server/lib/etag.js (node, 2026-11-28). Headers are compared whole (responseHeaders: all
// but the transport ones and X-Feed-Go-Served, checked apart).

const (
	privateCC = "max-age=0, private, no-cache"

	methodNotAllowedBody = `{"error":"Method not allowed"}`
	methodNotAllowedETag = `"gz8ozgte0mu"`
	unauthorizedBody     = `{"error":"Unauthorized"}`
	unauthorizedETag     = `"12cyln96apxo"`
	pageLimitBody        = `{"error":"You've requested too many pages, please use cursors instead"}`
	pageLimitETag        = `"zcmb9kc7bj1z"`
	feedRefusedBody      = `{"message":"This cursor cannot be continued with these filters"}`
	feedRefusedETag      = `"pkb6tuuo3l1s"`
)

// restHeaders are the headers every REST fixed answer carries, plus the per-answer ones in extra.
func restHeaders(extra map[string]string) map[string]string {
	h := map[string]string{
		"x-frame-options":              "DENY",
		"vary":                         "Authorization",
		"access-control-allow-origin":  "*",
		"access-control-allow-headers": "Authorization, Content-Type, *",
		"access-control-allow-methods": "GET",
	}
	maps.Copy(h, extra)
	return h
}

var (
	preflightHeaders = restHeaders(map[string]string{"access-control-max-age": "7200", "cache-control": privateCC})
	notAllowed405    = restHeaders(map[string]string{
		"cache-control": privateCC, "etag": methodNotAllowedETag, "content-type": "application/json; charset=utf-8",
	})
)

func methodRequest(method, target string, body io.Reader, headers map[string]string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), method, target, body)
	r.Host = "site.example.test"
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	return r
}

func fixedCount(t *testing.T, reg *prometheus.Registry, endpoint string) float64 {
	t.Helper()
	return v1Count(t, reg, endpoint, "feed_go_requests_total", map[string]string{"outcome": OutcomeFixedAnswer})
}

func routeFallbacks(t *testing.T, reg *prometheus.Registry, endpoint, reason string) float64 {
	t.Helper()
	return v1Count(t, reg, endpoint, "feed_go_fallback_total", map[string]string{"reason": reason})
}

// checkAnswer asserts w is the answer (status, whole header set, body) with X-Feed-Go-Served: go.
func checkAnswer(t *testing.T, name string, w *httptest.ResponseRecorder, status int, headers map[string]string, body string) {
	t.Helper()
	if w.Code != status {
		t.Errorf("%s: status %d, want %d", name, w.Code, status)
	}
	if got := responseHeaders(w.Header()); !maps.Equal(got, headers) {
		t.Errorf("%s: headers\n  %v\nwant\n  %v", name, got, headers)
	}
	if got := w.Body.String(); got != body {
		t.Errorf("%s: body %q, want %q", name, got, body)
	}
	if got := w.Header().Get(ServedByHeader); got != ServedByGo {
		t.Errorf("%s: %s = %q, want go", name, ServedByHeader, got)
	}
}

// Every switch is off unless set.
func TestFixedAnswerSwitchesDefaultOff(t *testing.T) {
	s := &Server{}
	for _, k := range []nodeanswer.Kind{
		nodeanswer.V1ModelsMethod, nodeanswer.V1ModelsIDMethod, nodeanswer.V1ImagesMethod, nodeanswer.V1ModelsAuthedOnly,
		nodeanswer.V1ModelsOwnListUnauthorized,
		nodeanswer.V1ModelsPageLimit, nodeanswer.V1ImagesPageLimit, nodeanswer.V1ImagesFeedRefused, nodeanswer.TRPCOrigin,
		nodeanswer.V1ImagesInputInvalid, nodeanswer.V1ImagesCursor, nodeanswer.V1ImagesUserNotFound,
		nodeanswer.V1ImagesMetaRateLimited,
		nodeanswer.GetAllInputPage, nodeanswer.GetAllInputNull,
		nodeanswer.InfiniteNoInput, nodeanswer.SearchMethod, nodeanswer.TRPCMalformed,
		nodeanswer.V1ModelsInputInvalid, nodeanswer.V1ModelsQueryPage, nodeanswer.V1ModelsRecentlyAdded,
		nodeanswer.V1ModelsUserNotFound, nodeanswer.V1ModelsMalformed, nodeanswer.V1ModelsCursorRefused, nodeanswer.V1ModelsAvailabilityPrivate,
		nodeanswer.V1ModelsIDInvalid, nodeanswer.V1ModelsIDsRefused, nodeanswer.V1ModelsSearchOverloaded,
		nodeanswer.GallerySort,
		nodeanswer.SearchInvalid, nodeanswer.SearchUpstreamRejection, nodeanswer.SearchRateLimited,
		nodeanswer.SearchBodyParser, nodeanswer.SearchBanned,
		nodeanswer.InfiniteFeedRefused, nodeanswer.InfiniteUserNotFound, nodeanswer.InfiniteInputSort,
		nodeanswer.InfiniteKeyScope, nodeanswer.InfiniteInputNull, nodeanswer.GetAllUserNotFound, nodeanswer.GetAllPublishedBoundRefused,
	} {
		if s.fixedAnswerOn(k) {
			t.Errorf("%s is on in a zero Server", k)
		}
	}
}

// FEED_GO_V1_MODELS_ANSWER_METHOD: `/api/v1/models` (MixedAuthEndpoint, ['GET']) answers OPTIONS with
// addCorsHeaders' preflight 200 (no body, Access-Control-Max-Age 7200, no ETag) and every other
// method but GET with the wrapper's 405, both before the wrapper's Cache-Control write. Nothing is
// computed or proxied; counted fixed_answer. A credential changes only the Vary (neither answer reads
// one). Off, each is the `method` fallback, proxied as before. Red before the change: every one of
// these was proxied (`method`).
func TestV1ModelsAnswerMethod(t *testing.T) {
	cases := []struct {
		name, method string
		headers      map[string]string
		status       int
		want         map[string]string
		body         string
	}{
		{"OPTIONS", http.MethodOptions, nil, 200, preflightHeaders, ""},
		{"OPTIONS with a cookie", http.MethodOptions, map[string]string{"Cookie": "__Secure-civ-token=x"}, 200,
			restHeaders(map[string]string{"vary": "Authorization, Cookie", "access-control-max-age": "7200", "cache-control": privateCC}), ""},
		{"POST", http.MethodPost, nil, 405, notAllowed405, methodNotAllowedBody},
		{"DELETE with a key", http.MethodDelete, map[string]string{"Authorization": "Bearer k"}, 405,
			restHeaders(map[string]string{"vary": "Authorization, Cookie", "cache-control": privateCC, "etag": methodNotAllowedETag, "content-type": "application/json; charset=utf-8"}),
			methodNotAllowedBody},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, up, computes := serveV1Server(t, reg, true)
		s.V1ModelsAnswerMethod = true
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(c.method, "/api/v1/models?limit=2", nil, c.headers))
		checkAnswer(t, c.name, w, c.status, c.want, c.body)
		if up.count() != 0 || *computes != 0 {
			t.Errorf("%s: proxied %d, computed %d, want 0, 0", c.name, up.count(), *computes)
		}
		if n := fixedCount(t, reg, EndpointV1Models); n != 1 {
			t.Errorf("%s: fixed_answer = %v, want 1", c.name, n)
		}
		if n := routeFallbacks(t, reg, EndpointV1Models, "method"); n != 0 {
			t.Errorf("%s: method fallbacks = %v, want 0", c.name, n)
		}
		// Off: the `method` fallback, proxied as it came.
		reg = prometheus.NewRegistry()
		s, up, computes = serveV1Server(t, reg, true)
		w = httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(c.method, "/api/v1/models?limit=2", nil, c.headers))
		if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 || routeFallbacks(t, reg, EndpointV1Models, "method") != 1 ||
			fixedCount(t, reg, EndpointV1Models) != 0 {
			t.Errorf("%s off: code=%d proxied=%d computes=%d, want 418, 1, 0 and one method fallback", c.name, w.Code, up.count(), *computes)
		}
	}
}

// The 405 carries Next's ETag, so a conditional request it satisfies is Next's 304 (no body); a
// HEAD's 405 is the same answer (net/http writes no body for HEAD on the wire).
func TestV1ModelsAnswerMethodConditional(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _, _ := serveV1Server(t, reg, true)
	s.V1ModelsAnswerMethod = true
	w := httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, methodRequest(http.MethodPut, "/api/v1/models", nil, map[string]string{"If-None-Match": methodNotAllowedETag}))
	if w.Code != http.StatusNotModified || w.Body.Len() != 0 || w.Header().Get("ETag") != methodNotAllowedETag {
		t.Fatalf("conditional 405: code=%d body=%q etag=%q, want 304, empty, %s", w.Code, w.Body.String(), w.Header().Get("ETag"), methodNotAllowedETag)
	}
	w = httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, methodRequest(http.MethodHead, "/api/v1/models", nil, nil))
	if w.Code != http.StatusMethodNotAllowed || w.Header().Get("ETag") != methodNotAllowedETag {
		t.Fatalf("HEAD: code=%d etag=%q, want 405 and %s", w.Code, w.Header().Get("ETag"), methodNotAllowedETag)
	}
}

// listParseServer is serveV1Server whose list compute parses the query as the real one does first
// (v1models.ParseList), so the parser's fallbacks, and the answers they carry, reach the route.
func listParseServer(t *testing.T, reg *prometheus.Registry) (*Server, *v1Upstream, *int) {
	s, up, computes := serveV1Server(t, reg, true)
	inner := s.computeV1ModelsFn
	s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		if _, err := v1models.ParseList(r.URL.RawQuery); err != nil {
			return nil, err
		}
		return inner(ctx, r)
	}
	return s, up, computes
}

// FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY and FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT: the list's 401 to a
// signed-out `favorites` / `hidden`, and its paging 429 (with the handler's `private, no-store` for
// nsfw), each with the wrapper's Vary, CORS headers and Cache-Control and Next's ETag. Each switch
// answers only its own kind. Red before the change: both were proxied.
func TestV1ModelsAnswerAuthOnlyAndPageLimit(t *testing.T) {
	public := "public, s-maxage=300, stale-while-revalidate=150"
	json := "application/json; charset=utf-8"
	for _, c := range []struct {
		name, query           string
		authedOnly, pageLimit bool
		status                int
		headers               map[string]string
		body, reason          string
	}{
		{"401", "favorites=true", true, false, 401,
			restHeaders(map[string]string{"cache-control": public, "etag": unauthorizedETag, "content-type": json}), unauthorizedBody, "v1-models-authed-only"},
		{"429", "page=11&limit=100", false, true, 429,
			restHeaders(map[string]string{"cache-control": public, "etag": pageLimitETag, "content-type": json}), pageLimitBody, "v1-models-page-limit"},
		{"429 nsfw", "page=11&limit=100&nsfw=true", false, true, 429,
			restHeaders(map[string]string{"cache-control": "private, no-store", "etag": pageLimitETag, "content-type": json}), pageLimitBody, "v1-models-page-limit"},
		// The other switch on, this one off: handed back.
		{"401, only the page-limit switch", "hidden=true", false, true, 0, nil, "", "v1-models-authed-only"},
		{"429, only the authed-only switch", "page=11&limit=100", true, false, 0, nil, "", "v1-models-page-limit"},
	} {
		reg := prometheus.NewRegistry()
		s, up, _ := listParseServer(t, reg)
		s.V1ModelsAnswerAuthOnly, s.V1ModelsAnswerPageLimit = c.authedOnly, c.pageLimit
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models?"+c.query, nil, nil))
		if c.status == 0 {
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Models, c.reason) != 1 {
				t.Errorf("%s: code=%d proxied=%d, want 418, 1 and one %s fallback", c.name, w.Code, up.count(), c.reason)
			}
			continue
		}
		checkAnswer(t, c.name, w, c.status, c.headers, c.body)
		if up.count() != 0 || fixedCount(t, reg, EndpointV1Models) != 1 || routeFallbacks(t, reg, EndpointV1Models, c.reason) != 0 {
			t.Errorf("%s: proxied=%d fixed=%v fallback=%v, want 0, 1, 0", c.name, up.count(), fixedCount(t, reg, EndpointV1Models), routeFallbacks(t, reg, EndpointV1Models, c.reason))
		}
	}
}

// A kind another route answers is never written on this one: the list route hands an images kind
// back whatever the switches say.
func TestV1FixedAnswerOnlyForItsRoute(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, _ := serveV1Server(t, reg, true)
	s.V1ImagesAnswerPageLimit, s.V1ModelsAnswerPageLimit = true, true
	s.computeV1ModelsFn = func(context.Context, *http.Request) (*computed, error) {
		return nil, nodeanswer.Wrap(fallback.New("v1-page-limit"), nodeanswer.Answer{Kind: nodeanswer.V1ImagesPageLimit, Status: 429, Body: []byte(pageLimitBody)})
	}
	w := httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, methodRequest(http.MethodGet, "/api/v1/models", nil, nil))
	if w.Code != http.StatusTeapot || up.count() != 1 {
		t.Fatalf("code=%d proxied=%d, want 418, 1", w.Code, up.count())
	}
}

// FEED_GO_V1_MODELS_ID_SERVE_METHODS: `/api/v1/models/{id}` (PublicEndpoint, no method gate) runs the
// handler for HEAD and a POST as for a GET, so both are computed as a GET and answered with the GET's
// headers; OPTIONS with neither an Origin nor an Authorization (withBlockScope passes it through
// without a read) is addCorsHeaders' preflight. A POST with a body, and OPTIONS with an Origin or an
// Authorization, stay `method`. Red before the change: all of these were `method`, proxied.
func TestV1ModelsIDServeMethods(t *testing.T) {
	detailHeaders := restHeaders(map[string]string{
		"cache-control": "private, no-store", "etag": v1DetailETag, "content-type": "application/json; charset=utf-8",
	})
	for _, c := range []struct {
		name, method string
		body         string
		headers      map[string]string
		served       bool // computed as a GET
		preflight    bool
	}{
		{"HEAD", http.MethodHead, "", nil, true, false},
		{"POST, no body", http.MethodPost, "", nil, true, false},
		{"POST with a body", http.MethodPost, `{"a":1}`, nil, false, false},
		{"OPTIONS", http.MethodOptions, "", nil, false, true},
		{"OPTIONS with an Origin", http.MethodOptions, "", map[string]string{"Origin": "https://app.example"}, false, false},
		{"OPTIONS with a bearer", http.MethodOptions, "", map[string]string{"Authorization": "Bearer t"}, false, false},
		{"PUT", http.MethodPut, "", nil, false, false},
		{"POST, no body, a UTF-8 charset", http.MethodPost, "", map[string]string{"Content-Type": "application/json; charset=UTF-8"}, true, false},
		// Next's body parser decodes even an empty body with the named charset (a 400 for one it does
		// not support): not decided here.
		{"POST, no body, another charset", http.MethodPost, "", map[string]string{"Content-Type": "text/plain; charset=latin1"}, false, false},
		{"HEAD, an unparsable charset", http.MethodHead, "", map[string]string{"Content-Type": "text/plain; charset"}, false, false},
	} {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1Server(t, reg, true)
		s.V1ModelsIDServeMethods = true
		var methods []string
		s.computeV1ModelsFn = func(_ context.Context, r *http.Request) (*computed, error) {
			methods = append(methods, r.Method)
			return &computed{payload: []byte(v1DetailBody)}, nil
		}
		var body io.Reader
		if c.body != "" {
			body = strings.NewReader(c.body)
		}
		w := httptest.NewRecorder()
		s.ServeV1ModelsIDHTTP(w, methodRequest(c.method, "/api/v1/models/42", body, c.headers))
		switch {
		case c.served:
			checkAnswer(t, c.name, w, 200, detailHeaders, v1DetailBody)
			if len(methods) != 1 || methods[0] != http.MethodGet {
				t.Errorf("%s: the compute saw %v, want one GET", c.name, methods)
			}
			if v1Count(t, reg, EndpointV1ModelsID, "feed_go_requests_total", map[string]string{"outcome": "served"}) != 1 {
				t.Errorf("%s: not counted served", c.name)
			}
		case c.preflight:
			checkAnswer(t, c.name, w, 200, preflightHeaders, "")
			if len(methods) != 0 || fixedCount(t, reg, EndpointV1ModelsID) != 1 {
				t.Errorf("%s: computes %v, fixed_answer %v, want none and 1", c.name, methods, fixedCount(t, reg, EndpointV1ModelsID))
			}
		default:
			if w.Code != http.StatusTeapot || up.count() != 1 || len(methods) != 0 || routeFallbacks(t, reg, EndpointV1ModelsID, "method") != 1 {
				t.Errorf("%s: code=%d proxied=%d computes=%v, want 418, 1, none and one method fallback", c.name, w.Code, up.count(), methods)
			}
		}
		if up.count() != 0 && (c.served || c.preflight) {
			t.Errorf("%s: proxied %d, want 0", c.name, up.count())
		}
	}
	// Off: HEAD is `method`, proxied, nothing computed.
	reg := prometheus.NewRegistry()
	s, up, computes := serveV1Server(t, reg, true)
	w := httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, methodRequest(http.MethodHead, "/api/v1/models/42", nil, nil))
	if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 || routeFallbacks(t, reg, EndpointV1ModelsID, "method") != 1 {
		t.Fatalf("off: code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
	}
}

// FEED_GO_V1_IMAGES_SERVE_METHODS: `/api/v1/images` (PublicEndpoint, no middleware): HEAD and an empty
// POST computed as a GET; every OPTIONS is the preflight, a credentialed one with the credentialed
// Vary. Red before the change: all `method`, proxied.
func TestV1ImagesServeMethods(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, _ := serveV1ImagesServer(t, reg, true)
	s.V1ImagesServeMethods = true
	var methods []string
	s.computeV1Fn = func(_ context.Context, r *http.Request) (*computed, error) {
		methods = append(methods, r.Method)
		return &computed{payload: []byte(v1ListBody)}, nil
	}
	listHeaders := restHeaders(map[string]string{
		"cache-control": publicCC, "etag": v1ListETag, "content-type": "application/json; charset=utf-8",
	})
	for _, m := range []string{http.MethodHead, http.MethodPost} {
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, methodRequest(m, "/api/v1/images?limit=2", nil, nil))
		checkAnswer(t, m, w, 200, listHeaders, v1ListBody)
	}
	if len(methods) != 2 || methods[0] != http.MethodGet || methods[1] != http.MethodGet {
		t.Fatalf("the compute saw %v, want two GETs", methods)
	}
	w := httptest.NewRecorder()
	s.ServeV1ImagesHTTP(w, methodRequest(http.MethodOptions, "/api/v1/images", nil, map[string]string{"Authorization": "Bearer k", "Origin": "https://app.example"}))
	checkAnswer(t, "OPTIONS", w, 200,
		restHeaders(map[string]string{"vary": "Authorization, Cookie", "access-control-max-age": "7200", "cache-control": privateCC}), "")
	if up.count() != 0 || len(methods) != 2 || fixedCount(t, reg, EndpointV1Images) != 1 {
		t.Fatalf("proxied=%d computes=%v fixed=%v, want 0, two, 1", up.count(), methods, fixedCount(t, reg, EndpointV1Images))
	}
	// Off: `method`.
	reg = prometheus.NewRegistry()
	s, up, computes := serveV1ImagesServer(t, reg, true)
	w = httptest.NewRecorder()
	s.ServeV1ImagesHTTP(w, methodRequest(http.MethodOptions, "/api/v1/images", nil, nil))
	if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 || routeFallbacks(t, reg, EndpointV1Images, "method") != 1 {
		t.Fatalf("off: code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
	}
}

// FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT and FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED: the images route
// writes the answer the port's fallback carries (feed.ServeV1; the producers are pinned in
// internal/feed): the 429 with the wrapper's headers, the 400 under noStore's Cache-Control. Off, each
// is its fallback. Red before the change: proxied.
func TestV1ImagesAnswerPageLimitAndFeedRefused(t *testing.T) {
	json := "application/json; charset=utf-8"
	for _, c := range []struct {
		name    string
		err     error
		on      func(*Server)
		status  int
		headers map[string]string
		body    string
		reason  string
	}{
		{"429", nodeanswer.Wrap(fallback.New("v1-page-limit"), nodeanswer.Answer{Kind: nodeanswer.V1ImagesPageLimit, Status: 429, Body: []byte(pageLimitBody)}),
			func(s *Server) { s.V1ImagesAnswerPageLimit = true }, 429,
			restHeaders(map[string]string{"cache-control": publicCC, "etag": pageLimitETag, "content-type": json}), pageLimitBody, "v1-page-limit"},
		{"400", nodeanswer.Wrap(fallback.New("feed-refused"), nodeanswer.Answer{Kind: nodeanswer.V1ImagesFeedRefused, Status: 400, Body: []byte(feedRefusedBody), CacheControl: "no-store, max-age=0"}),
			func(s *Server) { s.V1ImagesAnswerFeedRefused = true }, 400,
			restHeaders(map[string]string{"cache-control": "no-store, max-age=0", "etag": feedRefusedETag, "content-type": json}), feedRefusedBody, "feed-refused"},
	} {
		for _, on := range []bool{true, false} {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = func(context.Context, *http.Request) (*computed, error) { return nil, c.err }
			if on {
				c.on(s)
			}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, methodRequest(http.MethodGet, "/api/v1/images?page=11", nil, nil))
			if !on {
				if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1Images, c.reason) != 1 {
					t.Errorf("%s off: code=%d proxied=%d, want 418, 1", c.name, w.Code, up.count())
				}
				continue
			}
			checkAnswer(t, c.name, w, c.status, c.headers, c.body)
			if up.count() != 0 || fixedCount(t, reg, EndpointV1Images) != 1 {
				t.Errorf("%s: proxied=%d fixed=%v, want 0, 1", c.name, up.count(), fixedCount(t, reg, EndpointV1Images))
			}
		}
	}
}

// The app's 401 for an unacceptable origin (isAcceptableOrigin), in a production build, as the route
// writes it for one unbatched query (derived as feedUnavailableSuperjson is: errorShape, the
// UNAUTHORIZED JSON-RPC code -32001).
var (
	originSuperjson = `{"error":{"json":{"message":"Please use the public API instead: https://developer.civitai.com/","code":-32001,"data":{"code":"UNAUTHORIZED","httpStatus":401,"path":"image.getInfinite"}}}}`
	originDevalue   = `{"error":"[{\"message\":1,\"code\":2,\"data\":3},\"Please use the public API instead: https://developer.civitai.com/\",-32001,{\"code\":4,\"httpStatus\":5,\"path\":6},\"UNAUTHORIZED\",401,\"image.getInfinite\"]"}`
)

// FEED_GO_TRPC_ANSWER_ORIGIN: a GET from an origin the allow-list does not hold, unbatched, with no
// credential, gets the app's 401 (status, headers as writeFeedUnavailable's, body in the request's
// write format); counted fixed_answer, nothing computed or proxied. Everything else stays the
// `origin` fallback: a credential of any kind, a batch, another method, an empty allow-list, or the
// switch off. Red before the change: every case was proxied.
func TestTRPCAnswerOrigin(t *testing.T) {
	const target = "/api/trpc/image.getInfinite?input=%7B%22json%22%3A%7B%7D%7D"
	for _, c := range []struct {
		name    string
		method  string
		target  string
		headers map[string]string
		devalue bool
		empty   bool // an empty allow-list
		off     bool
		body    string // "" = handed back
	}{
		{"foreign origin", http.MethodGet, target, map[string]string{"Origin": "https://other.example"}, false, false, false, originSuperjson},
		{"no origin, no referer", http.MethodGet, target, nil, false, false, false, originSuperjson},
		{"devalue", http.MethodGet, target, map[string]string{"Origin": "https://other.example", "x-client": "web", "x-client-version": "5.0.2080"}, true, false, false, originDevalue},
		{"a session cookie", http.MethodGet, target, map[string]string{"Origin": "https://other.example", "Cookie": "__Secure-civ-token=x"}, false, false, false, ""},
		{"a token query", http.MethodGet, target + "&token=k", map[string]string{"Origin": "https://other.example"}, false, false, false, ""},
		{"a batch", http.MethodGet, target + "&batch=1", map[string]string{"Origin": "https://other.example"}, false, false, false, ""},
		{"POST", http.MethodPost, target, map[string]string{"Origin": "https://other.example"}, false, false, false, ""},
		{"empty allow-list", http.MethodGet, target, map[string]string{"Origin": "https://other.example"}, false, true, false, ""},
		{"off", http.MethodGet, target, map[string]string{"Origin": "https://other.example"}, false, false, true, ""},
		// A value Go's url.Parse refuses (a stray `%`) and WHATWG accepts: the app reads its host, this
		// service reads none, so the app may serve it: handed back.
		{"a referer url.Parse refuses", http.MethodGet, target, map[string]string{"Referer": "https://civitai.com/tag/100%"}, false, false, false, ""},
		{"an allowed referer url.Parse refuses", http.MethodGet, target, map[string]string{"Referer": "https://site.example/tag/100%"}, false, false, false, ""},
		{"an origin with a backslash", http.MethodGet, target, map[string]string{"Origin": `https://site.example\@other.example`}, false, false, false, ""},
		{"a foreign referer Go reads", http.MethodGet, target, map[string]string{"Referer": "https://other.example/tag/100"}, false, false, false, originSuperjson},
	} {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		computes := 0
		s := &Server{
			Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
			ServeInfinite: true, TRPCAnswerOrigin: !c.off, WriteDevalue: c.devalue,
		}
		if c.empty {
			s.AllowedOrigins = nil
		}
		s.computeInfiniteFn = func(context.Context, *http.Request) (*computed, error) {
			computes++
			return nil, fallback.New("test")
		}
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, methodRequest(c.method, c.target, nil, c.headers))
		if c.body == "" {
			if w.Code != http.StatusTeapot || up.calls != 1 || infiniteServeFallbacks(t, reg, "origin") != 1 || infiniteServeCount(t, reg, OutcomeFixedAnswer) != 0 {
				t.Errorf("%s: code=%d proxied=%d, want 418, 1 and one origin fallback", c.name, w.Code, up.calls)
			}
			continue
		}
		want := map[string]string{
			"content-type":    "application/json",
			"vary":            "trpc-accept, accept",
			"cache-control":   privateCC,
			"x-frame-options": "DENY",
		}
		checkAnswer(t, c.name, w, http.StatusUnauthorized, want, c.body)
		if up.calls != 0 || computes != 0 || infiniteServeCount(t, reg, OutcomeFixedAnswer) != 1 || infiniteServeFallbacks(t, reg, "origin") != 0 {
			t.Errorf("%s: proxied=%d computes=%d fixed=%v, want 0, 0, 1", c.name, up.calls, computes, infiniteServeCount(t, reg, OutcomeFixedAnswer))
		}
	}
}

// Next's API resolver parses the body before any route code, whatever the method (a 400 for JSON it
// cannot parse or a charset it cannot decode, a 413 past its size limit), so a non-GET with a body
// is never answered nor computed here: the 405, the preflight and the HEAD/POST-as-GET all stay the
// `method` fallback, with every method switch on.
func TestV1MethodWithABodyFallsBack(t *testing.T) {
	for _, c := range []struct {
		name, method, target string
		headers              map[string]string
		chunked              bool
	}{
		{"405 with a JSON body", http.MethodPost, "/api/v1/models", map[string]string{"Content-Type": "application/json"}, false},
		{"405 chunked", http.MethodPut, "/api/v1/models", nil, true},
		{"405, no body, another charset", http.MethodDelete, "/api/v1/models", map[string]string{"Content-Type": "application/json; charset=utf-16"}, false},
		{"preflight with a body", http.MethodOptions, "/api/v1/images", nil, false},
		{"images POST with a body", http.MethodPost, "/api/v1/images", nil, false},
	} {
		reg := prometheus.NewRegistry()
		up := &v1Upstream{}
		computes := 0
		s := &Server{
			Metrics: NewMetrics(reg), Log: quietLog(), ServeV1Models: true, ServeV1Images: true,
			V1Fallback: up, V1ImagesFallback: up,
			V1ModelsAnswerMethod: true, V1ModelsIDServeMethods: true, V1ImagesServeMethods: true,
		}
		s.computeV1ModelsFn = func(context.Context, *http.Request) (*computed, error) {
			computes++
			return &computed{payload: []byte(v1ListBody)}, nil
		}
		s.computeV1Fn = s.computeV1ModelsFn
		var body io.Reader
		if c.method != http.MethodDelete {
			body = strings.NewReader(`{"a":1}`)
		}
		r := methodRequest(c.method, c.target, body, c.headers)
		if c.chunked {
			r.ContentLength, r.TransferEncoding = -1, []string{"chunked"}
		}
		w := httptest.NewRecorder()
		if strings.HasPrefix(c.target, V1ImagesPath) {
			s.ServeV1ImagesHTTP(w, r)
		} else {
			s.ServeV1ModelsHTTP(w, r)
		}
		endpoint := EndpointV1Models
		if strings.HasPrefix(c.target, V1ImagesPath) {
			endpoint = EndpointV1Images
		}
		if w.Code != http.StatusTeapot || up.count() != 1 || computes != 0 ||
			routeFallbacks(t, reg, endpoint, "method") != 1 || fixedCount(t, reg, endpoint) != 0 {
			t.Errorf("%s: code=%d proxied=%d computes=%d, want 418, 1, 0 and one method fallback", c.name, w.Code, up.count(), computes)
		}
	}
}
