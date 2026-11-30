package server

// The SSR serve endpoint (DESIGN.md §14.12): a page's getServerSideProps in the Node app asks this
// service for the `image.getInfinite` page it would otherwise compute in-process
// (`ssg.image.getInfinite.prefetchInfinite`), and seeds its dehydrated state with the answer.
//
// It is the shadow sample's request, answered rather than compared: the same body shape the Node
// sampler posts (the raw `input` and the forwarded headers: the session cookies only, host, region,
// the verified-crawler header the app decided), rebuilt into the same synthetic request
// (SyntheticInfiniteRequest), and computed by the same compute the public route runs
// (computeInfinite, with every image.getInfinite port switch). What it does not run is the public
// route's browser policy: the origin check, the region block and the crawler user-agent hand-back
// belong to the app's /api/trpc route, which a page's in-process call never passes through either.
//
// The answer is never a hand-back proxied to the Node app: a request this service does not answer is
// told so (ServedByNode and the fallback reason) and the caller runs its own resolver, so a failure
// here costs the caller one round trip and never a second computation in another pool.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
)

// SSRServePathPrefix is the internal route of the SSR serve endpoint: `<prefix><procedure>`.
const SSRServePathPrefix = "/internal/serve/"

// ModeSSR is the `mode` label of an SSR serve request on feed_go_requests_total,
// feed_go_fallback_total, feed_go_request_duration_seconds and feed_go_errors_total.
const ModeSSR = "ssr"

// SSRServeRequest is what the Node app posts from a page's getServerSideProps: the shadow sample's
// input and headers (ShadowRequest), without Node's answer.
type SSRServeRequest struct {
	// Input is the raw tRPC `input` (the superjson envelope the web client would send).
	Input string `json:"input"`
	// Headers are the request headers the answer depends on, as in ShadowRequest.
	Headers map[string]string `json:"headers"`
}

// maxSSRServeBody bounds an SSR serve body: an input and a few headers, never a response.
const maxSSRServeBody = 1 << 20

// errSSRServeOff is the `ssr-serve-off` hand-back: the endpoint with SSRServeInfinite off.
var errSSRServeOff = fallback.New("ssr-serve-off")

// SSRServeInfiniteHandler is `POST /internal/serve/image.getInfinite`. A served answer is a 200
// carrying ServedByGo and the superjson envelope (`{json, meta}`) of the procedure's result, as the
// shadow comparison computes it; anything else this service does not answer (SSRServeInfinite off, a
// fallback, a compute error, a full pod) is a 204 carrying ServedByNode and the fallback reason in
// HandbackReasonHeader (HandbackReasonError for a compute error). A malformed body is a 400, any
// method but POST a 405. Nothing is proxied.
func (s *Server) SSRServeInfiniteHandler(w http.ResponseWriter, r *http.Request) {
	withProfileLabels(r.Context(), EndpointInfinite, ModeSSR, func(ctx context.Context) {
		s.ssrServe(w, r.WithContext(ctx))
	})
}

// ssrServe is SSRServeInfiniteHandler under its profile labels.
func (s *Server) ssrServe(w http.ResponseWriter, r *http.Request) {
	const endpoint = EndpointInfinite
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	start := time.Now()
	ctx, span := s.startSpan(r.Context(), r.Header, ModeSSR, endpoint)
	defer span.End()
	body, err := io.ReadAll(io.LimitReader(r.Body, maxSSRServeBody+1))
	var req SSRServeRequest
	if err == nil && len(body) > maxSSRServeBody {
		err = errSSRServeBodyTooLarge
	}
	if err == nil {
		err = json.Unmarshal(body, &req)
	}
	if err != nil {
		setOutcome(span, "bad_request")
		s.Metrics.Requests.WithLabelValues(endpoint, ModeSSR, "bad_request").Inc()
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	c, err := s.ssrCompute(ctx, req)
	if err == nil {
		served := "served"
		if c.trivial {
			served = "served_empty"
		}
		w.Header().Set(ServedByHeader, ServedByGo)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(c.payload)
		c.release() // written; the payload is never read again
		setOutcome(span, served)
		s.Metrics.Requests.WithLabelValues(endpoint, ModeSSR, served).Inc()
		tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, ModeSSR, served), time.Since(start).Seconds())
		return
	}
	outcome := "fallback"
	reason := fallback.Reason(err)
	if reason == "" {
		outcome, reason = "error", HandbackReasonError
		s.noteError(ctx, slog.LevelWarn, "ssr serve failed; handed back", ModeSSR, endpoint, err)
	} else {
		s.noteFallback(ctx, ModeSSR, endpoint, err)
	}
	setOutcome(span, outcome)
	s.Metrics.Requests.WithLabelValues(endpoint, ModeSSR, outcome).Inc()
	s.Metrics.Fallbacks.WithLabelValues(endpoint, ModeSSR, reason).Inc()
	tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, ModeSSR, outcome), time.Since(start).Seconds())
	w.Header().Set(ServedByHeader, ServedByNode)
	w.Header().Set(HandbackReasonHeader, reason)
	w.WriteHeader(http.StatusNoContent)
}

// errSSRServeBodyTooLarge: a body past maxSSRServeBody (a 400).
var errSSRServeBodyTooLarge = errors.New("ssr serve: body too large")

// ssrCompute is the answer to one SSR serve request, or why there is none: errSSRServeOff with the
// switch off; otherwise the shadow sample's synthetic request (its credential the sampler's
// placeholder: an API credential stays the `bearer-token` fallback; its verified-crawler header the
// app's own decision) computed by computeInfinite inside a serve slot under the request budget. The
// slot is the public routes' (MaxInFlight): this endpoint reads the same replica pool, so a full pod
// is the `bulkhead` fallback here too. ctx is the caller's request: when it gives up, the compute is
// the `canceled` fallback.
func (s *Server) ssrCompute(ctx context.Context, req SSRServeRequest) (*computed, error) {
	if !s.SSRServeInfinite {
		return nil, errSSRServeOff
	}
	r, err := SyntheticInfiniteRequest(auth.WithRedactedCredentials(ctx), ShadowRequest{Input: req.Input, Headers: req.Headers})
	if err != nil {
		return nil, err
	}
	fn := s.computeInfinite
	if s.computeInfiniteFn != nil {
		fn = s.computeInfiniteFn
	}
	// The request budget, never NodeParityBudget: the caller bounds its own wait well below it, and a
	// computation it stopped waiting for is cancelled with its request.
	return s.computeInSlot(r, EndpointInfinite, s.budget(), fn)
}
