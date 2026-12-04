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
)

// Every route reading a tRPC input hands the app the inputs the app answers 400 (an absent or empty
// `input`, an object without an exact `json` key, null, `{"json":null}`) as an `input-envelope`
// fallback, so the app answers them; and the same route still reads a well-formed envelope (the
// positive control: each falls through to its own next step).
func TestEveryTRPCRouteHandsBackTheEnvelopesTheAppRefuses(t *testing.T) {
	s := &Server{
		Resolver:   &auth.Resolver{},
		Infinite:   &feed.InfiniteDeps{},
		Models:     &modelfeed.Deps{},
		Associated: &modelfeed.AssocDeps{},
	}
	ctx := context.Background()
	routes := []struct {
		procedure string
		prepare   func(*http.Request) error
		// control is a well-formed input and the reason prepare then answers ("": none).
		control, controlReason string
	}{
		{Procedure, func(r *http.Request) error { _, _, err := s.prepareViewer(ctx, r); return err },
			`{"json":{}}`, "verified-bot"},
		{ProcedureInfinite, func(r *http.Request) error { _, _, _, err := s.prepareInfiniteViewer(ctx, r); return err },
			`{"json":{}}`, ""},
		{ProcedureModelGetAll, func(r *http.Request) error { _, _, err := s.prepareModelGetAllViewer(ctx, r); return err },
			`{"json":{}}`, "verified-bot"},
		{ProcedureAssociated, func(r *http.Request) error { _, _, err := s.prepareAssociated(ctx, r); return err },
			assocInput, "verified-bot"},
	}
	request := func(procedure, query string) *http.Request {
		r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/trpc/"+procedure+query, nil)
		r.Header.Set(verifiedBotHeader, "googlebot")
		return r
	}
	refused := []string{
		"",         // no `input` at all
		"?input=",  // an empty one
		"?other=1", // another parameter only
		"?input=" + url.QueryEscape(`{"limit":2}`),
		"?input=" + url.QueryEscape(`{"JSON":{}}`),
		"?input=" + url.QueryEscape(`{}`),
		"?input=" + url.QueryEscape(`null`),
		"?input=" + url.QueryEscape(`{"json":null}`),
	}
	for _, rt := range routes {
		for _, q := range refused {
			if got := fallback.Reason(rt.prepare(request(rt.procedure, q))); got != "input-envelope" {
				t.Errorf("%s%s: fallback %q, want input-envelope", rt.procedure, q, got)
			}
		}
		err := rt.prepare(request(rt.procedure, "?input="+url.QueryEscape(rt.control)))
		if got := fallback.Reason(err); got != rt.controlReason || (rt.controlReason == "" && err != nil) {
			t.Errorf("%s control %s: %q (%v), want %q", rt.procedure, rt.control, got, err, rt.controlReason)
		}
	}
}
