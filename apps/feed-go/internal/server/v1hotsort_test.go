package server

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
)

// The flag key and the hand-back reason, as literals: the key is the Node registry's fliptKey for
// `imageHotSort` (feature-flags.service.ts), the reason is seeded and alerted on by name.
func TestV1HotSortNames(t *testing.T) {
	if ImageHotSortFlag != "image-hot-sort" || ReasonV1HotSortFlag != "v1-sort-hot-flag" {
		t.Fatalf("flag %q reason %q", ImageHotSortFlag, ReasonV1HotSortFlag)
	}
}

// v1HotAsReactions reads `imageHotSort` as the images handler's getFeatureFlags({ user, req }) does:
// entity the session user's id (else 'anonymous'), buildFliptContext(user, host) with `domain` for a
// colored host. Off, or a key Flipt does not have: answered. On: `v1-sort`. Unread, no reader, or a
// viewer whose context is not reproduced: `v1-sort-hot-flag`, and nothing is read for the latter.
func TestV1HotAsReactionsEvaluation(t *testing.T) {
	ctx := context.Background()
	req := func(host string) *http.Request {
		r := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/v1/images?sort=Hot", nil)
		r.Host = host
		return r
	}
	newServer := func(f *fakeViewerFlag) *Server {
		s := &Server{Hosts: browsing.HostColors{"red": {"red.example.test"}}, FliptDeploymentID: "deploy-7"}
		if f != nil {
			s.ImageHotSort = f
		}
		return s
	}
	tier := "gold"
	user := &auth.SessionUser{ID: 9, Tier: &tier, IsEarlyAdopter: true, Onboarding: 16}
	userCtx := map[string]string{
		"userId": "9", "isModerator": "false", "tier": "gold", "isLoggedIn": "true", "isMember": "true",
		"isEarlyAdopter": "true", "appBuilderApproved": "false", "isInCreatorProgram": "true",
		"deploymentId": "deploy-7", "domain": "red",
	}
	anonCtx := map[string]string{"isLoggedIn": "false", "deploymentId": "deploy-7", "domain": "red"}
	modUser := &auth.SessionUser{ID: 9, Tier: &tier, IsEarlyAdopter: true, Onboarding: 16, IsModerator: true, APIKey: true}
	modCtx := map[string]string{
		"userId": "9", "isModerator": "true", "tier": "gold", "isLoggedIn": "true", "isMember": "true",
		"isEarlyAdopter": "true", "appBuilderApproved": "false", "isInCreatorProgram": "true",
		"deploymentId": "deploy-7", "domain": "red",
	}
	doubtful, err := auth.SessionUserFrom(9, map[string]any{"id": 9, "tier": 5})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name     string
		f        *fakeViewerFlag
		host     string
		user     *auth.SessionUser
		full     bool
		reason   string
		entity   string // "" = no evaluation
		evalCtx  map[string]string
		wrapsErr bool
	}{
		{"signed out, off", &fakeViewerFlag{}, "red.example.test", nil, true, "", "anonymous", anonCtx, false},
		{"signed out, on", &fakeViewerFlag{on: true}, "red.example.test", nil, true, "v1-sort", "anonymous", anonCtx, false},
		{"signed out, host with a port: no domain", &fakeViewerFlag{}, "red.example.test:443", nil, true, "",
			"anonymous", map[string]string{"isLoggedIn": "false", "deploymentId": "deploy-7"}, false},
		{"signed in, off", &fakeViewerFlag{}, "red.example.test", user, true, "", "9", userCtx, false},
		{"signed in, on", &fakeViewerFlag{on: true}, "red.example.test", user, true, "v1-sort", "9", userCtx, false},
		{"banned: signed out", &fakeViewerFlag{}, "red.example.test", &auth.SessionUser{ID: 9, Banned: true}, true, "", "anonymous", anonCtx, false},
		{"not in flipt: off", &fakeViewerFlag{err: fmt.Errorf("flipt: image-hot-sort: %w", flipt.ErrFlagNotFound)}, "red.example.test", nil, true, "", "anonymous", anonCtx, false},
		{"read failed", &fakeViewerFlag{err: errors.New("flipt down")}, "red.example.test", user, true, "v1-sort-hot-flag", "9", userCtx, true},
		// applySessionScope withholds isModerator from a key short of the full scope: a plain user's context.
		{"moderator, scoped key: evaluated as a plain user", &fakeViewerFlag{}, "red.example.test", modUser, false, "", "9", userCtx, false},
		{"moderator, full credential: evaluated as a moderator", &fakeViewerFlag{}, "red.example.test", modUser, true, "", "9", modCtx, false},
		{"targeting property of an unknown type", &fakeViewerFlag{}, "red.example.test", doubtful, true, "v1-sort-hot-flag", "", nil, false},
		{"no reader", nil, "red.example.test", nil, true, "v1-sort-hot-flag", "", nil, false},
	} {
		err := newServer(c.f).v1HotAsReactions(ctx, req(c.host), c.user, c.full)
		if got := fallback.Reason(err); got != c.reason || (c.reason == "") != (err == nil) {
			t.Errorf("%s: %v (reason %q), want %q", c.name, err, got, c.reason)
		}
		// fallback.Wrap keeps the read's error as the hand-back's detail text.
		if c.wrapsErr && (err == nil || !strings.Contains(err.Error(), c.f.err.Error())) {
			t.Errorf("%s: %v does not carry the read's error", c.name, err)
		}
		if c.f == nil {
			continue
		}
		if c.entity == "" {
			if len(c.f.calls) != 0 {
				t.Errorf("%s: evaluated %+v, want no read", c.name, c.f.calls)
			}
			continue
		}
		if len(c.f.calls) != 1 || c.f.calls[0].entity != c.entity || !maps.Equal(c.f.calls[0].ctx, c.evalCtx) {
			t.Errorf("%s: evaluations %+v, want entity %s with %v", c.name, c.f.calls, c.entity, c.evalCtx)
		}
	}
}

// The parse reads `sort=Hot` as Most Reactions only with the port on, marking the input; the request's
// own query (nextPage) keeps `sort=Hot`. Off, the `v1-sort` fallback, as before.
func TestParseV1HotAsReactions(t *testing.T) {
	if _, err := feed.ParseV1With("sort=Hot&limit=3", feed.V1Ports{}); fallback.Reason(err) != "v1-sort" {
		t.Fatalf("port off: %v, want v1-sort", err)
	}
	in, err := feed.ParseV1With("sort=Hot&limit=3", feed.V1Ports{HotAsReactions: true})
	if err != nil {
		t.Fatalf("port on: %v", err)
	}
	if in.Sort != "Most Reactions" || !in.HotAsReactions {
		t.Fatalf("sort %q marked %v, want Most Reactions, marked", in.Sort, in.HotAsReactions)
	}
	if len(in.Query) != 2 || in.Query[0].Key != "sort" || len(in.Query[0].Values) != 1 || in.Query[0].Values[0] != "Hot" {
		t.Fatalf("query %+v, want sort=Hot kept for nextPage", in.Query)
	}
	// Any other sort is untouched and unmarked with the port on.
	for q, want := range map[string]string{"sort=Newest": "Newest", "sort=Most+Reactions": "Most Reactions", "": "Most Reactions"} {
		in, err := feed.ParseV1With(q, feed.V1Ports{HotAsReactions: true})
		if err != nil {
			t.Errorf("%q: %v", q, err)
			continue
		}
		if in.Sort != want || in.HotAsReactions {
			t.Errorf("%q: sort %q marked %v, want %q unmarked", q, in.Sort, in.HotAsReactions, want)
		}
	}
}
