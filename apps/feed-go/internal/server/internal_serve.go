package server

// The internal serve endpoints: a caller inside the Node app posts the request it would otherwise
// answer itself (the shadow sample's body, ShadowRequest: the raw input, the forwarded headers, a REST
// route's path) and this service answers it, or says why it does not. Two families share this file's
// one body (internalServe): the SSR serve endpoint (ssr_serve.go, mode ModeSSR) and the node-proxy
// endpoints (node_proxy.go, mode ModeNodeProxy). What they share, and what no route of either may
// change:
//
//   - only POST (a 405 otherwise); a body that is not a ShadowRequest, past the route's bound, or that
//     the route cannot rebuild into a request is a 400 (`bad_request`);
//   - the compute runs inside a serve slot from the public routes' one pool (MaxInFlight: a full pod
//     is the `bulkhead` hand-back), under the route's budget, its panic counted under the mode;
//   - an answer carries X-Feed-Go-Served: go;
//   - anything this service does not answer (a fallback, a compute error, a full pod, the caller gone)
//     is a 204 carrying X-Feed-Go-Served: node and the fallback reason in X-Feed-Go-Handback-Reason
//     (HandbackReasonError for a compute error). 🔴 Nothing is ever proxied: no route here has an
//     upstream, so a request the caller sent cannot come back to it through this service.
//
// Counted under the route's mode on feed_go_requests_total, feed_go_fallback_total,
// feed_go_request_duration_seconds and feed_go_errors_total (ErrorModes); never under `serve`, so the
// public routes' figures count public traffic alone.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
)

// internalServeRoute is one internal serve endpoint.
type internalServeRoute struct {
	endpoint string
	// mode is the `mode` label and the panic counter's `where` (ModeSSR, ModeNodeProxy).
	mode string
	// maxBody bounds the request body.
	maxBody int
	// build rebuilds the request the body describes; an error is the caller's (a 400).
	build func(context.Context, ShadowRequest) (*http.Request, error)
	// compute answers the rebuilt request inside a serve slot, or says why it does not.
	compute func(*http.Request) (*computed, error)
	// write writes a computed answer (r: the rebuilt request).
	write func(w http.ResponseWriter, r *http.Request, c *computed)
	// fixed writes the fixed answer err carries when the route answers it (the public route's own
	// decision) and reports whether it did; nil: the route answers none, every one is handed back.
	fixed func(w http.ResponseWriter, r *http.Request, err error) (nodeanswer.Answer, bool)
}

// errInternalServeBodyTooLarge: a body past the route's maxBody (a 400).
var errInternalServeBodyTooLarge = errors.New("internal serve: body too large")

// internalServe is every internal serve endpoint (see the file comment), under its profile labels.
func (s *Server) internalServe(w http.ResponseWriter, r *http.Request, rt internalServeRoute) {
	withProfileLabels(r.Context(), rt.endpoint, rt.mode, func(ctx context.Context) {
		s.internalServeLabelled(w, r.WithContext(ctx), rt)
	})
}

func (s *Server) internalServeLabelled(w http.ResponseWriter, r *http.Request, rt internalServeRoute) {
	endpoint, mode := rt.endpoint, rt.mode
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	start := time.Now()
	ctx, span := s.startSpan(r.Context(), r.Header, mode, endpoint)
	defer span.End()
	body, err := io.ReadAll(io.LimitReader(r.Body, int64(rt.maxBody)+1))
	// The shadow sample's body (ShadowRequest): the fields the route's build reads; Node's answer is
	// never sent here, and any other field is ignored.
	var req ShadowRequest
	if err == nil && len(body) > rt.maxBody {
		err = errInternalServeBodyTooLarge
	}
	if err == nil {
		err = json.Unmarshal(body, &req)
	}
	var built *http.Request
	if err == nil {
		// ctx carries the request's span and its cancellation: when the caller gives up, the compute is
		// the `canceled` fallback.
		built, err = rt.build(ctx, req)
	}
	if err != nil {
		setOutcome(span, "bad_request")
		s.Metrics.Requests.WithLabelValues(endpoint, mode, "bad_request").Inc()
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	c, err := rt.compute(built)
	if err == nil {
		served := servedOutcome(c)
		rt.write(w, built, c)
		c.release() // written; the payload is never read again
		setOutcome(span, served)
		s.Metrics.Requests.WithLabelValues(endpoint, mode, served).Inc()
		tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, mode, served), time.Since(start).Seconds())
		return
	}
	if rt.fixed != nil {
		if a, ok := rt.fixed(w, built, err); ok {
			setOutcome(span, OutcomeFixedAnswer)
			if span.IsRecording() {
				span.SetAttributes(attrFixedAnswer.String(string(a.Kind)), attrReason.String(fallback.Reason(err)))
			}
			s.Metrics.Requests.WithLabelValues(endpoint, mode, OutcomeFixedAnswer).Inc()
			tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, mode, OutcomeFixedAnswer), time.Since(start).Seconds())
			return
		}
	}
	outcome := "fallback"
	reason := fallback.Reason(err)
	if reason == "" {
		outcome, reason = "error", HandbackReasonError
		s.noteError(ctx, slog.LevelWarn, mode+" serve failed; handed back", mode, endpoint, err)
	} else {
		s.noteFallback(ctx, mode, endpoint, err)
	}
	setOutcome(span, outcome)
	s.Metrics.Requests.WithLabelValues(endpoint, mode, outcome).Inc()
	s.Metrics.Fallbacks.WithLabelValues(endpoint, mode, reason).Inc()
	tracing.Observe(ctx, s.Metrics.Duration.WithLabelValues(endpoint, mode, outcome), time.Since(start).Seconds())
	w.Header().Set(ServedByHeader, ServedByNode)
	w.Header().Set(HandbackReasonHeader, reason)
	w.WriteHeader(http.StatusNoContent)
}

// servedOutcome is the feed_go_requests_total outcome of a computed answer, as the public routes count
// it: not_found for the `[id]` 404 (c.absent), served_empty for an answer that loaded nothing,
// served_cached for a cached body read as Node read it, else served.
func servedOutcome(c *computed) string {
	switch {
	case c.absent:
		return OutcomeNotFound
	case c.trivial:
		return "served_empty"
	case c.cached:
		return "served_cached"
	}
	return "served"
}

// writeInternalTRPC writes a tRPC procedure's computed answer on an internal serve endpoint: a 200
// carrying ServedByGo and the superjson envelope (`{json, meta}`) of the procedure's result, as the
// shadow comparison computes it. The caller decodes it; it is not the tRPC response envelope, and no
// cache header is written (the caller's own route decides its response).
func writeInternalTRPC(w http.ResponseWriter, _ *http.Request, c *computed) {
	w.Header().Set(ServedByHeader, ServedByGo)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(c.payload) //nolint:gosec // G705: a computed superjson envelope under application/json, not reflected input
}
