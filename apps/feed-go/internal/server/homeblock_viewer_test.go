package server

import (
	"context"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// The answer is the same for every viewer, and so is its cache policy but for a verified crawler's:
// edgeCacheIt({ ttl: 60 }) gives a signed-in caller the public TTL too (createContext's canCache is
// always true), and a verified crawler none (its reqTTL is 0), so the private default. The viewer is
// put on the request as the resolver would have answered it (auth.WithResolved), the crawler as
// trpcRequestPolicy decides it with FEED_GO_SERVE_CRAWLERS on.
func TestHomeBlockCachePolicyByViewer(t *testing.T) {
	fx := homeBlockFixtureNamed(t, "leaderboard-red")
	payload := strings.TrimSuffix(strings.TrimPrefix(fx.Expect.Body, `{"result":{"data":`), `}}`)
	if payload == fx.Expect.Body {
		t.Fatalf("the fixture's body is not a tRPC result envelope: %s", fx.Expect.Body)
	}
	cases := []struct {
		name     string
		ctx      func(context.Context) context.Context
		crawlers bool
		want     *trpc.CacheTTL
	}{
		{"signed out", func(ctx context.Context) context.Context { return ctx }, false, &trpc.SignedOutTTL},
		{"signed in", func(ctx context.Context) context.Context {
			return auth.WithResolved(ctx, &auth.SessionUser{ID: 1001, Username: "alpha"}, nil)
		}, false, &trpc.SignedOutTTL},
		{"a moderator", func(ctx context.Context) context.Context {
			return auth.WithResolved(ctx, &auth.SessionUser{ID: 1002, Username: "beta", IsModerator: true}, nil)
		}, false, &trpc.SignedOutTTL},
		{"a verified crawler", func(ctx context.Context) context.Context { return withCrawlerDecision(ctx, "googlebot") }, true, nil},
		{"crawler switch on, no crawler", func(ctx context.Context) context.Context { return withCrawlerDecision(ctx, "") }, true, &trpc.SignedOutTTL},
	}
	for _, c := range cases {
		s, _, _ := homeBlockServer(t, prometheus.NewRegistry(), fx)
		s.ServeCrawlers = c.crawlers
		r := homeBlockRequest(fx.Request.Host, fx.Request.Input)
		r = r.WithContext(c.ctx(r.Context()))
		out, err := s.computeHomeBlock(r.Context(), r)
		if err != nil {
			t.Errorf("%s: %v, want the answer", c.name, err)
			continue
		}
		if got := string(out.payload); got != payload {
			t.Errorf("%s: payload\n got %s\nwant %s", c.name, got, payload)
		}
		switch {
		case c.want == nil && out.ttl != nil:
			t.Errorf("%s: TTL %+v, want none (the private default)", c.name, *out.ttl)
		case c.want != nil && (out.ttl == nil || *out.ttl != *c.want):
			t.Errorf("%s: TTL %v, want %+v", c.name, out.ttl, *c.want)
		}
		if got := trpc.ResultCacheControl(out.ttl); (c.want == nil) == strings.HasPrefix(got, "public") {
			t.Errorf("%s: Cache-Control %q", c.name, got)
		}
		out.release()
	}
}

// An outdated web client (x-client: web with a version and date older than any the app could force)
// gets the same answer as any other caller, byte for byte and header for header, and no
// x-update-required: what every Go-served tRPC route does, since none reads the client version
// (enforceClientVersion's `edgeTTL = 0` and responseMeta's x-update-required are not ported; DESIGN.md
// §9). The served-call counter (feed_go_requests_total{feed_endpoint="home-block",outcome="served"})
// counts it, as it counts every answer this route writes.
func TestHomeBlockOutdatedWebClientAnsweredAsAnyCaller(t *testing.T) {
	fx := homeBlockFixtureNamed(t, "featured-model-version-unscoped")
	answer := func(headers map[string]string) (*httptest.ResponseRecorder, *prometheus.Registry) {
		reg := prometheus.NewRegistry()
		s, _, _ := homeBlockServer(t, reg, fx)
		r := homeBlockRequest(fx.Request.Host, fx.Request.Input)
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, r)
		return w, reg
	}
	plain, _ := answer(nil)
	outdated, reg := answer(map[string]string{"x-client": "web", "x-client-version": "0.0.1", "x-client-date": "0"})
	if outdated.Code != http.StatusOK || outdated.Body.String() != plain.Body.String() || outdated.Body.String() != fx.Expect.Body {
		t.Fatalf("outdated client: code %d, body differs from the plain answer or Node's golden", outdated.Code)
	}
	if !maps.EqualFunc(outdated.Header(), plain.Header(), slices.Equal[[]string]) {
		t.Errorf("headers %v, want the plain answer's %v", outdated.Header(), plain.Header())
	}
	if v := outdated.Header().Get("x-update-required"); v != "" {
		t.Errorf("x-update-required = %q, want none", v)
	}
	l := map[string]string{"feed_endpoint": EndpointHomeBlock, "mode": "serve", "outcome": "served"}
	if v, _ := metricValue(t, reg, "feed_go_requests_total", l); v != 1 {
		t.Errorf("requests%v = %v, want 1", l, v)
	}
}
