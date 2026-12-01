package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

// FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN on the public GET /api/v1/images route: a `?token=` with no
// Authorization header. bearerResolver holds `k-full-user` (full scope) and `k-media-read` (MediaRead
// only), both of user 42; every token here is a fake.

// queryTokenCount reads feed_go_v1_images_query_token_total{feed_endpoint="v1-images",class}.
func queryTokenCount(t *testing.T, reg *prometheus.Registry, class string) (float64, bool) {
	t.Helper()
	return metricValue(t, reg, "feed_go_v1_images_query_token_total", map[string]string{"feed_endpoint": EndpointV1Images, "class": class})
}

// With the switch on, a cached key in `?token=` is ANSWERED for its user (the same page the same key
// in the Authorization header gets), not handed back `bearer-query-token`; with it off (the default),
// the identical request is handed back `bearer-query-token` with no principal read, as before the
// switch. The "on" arm is the behaviour origin/main does not have: there this request with the bearer
// switch on is `bearer-query-token` (TestServeV1ImagesBearerServesTheKeysViewer's `?token=` row).
func TestServeV1ImagesQueryTokenAnswersACachedKey(t *testing.T) {
	const target = "/api/v1/images?userId=42&token=k-full-user"
	t.Run("on: answered as the key's user", func(t *testing.T) {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = nil
		resolver, reads := bearerResolver(t)
		rec := &recordingFeed{}
		s.Resolver, s.V1, s.ServeV1ImagesBearer, s.ServeV1ImagesQueryToken = resolver, keyedV1Deps(rec), true, true
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, v1Request(target, nil))
		if w.Code != http.StatusOK || up.count() != 0 || w.Header().Get(ServedByHeader) != ServedByGo {
			t.Fatalf("code %d proxied %d served-by %q, want a served 200", w.Code, up.count(), w.Header().Get(ServedByHeader))
		}
		if rec.last() != ownerFeedQuery || reads.Load() != 1 {
			t.Fatalf("feed query %q, principal reads %d; want the owner's page and 1 read", rec.last(), reads.Load())
		}
		if w.Header().Get("Cache-Control") != "max-age=0, private, no-cache" {
			t.Fatalf("Cache-Control %q, want the credentialed private default", w.Header().Get("Cache-Control"))
		}
		if n := imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": "bearer-query-token"}); n != 0 {
			t.Fatalf("bearer-query-token fallbacks %v, want 0", n)
		}
		if n, _ := queryTokenCount(t, reg, "full"); n != 1 {
			t.Fatalf("query_token{full} = %v, want 1", n)
		}
	})
	t.Run("off: bearer-query-token, nothing read", func(t *testing.T) {
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = nil
		resolver, reads := bearerResolver(t)
		rec := &recordingFeed{}
		s.Resolver, s.V1, s.ServeV1ImagesBearer = resolver, keyedV1Deps(rec), true
		s.ServeV1ImagesHTTP(httptest.NewRecorder(), v1Request(target, nil))
		if up.count() != 1 || reads.Load() != 0 || rec.last() != "" {
			t.Fatalf("proxied %d, principal reads %d, feed query %q; want 1, 0, none", up.count(), reads.Load(), rec.last())
		}
		if n := imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": "bearer-query-token"}); n != 1 {
			t.Fatalf("bearer-query-token fallbacks %v, want 1", n)
		}
		for _, class := range []string{"full", "scoped", "miss", "signed-out", "other"} {
			if n, found := queryTokenCount(t, reg, class); !found || n != 0 {
				t.Fatalf("query_token{%s} = %v (found %v), want a seeded 0", class, n, found)
			}
		}
	})
}

