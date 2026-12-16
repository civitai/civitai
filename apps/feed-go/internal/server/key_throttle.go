package server

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The failed-API-key-authentication throttle (auth/keythrottle.go) on the public listener. The app
// refuses a throttled source's API-key request before any route or lookup runs (withApiMetrics for the
// REST wrappers, createContext for tRPC); here the same happens in front of every public route:
//
//   - withKeyThrottle decides each routed public request once (auth.KeyThrottle.Begin: one read of the
//     cooldowns), before the route. Under enforce, a request whose source is in cooldown is answered
//     here with the app's 429 (writeKeyThrottled), its key never read. A batched tRPC call is not
//     written here: it goes on with its decision on the context, and the lookup refuses it
//     (auth.ThrottleFallbackReason), so it is handed back and the app refuses it from the same cooldown.
//   - Every API-key lookup reads the decision (auth.APIKeys' readPrincipalUnmarked), and notes a key the
//     primary has no row for. After the route, the request's failure is recorded here
//     (auth.ThrottleRequest.Finish) unless it was handed back to the app (handBack marks it), whose own
//     lookup records it: one count per failure, by the service that answered.

// withKeyThrottle is the throttle in front of mux's routes (PublicMux). A path mux does not route
// passes untouched, as does every request with s.KeyThrottle nil.
func (s *Server) withKeyThrottle(mux *http.ServeMux) http.Handler {
	if s.KeyThrottle == nil {
		return mux
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The batch route's pattern takes every one-segment /api/trpc/ path, but only a batch path is a
		// route (any other is its 404, as before it existed): the same here.
		if _, pattern := mux.Handler(r); pattern == "" || (pattern == trpcBatchPattern && !isBatchPath(r.URL.Path)) {
			mux.ServeHTTP(w, r)
			return
		}
		ctx, tr := s.KeyThrottle.Begin(r.Context(), r)
		if tr == nil {
			mux.ServeHTTP(w, r)
			return
		}
		r = r.WithContext(ctx)
		if ref := tr.Refusal(); ref != nil && s.writeKeyThrottled(w, r, ref, time.Now()) {
			return
		}
		mux.ServeHTTP(w, r)
		tr.Finish(ctx)
	})
}

// trpcPathPrefix is the public tRPC routes' prefix (publicRoutes): the rest of the path is the call's
// procedure.
const trpcPathPrefix = "/api/trpc/"

// writeKeyThrottled writes the app's refusal of a throttled source's API-key request and reports
// whether it did (not for a batched tRPC call, which the lookup refuses and the app answers):
//
//   - tRPC (createContext's throwRateLimited): TOO_MANY_REQUESTS, 429, the message, and errorFormatter's
//     `data.rateLimit` (rateLimitMetaFor), in the request's write format (trpc.WriteAppError), with the
//     route's Retry-After (retryAfterHeader: the one call's retry time);
//   - REST (refuseThrottledApiKeyRequest's sendRestRateLimited): 429, Retry-After, noStore's
//     Cache-Control and the rest-error body with its `rateLimit`.
//
// Plus X-Feed-Go-Served: go.
func (s *Server) writeKeyThrottled(w http.ResponseWriter, r *http.Request, ref *auth.ThrottleRefusal, now time.Time) bool {
	secs := ref.RetryAfterSeconds
	if procedure, ok := strings.CutPrefix(r.URL.Path, trpcPathPrefix); ok {
		if _, batched := r.URL.Query()["batch"]; batched {
			return false
		}
		h := w.Header()
		h.Set("Retry-After", strconv.FormatInt(secs, 10))
		h.Set(ServedByHeader, ServedByGo)
		trpc.WriteAppError(w, procedure, &trpc.Error{
			Code: "TOO_MANY_REQUESTS", HTTPStatus: http.StatusTooManyRequests, Message: auth.APIKeyAuthThrottledMessage,
			RateLimit: trpc.RateLimitMetaFor(secs, now),
		}, s.WriteDevalue && trpc.CanDecodeDevalueResponse(r.Header))
		return true
	}
	body := restRateLimitedBody(auth.APIKeyAuthThrottledMessage, secs, now)
	h := w.Header()
	h.Set("Retry-After", strconv.FormatInt(secs, 10))
	h.Set("Cache-Control", restNoStore)
	h.Set("Content-Type", v1models.JSONContentType)
	h.Set("Content-Length", strconv.Itoa(len(body)))
	h.Set(ServedByHeader, ServedByGo)
	w.WriteHeader(http.StatusTooManyRequests)
	_, _ = w.Write(body) //nolint:gosec // G705: a constant JSON body under application/json, not reflected input
	return true
}
