package server

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// The public GET /api/v1/images route with an Authorization header AND a `?token=` on one request,
// every credential switch of the route on (FEED_GO_V1_IMAGES_SERVE_BEARER, _QUERY_TOKEN, _KEY_NONE,
// _SESSION, FEED_GO_V1_ANSWER_UNKNOWN_KEY with the key-miss fill): the page served must be the one Node
// serves, read as readRequestBearerToken reads the request (a non-empty Authorization header decides
// alone and the `token` query is never read; an empty header line is no header). bearerResolver holds
// `k-full-user` (full scope: the owner's page) and `k-media-read` (MediaRead: the scoped page), both
// of user 42, so which credential won shows in the feed query. Every expected page is a literal of
// Node's answer, not a value read off the Go code. The auth package's
// TestImagesCredentialHeaderAndQueryTokenPrecedenceIsNodes pins the same reading row by row.
func TestServeV1ImagesHeaderAndQueryTokenPrecedenceIsNodes(t *testing.T) {
	const cookie = "__Secure-civ-token=t"
	for _, c := range []struct {
		name, authz, query, cookie string
		feed                       string // the page Node serves
		primary                    int32  // the key-miss fill's primary reads
	}{
		{"header full key, token scoped key: the header's page", "Bearer k-full-user", "&token=k-media-read", "", ownerFeedQuery, 0},
		{"header scoped key, token full key: the header's page", "Bearer k-media-read", "&token=k-full-user", "", scopedFeedQuery, 0},
		{"header full key, token unknown: the header's page, the token never looked up", "Bearer k-full-user", "&token=k-unknown", "", ownerFeedQuery, 0},
		{"header unknown key, token full key: signed out (the header key's null)", "Bearer k-unknown", "&token=k-full-user", "", anonFeedQuery, 1},
		{"header unknown key, token full key, a session cookie: still signed out", "Bearer k-unknown", "&token=k-full-user", cookie, anonFeedQuery, 1},
		{"header provider token, token full key: signed out", "Bearer github:x", "&token=k-full-user", "", anonFeedQuery, 0},
		{"header provider token, token full key, a session cookie: signed out", "Bearer github:x", "&token=k-full-user", cookie, anonFeedQuery, 0},
		{"header with no token part, token full key: the cookies (none), not the token", "Bearer", "&token=k-full-user", "", anonFeedQuery, 0},
		{"header `Bearer `, token full key: the cookies (none), not the token", "Bearer ", "&token=k-full-user", "", anonFeedQuery, 0},
		{"an empty header line, token full key: the token's page", "", "&token=k-full-user", "", ownerFeedQuery, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil
			resolver, _ := bearerResolver(t)
			reads := &atomic.Int32{}
			resolver.APIKeys.Primary = noKeyRows(reads)
			rec := &recordingFeed{}
			s.Resolver, s.V1 = resolver, keyedV1Deps(rec)
			s.ServeV1ImagesBearer, s.ServeV1ImagesQueryToken, s.ServeV1ImagesKeyNone = true, true, true
			s.ServeV1ImagesSession, s.V1AnswerUnknownKey = true, true
			// Set even when empty: an empty Authorization line is part of the request.
			headers := map[string]string{"Authorization": c.authz}
			if c.cookie != "" {
				headers["Cookie"] = c.cookie
			}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, v1Request("/api/v1/images?userId=42"+c.query, headers))
			if w.Code != http.StatusOK || up.count() != 0 || w.Header().Get(ServedByHeader) != ServedByGo || rec.last() != c.feed {
				t.Fatalf("code %d proxied %d served-by %q feed query %q, want 200 0 go %q", w.Code, up.count(), w.Header().Get(ServedByHeader), rec.last(), c.feed)
			}
			if n := reads.Load(); n != c.primary {
				t.Fatalf("primary reads = %d, want %d", n, c.primary)
			}
		})
	}
}