// The other classes on the public route with the switch on: each row pins the outcome (the feed query
// of an answer, or the hand-back reason) and the class counted. A session cookie is handed back before
// anything is read unless FEED_GO_V1_IMAGES_SERVE_SESSION is on; with it on, a cached key wins over the
// cookie (Node reads no cookie once it has a bearer), while a token that stands for no session is
// handed back, since a webhook token there would have Node read the cookie.
func TestServeV1ImagesQueryTokenClasses(t *testing.T) {
	for _, c := range []struct {
		name, query, cookie string
		session             bool
		feed, reason, class string // class "" = nothing counted
	}{
		{"a scoped key: its user as the feed's viewer", "&token=k-media-read", "", false, scopedFeedQuery, "", "scoped"},
		{"an unknown value (or the webhook token)", "&token=k-unknown", "", false, "", "v1-images-query-token-miss", "miss"},
		{"a provider token: anyone's page", "&token=github%3Ax", "", false, anonFeedQuery, "", "signed-out"},
		{"two values", "&token=k-full-user&token=k-media-read", "", false, "", "v1-images-query-token-multiple", "other"},
		{"a space", "&token=k+full", "", false, "", "v1-images-query-token-malformed", "other"},
		// The route's query parse runs first: an invalid escape anywhere is its fallback, read before
		// the credential (the auth tests pin v1-images-query-token-escape itself).
		{"an invalid escape", "&token=k%zz", "", false, "", "v1-query-encoding", ""},
		{"a session cookie, session switch off: handed back first", "&token=k-full-user", "__Secure-civ-token=t", false, "", "v1-images-session-cookie", ""},
		{"a cached key and a session cookie: the key wins", "&token=k-full-user", "__Secure-civ-token=t", true, ownerFeedQuery, "", "full"},
		{"a provider token and a session cookie", "&token=github%3Ax", "__Secure-civ-token=t", true, "", "v1-images-query-token-cookie", "signed-out"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil
			resolver, _ := bearerResolver(t)
			rec := &recordingFeed{}
			s.Resolver, s.V1, s.ServeV1ImagesBearer, s.ServeV1ImagesQueryToken = resolver, keyedV1Deps(rec), true, true
			s.ServeV1ImagesSession = c.session
			headers := map[string]string{}
			if c.cookie != "" {
				headers["Cookie"] = c.cookie
			}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, v1Request("/api/v1/images?userId=42"+c.query, headers))
			if c.reason != "" {
				if up.count() != 1 || imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": c.reason}) != 1 {
					t.Fatalf("proxied %d, want 1 with reason %s", up.count(), c.reason)
				}
			} else if w.Code != http.StatusOK || up.count() != 0 || rec.last() != c.feed {
				t.Fatalf("code %d proxied %d feed query %q, want 200 0 %q", w.Code, up.count(), rec.last(), c.feed)
			}
			total := 0.0
			for _, class := range []string{"full", "scoped", "miss", "signed-out", "other"} {
				n, _ := queryTokenCount(t, reg, class)
				total += n
				want := 0.0
				if class == c.class {
					want = 1
				}
				if n != want {
					t.Fatalf("query_token{%s} = %v, want %v", class, n, want)
				}
			}
			if c.class == "" && total != 0 {
				t.Fatalf("query_token total %v, want 0", total)
			}
		})
	}
}

// Serve-parity: an answered `?token=` key is replayed once to the route's own Node app with the
// request's own URL, its `?token=` included and no Authorization line added, so Node reads the same
// value; a Node body that differs is counted as a mismatch, not as a match or a skip.
func TestServeParityV1ImagesReplaysAQueryToken(t *testing.T) {
	const target = "/api/v1/images?userId=42&token=k-media-read"
	run := func(t *testing.T, nodeBody string) (*nodeStub, *prometheus.Registry) {
		t.Helper()
		reg := prometheus.NewRegistry()
		s, up, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = nil
		resolver, _ := bearerResolver(t)
		s.Resolver, s.V1, s.ServeV1ImagesBearer, s.ServeV1ImagesQueryToken = resolver, keyedV1Deps(&recordingFeed{}), true, true
		node := restAnswer(http.StatusOK, nodeBody, "max-age=0, private, no-cache", `"x"`)
		s.Parity = &ServeParity{Rate: 1, Upstream: nodeAnswering(servedPayload), V1Upstream: restAnswer(http.StatusOK, nodeBody, "", ""),
			V1ImagesUpstream: node, Queue: make(chan struct{}, 4), Timeout: 2 * time.Second, Random: func() float64 { return 0 }}
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, v1Request(target, nil))
		s.shadows.Wait()
		if w.Code != http.StatusOK || up.count() != 0 {
			t.Fatalf("code %d proxied %d, want a served 200", w.Code, up.count())
		}
		if node.callCount() != 1 || node.urls[0] != target || len(node.headers[0].Values("Authorization")) != 0 {
			t.Fatalf("replays %d (urls %v), want 1 to %q with no Authorization line", node.callCount(), node.urls, target)
		}
		if v := v1ParityOutcome(t, reg, EndpointV1Images, ParitySkippedCredential); v != 0 {
			t.Fatalf("serve_parity{v1-images,skipped_credential} = %v, want 0", v)
		}
		if v := v1ParityOutcome(t, reg, EndpointV1Images, ParityCompared); v != 1 {
			t.Fatalf("serve_parity{v1-images,compared} = %v, want 1", v)
		}
		return node, reg
	}
	t.Run("the same body: a match", func(t *testing.T) {
		_, reg := run(t, `{"items":[],"metadata":{}}`)
		if v := compareCount(t, reg, EndpointV1Images, "match_empty", SourceServeParity); v != 1 {
			t.Fatalf("compare{match_empty,serve-parity} = %v, want 1", v)
		}
	})
	t.Run("a different body: a mismatch", func(t *testing.T) {
		_, reg := run(t, `{"items":[{"id":901}],"metadata":{}}`)
		for _, r := range []string{"match", "match_empty"} {
			if v := compareCount(t, reg, EndpointV1Images, r, SourceServeParity); v != 0 {
				t.Fatalf("compare{%s,serve-parity} = %v, want 0", r, v)
			}
		}
		diff := 0.0
		for _, r := range []string{"fields", "order", "membership"} {
			diff += compareCount(t, reg, EndpointV1Images, r, SourceServeParity)
		}
		if diff != 1 {
			t.Fatalf("compare{fields|order|membership,serve-parity} = %v, want 1", diff)
		}
	})
}
