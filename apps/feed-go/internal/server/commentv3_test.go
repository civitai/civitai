package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strconv"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/fliptuser"
)

// commentRouteCaseNamed is the golden case called name.
func commentRouteCaseNamed(t *testing.T, name string) (commentRouteGolden, commentRouteCase) {
	t.Helper()
	g := loadCommentRouteGolden(t)
	for _, c := range g.Cases {
		if c.Name == name {
			return g, c
		}
	}
	t.Fatalf("no comment-section-route case %q", name)
	return g, commentRouteCase{}
}

// Off (the default), every request is the `comment-section-off` fallback, proxied as it came, with
// nothing read; on with no dependencies, `comment-section-unconfigured`.
func TestCommentSectionOffAndUnconfigured(t *testing.T) {
	g, c := commentRouteCaseNamed(t, "image-music-on")
	for _, tc := range []struct {
		name   string
		mutate func(*Server)
		reason string
	}{
		{"switch off", func(s *Server) { s.ServeCommentSection = false }, "comment-section-off"},
		{"unconfigured", func(s *Server) { s.CommentSection = nil }, "comment-section-unconfigured"},
	} {
		reg := prometheus.NewRegistry()
		s, _, up, db := commentRouteServer(t, reg, g, c)
		tc.mutate(s)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, commentRouteRequest(c.Input, c.Viewer.ID, nil))
		if up.calls != 1 || w.Header().Get(ServedByHeader) != ServedByNode {
			t.Errorf("%s: proxied %d times, served by %q; want handed back once", tc.name, up.calls, w.Header().Get(ServedByHeader))
		}
		if got := commentFallbackReasons(t, reg); !reflect.DeepEqual(got, []string{tc.reason}) {
			t.Errorf("%s: reasons %v, want [%s]", tc.name, got, tc.reason)
		}
		for i, n := range db.used {
			if n != 0 {
				t.Errorf("%s: statement %d sent", tc.name, i)
			}
		}
	}
}

// Every request this route does not answer is handed back by name, before anything is read: the
// viewers it does not model, a flag or filter it cannot read, an entity it does not port, the
// showcase window. X-Feed-Go-No-Handback changes none of it.
func TestCommentSectionHandBacks(t *testing.T) {
	g, c := commentRouteCaseNamed(t, "image-music-on")
	session := &auth.SessionUser{ID: c.Viewer.ID, Username: "viewer"}
	inside := time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name    string
		user    *auth.SessionUser
		method  string
		input   string
		headers map[string]string
		mutate  func(*Server)
		now     *time.Time
		reason  string
	}{
		{name: "signed out", reason: ReasonCommentSignedOut},
		{name: "signed out, the no-hand-back header", headers: map[string]string{NoHandbackHeader: "1"}, reason: ReasonCommentSignedOut},
		{name: "moderator", user: &auth.SessionUser{ID: 1, IsModerator: true}, reason: "comment-moderator"},
		{name: "API key", user: &auth.SessionUser{ID: 1, APIKey: true}, reason: "comment-api-key"},
		{name: "API key, the no-hand-back header", user: &auth.SessionUser{ID: 1, APIKey: true}, headers: map[string]string{NoHandbackHeader: "1"}, reason: "comment-api-key"},
		{name: "banned", user: &auth.SessionUser{ID: 1, Banned: true}, reason: "comment-banned"},
		{name: "verified crawler", user: session, headers: map[string]string{verifiedBotHeader: "googlebot"}, reason: "verified-bot"},
		{name: "POST", user: session, method: http.MethodPost, reason: "method"},
		{name: "another entity type", user: session, input: `{"json":{"entityType":"crucible","entityId":10}}`, reason: commentv3.ReasonEntityOther},
		{name: "an article, its switch off", user: session, input: `{"json":{"entityType":"article","entityId":10}}`,
			mutate: func(s *Server) { s.CommentSection.ServeArticle = false }, reason: commentv3.ReasonEntityOther},
		{name: "a post, its switch off", user: session, input: `{"json":{"entityType":"post","entityId":40}}`,
			mutate: func(s *Server) { s.CommentSection.ServePost = false }, reason: commentv3.ReasonEntityOther},
		{name: "an unknown key", user: session, input: `{"json":{"entityType":"image","entityId":12,"limit":1}}`, reason: "input-unknown-key"},
		{name: "no music reader", user: session, mutate: func(s *Server) { s.Music = nil }, reason: ReasonCommentMusicUnknown},
		{name: "music unreadable", user: session, mutate: func(s *Server) { s.Music = &stubUserFlag{err: errors.New("flipt down")} }, reason: ReasonCommentMusicUnknown},
		{name: "no masking filter", user: session, mutate: func(s *Server) { s.CommentProfanity = nil }, reason: "comment-mask-unconfigured"},
		{name: "inside the showcase window", user: session, now: &inside, reason: commentv3.ReasonShowcaseWindow},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.now != nil {
				clock.Freeze(*tc.now)
				t.Cleanup(clock.Reset)
			}
			reg := prometheus.NewRegistry()
			s, _, _, db := commentRouteServer(t, reg, g, c)
			if tc.mutate != nil {
				tc.mutate(s)
			}
			method, input := http.MethodGet, c.Input
			if tc.method != "" {
				method = tc.method
			}
			if tc.input != "" {
				input = tc.input
			}
			r := httptest.NewRequestWithContext(context.Background(), method, "/api/trpc/"+ProcedureCommentSection+"?input="+url.QueryEscape(input), nil)
			r.Header.Set("Origin", "https://site.example")
			for k, v := range tc.headers {
				r.Header.Set(k, v)
			}
			// Signed out: the resolver's answer is no user.
			r = r.WithContext(auth.WithResolved(r.Context(), tc.user, nil))
			_, err := s.computeCommentSection(r.Context(), r)
			if got := fallback.Reason(err); got != tc.reason {
				t.Fatalf("%v (reason %q), want the %s hand-back", err, got, tc.reason)
			}
			for i, n := range db.used {
				if n != 0 {
					t.Errorf("statement %d sent before the hand-back", i)
				}
			}
		})
	}
}

