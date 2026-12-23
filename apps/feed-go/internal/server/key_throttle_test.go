package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// throttledServer is muxServer with every route mounted (eval mode: a request a route does not answer
// gets the hand-back stub) and the throttle in mode over a cache where 203.0.113.9's cooldown ends
// 120.5 s after the throttle's clock (so Retry-After is 121).
func throttledServer(t *testing.T, mode string) (*Server, *auth.KeyThrottle) {
	t.Helper()
	rd := testkit.NewRedis()
	now := time.UnixMilli(1796916659999)
	rd.SetStringTTL("caches:api-key-auth-cooldown:ip:203.0.113.9", []byte("1796916780499"), 15*time.Minute)
	kt := &auth.KeyThrottle{Redis: rd, Mode: func() string { return mode }, Now: func() time.Time { return now }}
	s := muxServer()
	s.EvalMode = true
	s.KeyThrottle = kt
	return s, kt
}

func throttleReq(path, authz string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil)
	r.Header.Set("Cf-Ray", "8f1e2d3c4b5a6978-LAX")
	r.Header.Set("Cf-Connecting-Ip", "203.0.113.9")
	if authz != "" {
		r.Header.Set("Authorization", authz)
	}
	return r
}

// Every public route PublicMux mounts passes the throttle first: under enforce, an API key from a
// throttled source gets the 429 on each of them (25 routes: a route added without it fails the count),
// with Retry-After and the app's message, whatever its key. The same request without a key reaches the
// route (the control); a path the mux does not route is its 404, not a refusal.
func TestKeyThrottleRefusesOnEveryPublicRoute(t *testing.T) {
	s, _ := throttledServer(t, auth.ThrottleEnforce)
	mux := PublicMux(s)
	routes := publicRoutes(s)
	if len(routes) != 29 {
		t.Fatalf("%d public routes, want 29", len(routes))
	}
	for _, rt := range routes {
		t.Run(rt.pattern, func(t *testing.T) {
			path := publicRoutePath(rt.pattern)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, throttleReq(path, "Bearer plainapikey"))
			if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") != "121" ||
				!strings.Contains(w.Body.String(), auth.APIKeyAuthThrottledMessage) || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("code %d Retry-After %q body %s, want the 429", w.Code, w.Header().Get("Retry-After"), w.Body.String())
			}
			w = httptest.NewRecorder()
			mux.ServeHTTP(w, throttleReq(path, ""))
			if w.Code != wantHandbackStatus {
				t.Fatalf("no key: code %d, want the route's hand-back stub %d", w.Code, wantHandbackStatus)
			}
		})
	}
	// The batch route's pattern takes no path that is not a batch: still the 404, never a refusal.
	for _, p := range []string{"/api/v1/not-a-route", "/api/trpc/model.getById", "/api/trpc/" + ProcedureRemixCards + ",model.getById"} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, throttleReq(p, "Bearer plainapikey"))
		if w.Code != http.StatusNotFound {
			t.Fatalf("unrouted path %s: code %d, want 404", p, w.Code)
		}
	}
}

// Shadow never refuses: the throttled source's key request reaches its route.
func TestKeyThrottleShadowReachesTheRoute(t *testing.T) {
	s, _ := throttledServer(t, auth.ThrottleShadow)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, throttleReq(V1ImagesPath, "Bearer plainapikey"))
	if w.Code != wantHandbackStatus {
		t.Fatalf("code %d, want the route's answer (the stub %d)", w.Code, wantHandbackStatus)
	}
}

// The refusal is the app's, pinned literally at a fixed clock: on tRPC the TOO_MANY_REQUESTS envelope
// with errorFormatter's data.rateLimit (createContext's throwRateLimited), on REST sendRestRateLimited's
// body, each with Retry-After. A batched tRPC call is not written here (the lookup refuses it and the
// app answers it).
func TestKeyThrottleAnswersAreTheApps(t *testing.T) {
	s := muxServer()
	now := time.UnixMilli(1796916659999)
	ref := &auth.ThrottleRefusal{Bucket: auth.ThrottleBucketIP, RetryAfterSeconds: 121}

	w := httptest.NewRecorder()
	if !s.writeKeyThrottled(w, throttleReq("/api/trpc/"+ProcedureInfinite+"?input=%7B%7D", "Bearer k"), ref, now) {
		t.Fatal("unbatched tRPC not written")
	}
	const trpcBody = `{"error":{"json":{"message":"Too many failed authentication attempts. Try again later.","code":-32029,"data":{"code":"TOO_MANY_REQUESTS","httpStatus":429,"path":"image.getInfinite","rateLimit":{"retryAfterSeconds":121,"retryAt":"2026-12-10T15:33:00.999Z"}}}}}`
	if w.Code != http.StatusTooManyRequests || w.Body.String() != trpcBody || w.Header().Get("Retry-After") != "121" {
		t.Fatalf("tRPC: %d %s (Retry-After %q)\nwant 429 %s", w.Code, w.Body.String(), w.Header().Get("Retry-After"), trpcBody)
	}

	w = httptest.NewRecorder()
	if !s.writeKeyThrottled(w, throttleReq(V1ImagesPath, "Bearer k"), ref, now) {
		t.Fatal("REST not written")
	}
	const restBody = `{"error":"Too many failed authentication attempts. Try again later.","message":"Too many failed authentication attempts. Try again later.","code":"TOO_MANY_REQUESTS","rateLimit":{"retryAfterSeconds":121,"retryAt":"2026-12-10T15:33:00.999Z"}}`
	if w.Code != http.StatusTooManyRequests || w.Body.String() != restBody || w.Header().Get("Retry-After") != "121" ||
		w.Header().Get("Cache-Control") != "no-store, max-age=0" || w.Header().Get("Content-Type") != "application/json; charset=utf-8" {
		t.Fatalf("REST: %d %s %v\nwant 429 %s", w.Code, w.Body.String(), w.Header(), restBody)
	}

	w = httptest.NewRecorder()
	if s.writeKeyThrottled(w, throttleReq("/api/trpc/"+ProcedureInfinite+"?batch=1&input=%7B%7D", "Bearer k"), ref, now) || w.Code != http.StatusOK || w.Body.Len() != 0 {
		t.Fatalf("batched tRPC written: %d %s", w.Code, w.Body.String())
	}
}

// A hand-back to the app marks the request (the app's lookup counts its failed key, so this service
// records none); the hand-back-off 503, which the app never sees, does not.
func TestHandBackMarksTheThrottledRequest(t *testing.T) {
	for _, off := range []bool{false, true} {
		s, kt := throttledServer(t, auth.ThrottleShadow)
		s.EvalMode = false
		fb := evalUpstreams(s)
		if off {
			s.HandBackOff = map[string]bool{EndpointV1Images: true}
		}
		req := throttleReq(V1ImagesPath, "Bearer plainapikey")
		ctx, tr := kt.Begin(req.Context(), req)
		if tr == nil {
			t.Fatal("no throttle state")
		}
		w := httptest.NewRecorder()
		s.handBack(fb, w, req.WithContext(ctx), EndpointV1Images, fallback.New("v1-images-off"))
		if proxied := fb.calls == 1; tr.HandedBack() != proxied || proxied == off {
			t.Fatalf("hand-back off %v: proxied %v, marked %v; want marked exactly when proxied", off, proxied, tr.HandedBack())
		}
	}
}
