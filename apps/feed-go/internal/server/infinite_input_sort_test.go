package server

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// FEED_GO_INFINITE_ANSWER_INPUT_SORT: an image.getInfinite `sort` outside ImageSort gets the input
// schema's 400 BAD_REQUEST (this service's message) once the viewer resolves, written with the fixed
// tRPC headers and never proxied. A session not decided here, a sort ImageSort holds (Random outside a
// collection, answered later by the app), or the switch off is the input-sort hand-back.
func TestInfiniteInputSortAnswered(t *testing.T) {
	rt := malformedRoute{EndpointInfinite, ProcedureInfinite, func(s *Server, w http.ResponseWriter, r *http.Request) { s.ServeInfiniteHTTP(w, r) }}
	headers := map[string]string{"Origin": "https://site.example", "Cookie": auth.SessionCookieBase + "=x"}
	target := func(sort string) string {
		return "/api/trpc/" + ProcedureInfinite + "?input=" + url.QueryEscape(`{"json":{"sort":`+sort+`}}`)
	}
	for _, c := range []struct {
		name, sort string
		on         bool
		user       *auth.SessionUser
		resolve    error
		answer     bool
	}{
		{"an escaped name, a resolved viewer", `"Most%20Reactions"`, true, &auth.SessionUser{ID: 5}, nil, true},
		{"not a string, signed out", `5`, true, nil, nil, true},
		{"a session not decided here", `"Nope"`, true, nil, fallback.New("session-cache-miss"), false},
		{"Hot, declared ahead of the app's enum, a resolved viewer", `"Hot"`, true, &auth.SessionUser{ID: 5}, nil, false},
		{"Random outside a collection", `"Random"`, true, &auth.SessionUser{ID: 5}, nil, false},
		{"switch off", `"Most%20Reactions"`, false, &auth.SessionUser{ID: 5}, nil, false},
	} {
		reg := prometheus.NewRegistry()
		up := &proxyRecorder{}
		s := malformedServer(reg, false, up)
		s.InfiniteAnswerInputSort = c.on
		s.Resolver = &auth.Resolver{}
		r := methodRequest(http.MethodGet, target(c.sort), nil, headers)
		r = r.WithContext(auth.WithResolved(r.Context(), c.user, c.resolve))
		w := httptest.NewRecorder()
		rt.serve(s, w, r)
		if c.answer {
			checkFixed(t, c.name, reg, rt, w, up, 400, trpcErrorBody(InputSortMessage, -32600, "BAD_REQUEST", 400, ProcedureInfinite))
		} else {
			checkHandedBack(t, c.name, reg, rt, w, up, "input-sort")
		}
	}
}
