package server

import (
	"context"
	"errors"
	"maps"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// remixFixtureNamed is the golden fixture called name.
func remixFixtureNamed(t *testing.T, name string) remixFixture {
	t.Helper()
	for _, fx := range loadRemixFixtures(t) {
		if fx.Name == name {
			return fx
		}
	}
	t.Fatalf("no remix-gallery fixture %q", name)
	return remixFixture{}
}

// Off (the default), every request is the `remix-gallery-cards-off` fallback, proxied as it came, with
// nothing read; on with no dependencies, `remix-gallery-unconfigured`.
func TestRemixCardsOffAndUnconfigured(t *testing.T) {
	fx := remixFixtureNamed(t, "signed-out-mixed-cache")
	for _, c := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeRemixCards = false }, "remix-gallery-cards-off"},
		{"unconfigured", func(s *Server) { s.RemixGallery = nil }, "remix-gallery-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, _, up, db := remixServer(t, reg, fx)
		c.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, remixRequest(fx.Request.Host, fx.Request.Input, nil, nil))
		if up.calls != 1 || w.Header().Get(ServedByHeader) != ServedByNode {
			t.Errorf("%s: proxied %d times, served by %q; want handed back once", c.name, up.calls, w.Header().Get(ServedByHeader))
		}
		if got := remixFallbackReasons(t, reg); len(got) != 1 || got[0] != c.reason {
			t.Errorf("%s: reasons %v, want [%s]", c.name, got, c.reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements sent %v, want none", c.name, db.used)
		}
	}
}

// The viewers this port does not answer are handed back before anything is read: a moderator, an API
// key's user, a banned session, and a verified crawler (header or decision).
func TestRemixCardsViewerHandBacks(t *testing.T) {
	fx := remixFixtureNamed(t, "signed-out-mixed-cache")
	cases := []struct {
		name    string
		user    *auth.SessionUser
		headers map[string]string
		reason  string
	}{
		{"moderator", &auth.SessionUser{ID: 1, IsModerator: true}, nil, "remix-gallery-moderator"},
		{"API key", &auth.SessionUser{ID: 1, APIKey: true}, nil, "remix-gallery-api-key"},
		{"banned", &auth.SessionUser{ID: 1, Banned: true}, nil, "remix-gallery-banned"},
		{"verified crawler header", nil, map[string]string{verifiedBotHeader: "googlebot"}, "verified-bot"},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, _, _, db := remixServer(t, reg, fx)
		r := remixRequest(fx.Request.Host, fx.Request.Input, nil, c.headers)
		if c.user != nil {
			r = r.WithContext(auth.WithResolved(r.Context(), c.user, nil))
		}
		_, err := s.computeRemixCards(r.Context(), r)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements sent %v, want none", c.name, db.used)
		}
	}
	// A verified crawler decided by the request policy (FEED_GO_SERVE_CRAWLERS on).
	s, _, _, _ := remixServer(t, prometheus.NewRegistry(), fx)
	r := remixRequest(fx.Request.Host, fx.Request.Input, nil, nil)
	r = r.WithContext(withCrawlerDecision(r.Context(), "googlebot"))
	if _, err := s.computeRemixCards(r.Context(), r); fallback.Reason(err) != "verified-bot" {
		t.Errorf("crawler decision: %v, want verified-bot", err)
	}
}

// The input's own refusals are handed back with their reason, and nothing is read.
func TestRemixCardsInputHandBacks(t *testing.T) {
	fx := remixFixtureNamed(t, "signed-in-blue")
	for input, reason := range map[string]string{
		`{"json":{"imageIds":[1],"cursor":2}}`: "input-unknown-key",
		`{"json":{"imageIds":[]}}`:             "input-invalid",
		`{"imageIds":[1]}`:                     "input-envelope",
	} {
		s, _, _, db := remixServer(t, prometheus.NewRegistry(), fx)
		r := remixRequest(fx.Request.Host, input, nil, nil)
		_, err := s.computeRemixCards(context.Background(), r)
		if got := fallback.Reason(err); got != reason {
			t.Errorf("%s: reason %q (%v), want %q", input, got, err, reason)
		}
		if len(db.used) != 0 {
			t.Errorf("%s: statements sent %v", input, db.used)
		}
	}
}

// The storylines are listed only when both flags are on for the viewer, each read with the entity id
// and context Node's flags use (the user id and buildFliptContext signed in, `anonymous` signed out);
// the second is not read once the first is off; a reader missing or failing hands the request back.
func TestRemixCardsStorylinesFlags(t *testing.T) {
	fx := remixFixtureNamed(t, "signed-out-mixed-cache")
	for _, c := range []struct {
		name          string
		storylines    UserFlagReader
		gallery       UserFlagReader
		user          *auth.SessionUser
		want          bool
		reason        string
		galleryAsked  int
		wantEntityIDs string
	}{
		{"both on, signed out", &stubUserFlag{on: true}, &stubUserFlag{on: true}, nil, true, "", 1, "anonymous"},
		{"both on, signed in", &stubUserFlag{on: true}, &stubUserFlag{on: true}, &auth.SessionUser{ID: 1001}, true, "", 1, "1001"},
		{"storylines off: remix-gallery not read", &stubUserFlag{on: false}, &stubUserFlag{on: true}, nil, false, "", 0, "anonymous"},
		{"remix-gallery off", &stubUserFlag{on: true}, &stubUserFlag{on: false}, nil, false, "", 1, "anonymous"},
		{"storylines unreadable", &stubUserFlag{err: errors.New("flipt down")}, &stubUserFlag{on: true}, nil, false, ReasonRemixFlagUnknown, 0, "anonymous"},
		{"remix-gallery unreadable", &stubUserFlag{on: true}, &stubUserFlag{err: errors.New("flipt down")}, nil, false, ReasonRemixFlagUnknown, 1, "anonymous"},
		{"no storylines reader", nil, &stubUserFlag{on: true}, nil, false, ReasonRemixFlagUnknown, 0, ""},
	} {
		s, _, _, _ := remixServer(t, prometheus.NewRegistry(), fx)
		s.StorylinesReader, s.RemixGalleryReader = c.storylines, c.gallery
		got, err := s.remixStorylines(context.Background(), c.user)
		if fallback.Reason(err) != c.reason || (c.reason == "" && err != nil) {
			t.Errorf("%s: err %v, want reason %q", c.name, err, c.reason)
			continue
		}
		if got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
		if g, ok := c.gallery.(*stubUserFlag); ok && len(g.asked()) != c.galleryAsked {
			t.Errorf("%s: remix-gallery read %d times, want %d", c.name, len(g.asked()), c.galleryAsked)
		}
		if st, ok := c.storylines.(*stubUserFlag); ok {
			asked := st.asked()
			if len(asked) != 1 || asked[0].entityID != c.wantEntityIDs {
				t.Errorf("%s: storylines asked %v, want once for %q", c.name, asked, c.wantEntityIDs)
			} else if want := map[string]string{"isLoggedIn": "false"}; c.user == nil && !maps.Equal(asked[0].ctx, want) {
				t.Errorf("%s: anonymous context %v, want %v", c.name, asked[0].ctx, want)
			} else if c.user != nil && asked[0].ctx["userId"] != "1001" {
				t.Errorf("%s: user context %v, want the user's", c.name, asked[0].ctx)
			}
		}
	}
}
