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

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
)

// SSRServePathPrefix is the internal route of the SSR serve endpoint: `<prefix><procedure>`.
const SSRServePathPrefix = "/internal/serve/"

// ModeSSR is the `mode` label of an SSR serve request on feed_go_requests_total,
// feed_go_fallback_total, feed_go_request_duration_seconds and feed_go_errors_total.
const ModeSSR = "ssr"

// maxSSRServeBody bounds an SSR serve body: an input and a few headers, never a response.
const maxSSRServeBody = 1 << 20

// ssrComputeFn answers one SSR serve request's body, or returns why it does not.
type ssrComputeFn func(ctx context.Context, req ShadowRequest) (*computed, error)

// SSRServeInfiniteHandler is `POST /internal/serve/image.getInfinite`. A served answer is a 200
// carrying ServedByGo and the superjson envelope (`{json, meta}`) of the procedure's result, as the
// shadow comparison computes it; anything else this service does not answer (a fallback, a compute error, a full pod) is a 204 carrying ServedByNode and the fallback reason in
// HandbackReasonHeader (HandbackReasonError for a compute error). A malformed body is a 400, any
// method but POST a 405. Nothing is proxied.
func (s *Server) SSRServeInfiniteHandler(w http.ResponseWriter, r *http.Request) {
	withProfileLabels(r.Context(), EndpointInfinite, ModeSSR, func(ctx context.Context) {
		s.ssrServe(w, r.WithContext(ctx), EndpointInfinite, s.ssrCompute)
	})
}

// SSRServeUserCreatorHandler is `POST /internal/serve/user.getCreator` (DESIGN.md §26.5): the same
// request, answers and status codes as SSRServeInfiniteHandler, computed by ssrComputeUserCreator.
func (s *Server) SSRServeUserCreatorHandler(w http.ResponseWriter, r *http.Request) {
	withProfileLabels(r.Context(), EndpointUserCreator, ModeSSR, func(ctx context.Context) {
		s.ssrServe(w, r.WithContext(ctx), EndpointUserCreator, s.ssrComputeUserCreator)
	})
}

// ssrServe is an SSR serve handler under its profile labels: endpoint's request, answered by compute.
func (s *Server) ssrServe(w http.ResponseWriter, r *http.Request, endpoint string, compute ssrComputeFn) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	start := time.Now()
	ctx, span := s.startSpan(r.Context(), r.Header, ModeSSR, endpoint)
	defer span.End()
	body, err := io.ReadAll(io.LimitReader(r.Body, maxSSRServeBody+1))
	// The shadow sample's body (ShadowRequest), its `input` and `headers` read; Node's answer is not
	// sent, and any other field is ignored.
	var req ShadowRequest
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
	c, err := compute(ctx, req)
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

// ssrCompute is the answer to one SSR serve request, or why there is none: the shadow sample's
// synthetic request (SyntheticInfiniteRequest: its credential the sampler's placeholder, so an API
// credential stays the `bearer-token` fallback; its verified-crawler header the app's own decision)
// computed by computeInfinite inside a serve slot under the request budget. The slot is the public
// routes' (MaxInFlight): this endpoint reads the same replica pool, so a full pod is the `bulkhead`
// fallback here too. ctx is the caller's request: when it gives up, the compute is the `canceled`
// fallback.
func (s *Server) ssrCompute(ctx context.Context, req ShadowRequest) (*computed, error) {
	r, err := SyntheticInfiniteRequest(ctx, ShadowRequest{Input: req.Input, Headers: req.Headers})
	if err != nil {
		return nil, err
	}
	fn := s.computeInfinite
	if s.computeInfiniteFn != nil {
		fn = s.computeInfiniteFn
	}
	// The request budget, never NodeParityBudget: the caller bounds its own wait well below it, and a
	// computation it stopped waiting for is cancelled with its request.
	return s.computeInSlot(r, EndpointInfinite, ModeSSR, s.budget(), fn)
}

// errUserCreatorSSROff is the `user-creator-ssr-off` hand-back: the SSR serve endpoint with
// FEED_GO_USER_CREATOR_SERVE_SSR off.
var errUserCreatorSSROff = fallback.New("user-creator-ssr-off")

// ssrComputeUserCreator answers a page's `user.getCreator` prefetch: the shadow-shaped body rebuilt
// into the tRPC request (syntheticTRPCRequest) and computed by computeUserCreatorFor in SSR mode, in a
// serve slot under the request budget. Off (UserCreatorServeSSR), the `user-creator-ssr-off` hand-back
// once the body is parsed, before the request is rebuilt, any store is read or a slot taken.
func (s *Server) ssrComputeUserCreator(ctx context.Context, req ShadowRequest) (*computed, error) {
	if !s.UserCreatorServeSSR {
		return nil, errUserCreatorSSROff
	}
	r, err := syntheticTRPCRequest(ctx, ShadowRequest{Input: req.Input, Headers: req.Headers}, ProcedureUserCreator)
	if err != nil {
		return nil, err
	}
	fn := func(ctx context.Context, r *http.Request) (*computed, error) {
		return s.computeUserCreatorFor(ctx, r, true)
	}
	if s.computeUserCreatorFn != nil {
		fn = s.computeUserCreatorFn
	}
	return s.computeInSlot(r, EndpointUserCreator, ModeSSR, s.budget(), fn)
}