// The music flag is read as Node's feature flags read it: the user's id and buildFliptContext(user).
func TestCommentSectionMusicFlagContext(t *testing.T) {
	g, c := commentRouteCaseNamed(t, "image-music-on")
	reg := prometheus.NewRegistry()
	s, _, _, _ := commentRouteServer(t, reg, g, c)
	flag := &stubUserFlag{on: true}
	s.Music = flag
	s.FliptDeploymentID = "dep-1"
	r := commentRouteRequest(c.Input, c.Viewer.ID, nil)
	if _, err := s.computeCommentSection(r.Context(), r); err != nil {
		t.Fatal(err)
	}
	user := &auth.SessionUser{ID: c.Viewer.ID, Username: "viewer"}
	want := []stubFlagCall{{strconv.Itoa(c.Viewer.ID), fliptuser.UserContext(personalHotLeadTarget(user), "dep-1")}}
	if got := flag.asked(); !reflect.DeepEqual(got, want) {
		t.Errorf("music reads %v, want %v", got, want)
	}
}

// A comment-entity-other hand-back is counted by the entity type it named, bounded to the enum
// (feed_go_comment_section_entity_other_total); a model section (the case's own, served), and a
// hand-back for another reason, count nothing. Every label is seeded at 0.
func TestCommentSectionEntityOtherCounted(t *testing.T) {
	// Any signed-in case's server: the inputs below are the test's own.
	g, c := commentRouteCaseNamed(t, "model-first-page")
	reg := prometheus.NewRegistry()
	s, _, _, _ := commentRouteServer(t, reg, g, c)
	// The post and article switches off (their default): those types are still counted here.
	s.CommentSection.ServePost, s.CommentSection.ServeArticle = false, false
	for _, in := range []string{
		`{"json":{"entityType":"post","entityId":10}}`,
		`{"json":{"entityType":"post","entityId":11}}`,
		`{"json":{"entityType":"article","entityId":10}}`,
		`{"json":{"entityType":"bogus","entityId":10}}`,
		`{"json":{"entityType":7,"entityId":10}}`,
		`{"json":{"entityType":"model","entityId":3,"sort":"Oldest"}}`,
		`{"json":{"entityType":"image","entityId":12,"limit":1}}`,
	} {
		r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/trpc/"+ProcedureCommentSection+"?input="+url.QueryEscape(in), nil)
		r.Header.Set("Origin", "https://site.example")
		r = r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: c.Viewer.ID, Username: "viewer"}, nil))
		_, _ = s.computeCommentSection(r.Context(), r)
	}
	want := map[string]float64{"post": 2, "article": 1}
	seen := 0
	for _, e := range append(append([]string{}, commentv3.OtherEntityTypes...), commentv3.EntityInvalid) {
		v, found := metricValue(t, reg, "feed_go_comment_section_entity_other_total", map[string]string{"feed_endpoint": EndpointCommentSection, "entity_type": e})
		if !found {
			t.Errorf("entity_type %s is not seeded", e)
			continue
		}
		seen++
		w := want[e]
		if e == commentv3.EntityInvalid {
			// "bogus" (a string outside the enum) and 7 (not a string): the input-invalid branch never
			// reaches the parse of a non-string, so only "bogus" is counted.
			w = 1
		}
		if v != w {
			t.Errorf("entity_type %s = %v, want %v", e, v, w)
		}
	}
	if seen != 15 {
		t.Errorf("%d entity_type series, want 15 (14 enum members and invalid)", seen)
	}
}
