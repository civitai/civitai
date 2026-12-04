package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED (Server.TRPCHandBackNestedUndefined) reaches every tRPC route
// through parseTRPCInput. An input whose nested superjson `undefined` annotation lies over a value that
// is not null (`excludedTagIds.1` over 2): off (the default), the route reads it as it reads the same
// input without the annotation (its control's answer); on, it is the `input-envelope` hand-back, safe
// detail `annotation`, with FEED_GO_TRPC_ANSWER_MALFORMED on too (the app does not certainly refuse it,
// so it is never answered here).
func TestNestedUndefinedSwitchOnEveryTRPCRoute(t *testing.T) {
	ctx := context.Background()
	const (
		nested  = `{"json":{"excludedTagIds":[1,2]},"meta":{"values":{"excludedTagIds.1":["undefined"]}}}`
		control = `{"json":{"excludedTagIds":[1,2]}}`
	)
	routes := []struct {
		procedure string
		prepare   func(*Server, *http.Request) error
		// controlReason is the reason prepare answers the control with ("": none).
		controlReason string
	}{
		{Procedure, func(s *Server, r *http.Request) error { _, _, err := s.prepareViewer(ctx, r); return err }, "verified-bot"},
		{ProcedureInfinite, func(s *Server, r *http.Request) error { _, _, _, err := s.prepareInfiniteViewer(ctx, r); return err }, ""},
		{ProcedureModelGetAll, func(s *Server, r *http.Request) error { _, _, err := s.prepareModelGetAllViewer(ctx, r); return err }, "verified-bot"},
	}
	request := func(procedure, input string) *http.Request {
		r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/trpc/"+procedure+"?input="+url.QueryEscape(input), nil)
		r.Header.Set(verifiedBotHeader, "googlebot")
		r.Header.Set("Origin", "https://site.example")
		return r
	}
	server := func(on bool) *Server {
		return &Server{
			Resolver: &auth.Resolver{}, Infinite: &feed.InfiniteDeps{}, Models: &modelfeed.Deps{},
			AllowedOrigins: allowed, TRPCAnswerMalformed: true, TRPCHandBackNestedUndefined: on,
		}
	}
	for _, rt := range routes {
		// The control, either way: the route's own next step.
		for _, on := range []bool{false, true} {
			err := rt.prepare(server(on), request(rt.procedure, control))
			if got := fallback.Reason(err); got != rt.controlReason || (rt.controlReason == "" && err != nil) {
				t.Errorf("%s control, switch %v: %q (%v), want %q", rt.procedure, on, got, err, rt.controlReason)
			}
		}
		// Off: read as the control is.
		err := rt.prepare(server(false), request(rt.procedure, nested))
		if got := fallback.Reason(err); got != rt.controlReason || (rt.controlReason == "" && err != nil) {
			t.Errorf("%s off: %q (%v), want the control's %q", rt.procedure, got, err, rt.controlReason)
		}
		// On: the input-envelope hand-back, never a fixed answer.
		err = rt.prepare(server(true), request(rt.procedure, nested))
		if fallback.Reason(err) != "input-envelope" || fallback.SafeDetail(err) != "annotation" {
			t.Errorf("%s on: %q / %q (%v), want input-envelope / annotation", rt.procedure, fallback.Reason(err), fallback.SafeDetail(err), err)
		}
		if _, answered := nodeanswer.From(err); answered {
			t.Errorf("%s on: marked with a fixed answer, want the plain hand-back", rt.procedure)
		}
	}
}

// parseTRPCInput passes the server's switch to trpc.ParseInput (homeBlock.getHomeBlock,
// model.getResourceSelect and the shadow-only model.getAssociatedResourcesCardData read their input through it
// too; this test pins the option, not that set of callers).
func TestParseTRPCInputCarriesTheSwitch(t *testing.T) {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/x?input="+
		url.QueryEscape(`{"json":{"a":{"b":5}},"meta":{"values":{"a.b":["undefined"]}}}`), nil)
	if m, err := (&Server{}).parseTRPCInput(r); err != nil || m == nil {
		t.Errorf("off: %v, %v; want the input read", m, err)
	}
	if _, err := (&Server{TRPCHandBackNestedUndefined: true}).parseTRPCInput(r); err == nil {
		t.Error("on: read, want refused")
	}
}
