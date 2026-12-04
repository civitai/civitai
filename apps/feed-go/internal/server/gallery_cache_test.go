package server

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
)

// createContext's policy for the gallery: the public TTL only signed out, without a verified crawler,
// and not for a viewer-scoped input (noEdgeCacheWhen(isViewerScopedImageFeed)): `scheduled`.
func TestGalleryCacheable(t *testing.T) {
	user := &auth.SessionUser{ID: 2112901}
	for _, c := range []struct {
		name    string
		user    *auth.SessionUser
		crawler bool
		in      feed.Input
		want    bool
	}{
		{"signed out", nil, false, feed.Input{}, true},
		{"signed out, scheduled", nil, false, feed.Input{Scheduled: true}, false},
		{"signed in", user, false, feed.Input{}, false},
		{"a verified crawler", nil, true, feed.Input{}, false},
	} {
		if got := galleryCacheable(c.user, c.crawler, &c.in); got != c.want {
			t.Errorf("%s: cacheable %v, want %v", c.name, got, c.want)
		}
	}
}
