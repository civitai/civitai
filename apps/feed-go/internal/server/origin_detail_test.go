package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// Every `origin` hand-back names its branch in the safe detail, so what is left after the app's 401
// is written (TRPCAnswerOrigin) can be split by shape. Only `no-credential` carries the TRPCOrigin 401;
// a session cookie alone carries the TRPCMalformed one (FEED_GO_TRPC_ANSWER_MALFORMED).
func TestErrOriginForNamesTheBranch(t *testing.T) {
	const path = "/api/trpc/image.getImagesAsPostsInfinite?input=%7B%22json%22%3A%7B%7D%7D"
	allowed := map[string]bool{"civitai.example.test": true}
	for _, c := range []struct {
		name    string
		allowed map[string]bool
		method  string
		target  string
		headers map[string]string
		want    string
		decided bool
	}{
		{"no credential, foreign origin", allowed, http.MethodGet, path, map[string]string{"Origin": "https://foreign.example.test"}, "no-credential", true},
		{"no credential, no origin", allowed, http.MethodGet, path, nil, "no-credential", true},
		{"no allow-list", nil, http.MethodGet, path, nil, "no-allowlist", false},
		{"a POST", allowed, http.MethodPost, path, nil, "method", false},
		{"a batch", allowed, http.MethodGet, path + "&batch=1", nil, "batch", false},
		{"a session cookie", allowed, http.MethodGet, path, map[string]string{"Cookie": "a=b; " + auth.SessionCookieBase + "=x"}, "credential-cookie", false},
		{"a query token", allowed, http.MethodGet, path + "&token=k", nil, "credential-token", false},
		{"an Authorization header", allowed, http.MethodGet, path, map[string]string{"Authorization": "Bearer k"}, "credential-authorization", false},
		{"a cookie beside a query token", allowed, http.MethodGet, path + "&token=k", map[string]string{"Cookie": auth.SessionCookieBase + "=x"}, "credential-cookie", false},
		{"a Referer Go reads otherwise", allowed, http.MethodGet, path, map[string]string{"Referer": "https://site.example.test/tag/100%"}, "headers", false},
		{"a batch before a credential", allowed, http.MethodGet, path + "&batch=1&token=k", nil, "batch", false},
		{"no allow-list before the method", nil, http.MethodPost, path, nil, "no-allowlist", false},
		{"a credential before the headers", allowed, http.MethodGet, path + "&token=k", map[string]string{"Referer": "https://site.example.test/tag/100%"}, "credential-token", false},
		{"a cookie before an Authorization header", allowed, http.MethodGet, path, map[string]string{"Cookie": auth.SessionCookieBase + "=x", "Authorization": "Bearer k"}, "credential-cookie", false},
	} {
		r := httptest.NewRequestWithContext(context.Background(), c.method, c.target, nil)
		for k, v := range c.headers {
			r.Header.Set(k, v)
		}
		err := (&Server{AllowedOrigins: c.allowed}).errOriginFor(r)
		if fallback.Reason(err) != "origin" || fallback.SafeDetail(err) != c.want {
			t.Errorf("%s: reason %q detail %q, want origin / %q", c.name, fallback.Reason(err), fallback.SafeDetail(err), c.want)
		}
		var ans *nodeanswer.Error
		if got := errors.As(err, &ans) && ans.Answer.Kind == nodeanswer.TRPCOrigin; got != c.decided {
			t.Errorf("%s: carries the app's no-credential 401 = %v, want %v", c.name, got, c.decided)
		}
		// A session cookie alone is certainly the app's 401 too (it resolves the session, then refuses
		// the origin): marked for FEED_GO_TRPC_ANSWER_MALFORMED. No other branch is.
		if got := isKind(err, nodeanswer.TRPCMalformed); got != (c.name == "a session cookie") {
			t.Errorf("%s: carries the malformed-answer 401 = %v", c.name, got)
		}
	}
}

// bearerOrigin's hand-back names its branch too: a bearer that resolves to no session.
func TestBearerOriginNamesTheBranch(t *testing.T) {
	resolver, _ := bearerResolver(t)
	s := &Server{Resolver: resolver}
	computes := 0
	fn := s.bearerOrigin(EndpointAsPosts, func(context.Context, *http.Request) (*computed, error) { computes++; return &computed{}, nil })
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+Procedure+"?input=%7B%7D", nil)
	r.Header.Set("Authorization", "Bearer github:secret") // a download token: no session
	_, err := fn(context.Background(), r)
	if fallback.Reason(err) != "origin" || fallback.SafeDetail(err) != "bearer-no-session" || computes != 0 {
		t.Fatalf("reason %q detail %q computes %d, want origin / bearer-no-session / 0", fallback.Reason(err), fallback.SafeDetail(err), computes)
	}
	// Positive control: a key that resolves to an API-key session is computed.
	r.Header.Set("Authorization", "Bearer k-full-user")
	if _, err := fn(context.Background(), r); err != nil || computes != 1 {
		t.Fatalf("resolved key: err %v computes %d, want nil / 1", err, computes)
	}
}
