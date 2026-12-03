package server

import (
	"context"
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
