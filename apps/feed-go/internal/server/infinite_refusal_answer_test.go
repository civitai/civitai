package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"go.opentelemetry.io/otel/trace"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// image.getInfinite's feed refusal (FEED_GO_INFINITE_ANSWER_FEED_REFUSED) and user-not-found
// (FEED_GO_INFINITE_SERVE_USERNAME_MISS) answers are written as the app's tRPC error envelope, each
// only behind its own switch (the other one on is not enough), and only on image.getInfinite.
func TestInfiniteRefusalAnswersWritten(t *testing.T) {
	const deep = "This feed cannot be paged this far; narrow the filters"
	refused := nodeanswer.Wrap(fallback.New("feed-offset>20000"), nodeanswer.Answer{Kind: nodeanswer.InfiniteFeedRefused,
		Status: http.StatusBadRequest, TRPCCode: "BAD_REQUEST", TRPCMessage: deep})
	notFound := nodeanswer.Wrap(fallback.New("username-miss"), nodeanswer.Answer{Kind: nodeanswer.InfiniteUserNotFound,
		Status: http.StatusNotFound, TRPCCode: "NOT_FOUND", TRPCMessage: "User not found"})
	for _, c := range []struct {
		name          string
		err           error
		on, otherOnly func(*Server)
		status        int
		body          string
	}{
		{"feed refused", refused, func(s *Server) { s.InfiniteAnswerFeedRefused = true }, func(s *Server) { s.InfiniteServeUsernameMiss, s.InfiniteAnswerInputSort = true, true },
			400, trpcErrorBody(deep, -32600, "BAD_REQUEST", 400, ProcedureInfinite)},
		{"user not found", notFound, func(s *Server) { s.InfiniteServeUsernameMiss = true }, func(s *Server) { s.InfiniteAnswerFeedRefused, s.InfiniteAnswerInputSort = true, true },
			404, trpcErrorBody("User not found", -32004, "NOT_FOUND", 404, ProcedureInfinite)},
	} {
		write := func(set func(*Server), endpoint string) (*httptest.ResponseRecorder, bool) {
			s := &Server{Metrics: NewMetrics(prometheus.NewRegistry()), Infinite: &feed.InfiniteDeps{}}
			set(s)
			w := httptest.NewRecorder()
			ok := s.answerTRPCFixed(context.Background(), trace.SpanFromContext(context.Background()), time.Now(), w, endpoint, ProcedureInfinite, false, c.err)
			return w, ok
		}
		w, ok := write(c.on, EndpointInfinite)
		if !ok || w.Code != c.status || w.Body.String() != c.body {
			t.Errorf("%s on: written %v code %d body %s; want %d %s", c.name, ok, w.Code, w.Body.String(), c.status, c.body)
		}
		if w.Header().Get(ServedByHeader) != ServedByGo {
			t.Errorf("%s: not marked served by go", c.name)
		}
		if _, ok := write(c.otherOnly, EndpointInfinite); ok {
			t.Errorf("%s: written with only the other switches on", c.name)
		}
		if _, ok := write(c.on, EndpointAsPosts); ok {
			t.Errorf("%s: written on another route", c.name)
		}
	}
}
