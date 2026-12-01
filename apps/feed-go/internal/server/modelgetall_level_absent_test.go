package server

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
)

// FEED_GO_GETALL_SERVE_LEVEL_ABSENT (modelfeed.Config.ServeLevelAbsent, DESIGN.md §15.2.22): a
// signed-in model.getAll request with no `browsingLevel` carries the viewer's getRequestBrowsingLevel
// (Request.ViewerLevel), read off the cached session entry as auth.SessionUserFrom reads it; off, or
// with a saved preference of another kind, it carries none (0) and falls back as before. The
// expectations are model.router.getall-browsing-level.test.ts's: saved level 13 (PG|R|X) where mature
// content is allowed, PG (1) with showNsfw off, PG/PG-13 (3) on the SFW domain.
func TestModelGetAllLevelAbsentViewerLevel(t *testing.T) {
	session := func(t *testing.T, entry map[string]any) *auth.SessionUser {
		t.Helper()
		u, err := auth.SessionUserFrom(5, entry)
		if err != nil {
			t.Fatal(err)
		}
		return u
	}
	// Numbers as a JSON decode gives them (float64).
	saved := map[string]any{"id": float64(5), "username": "viewer", "showNsfw": true, "browsingLevel": float64(13)}
	matureOff := map[string]any{"id": float64(5), "username": "viewer", "showNsfw": false, "browsingLevel": float64(13)}
	unread := map[string]any{"id": float64(5), "username": "viewer", "showNsfw": true, "browsingLevel": "13"}
	// A moderator keeps a saved Blocked bit (33 = PG|Blocked): only a moderator's level is not held to
	// the selectable levels, so this row fails if the fill is not told the viewer is a moderator.
	moderator := map[string]any{"id": float64(5), "username": "viewer", "isModerator": true, "showNsfw": true, "browsingLevel": float64(33)}
	const noLevel = `{"json":{"limit":5}}`
	const sentLevel = `{"json":{"limit":5,"browsingLevel":4}}`
	for _, c := range []struct {
		name       string
		on         bool
		wantUnread bool
		entry      map[string]any
		host       string
		input      string
		wantLevel  int
		wantCap    int
	}{
		{"saved level, red", true, false, saved, "red.example.test", noLevel, 13, 0},
		{"saved level, blue", true, false, saved, "blue.example.test", noLevel, 13, 0},
		{"mature content off", true, false, matureOff, "red.example.test", noLevel, 1, 0},
		{"SFW domain", true, false, saved, "green.example.test", noLevel, 3, 3},
		{"moderator, Blocked kept", true, false, moderator, "red.example.test", noLevel, 33, 0},
		{"switch off", false, false, saved, "red.example.test", noLevel, 0, 0},
		{"saved level of another kind", true, true, unread, "red.example.test", noLevel, 0, 0},
		{"another kind, switch off: not marked", false, false, unread, "red.example.test", noLevel, 0, 0},
		{"a sent level is not filled", true, false, saved, "red.example.test", sentLevel, 0, 0},
	} {
		ctx := auth.WithResolved(context.Background(), session(t, c.entry), nil)
		s := &Server{Models: &modelfeed.Deps{Config: modelfeed.Config{ServeLevelAbsent: c.on}}, Hosts: goldenHosts, HostPrimaries: goldenPrimaries}
		r, err := SyntheticModelGetAllRequest(ctx, ShadowRequest{Input: c.input, Headers: map[string]string{"host": c.host}})
		if err != nil {
			t.Fatal(err)
		}
		req, _, err := s.prepareModelGetAllViewer(ctx, r)
		if err != nil {
			t.Fatalf("%s: prepare %v (%q)", c.name, err, fallback.Reason(err))
		}
		if req.Viewer == nil || req.Viewer.ID != 5 || req.ViewerLevel != c.wantLevel || req.Cap != c.wantCap || req.ViewerLevelUnread != c.wantUnread {
			t.Errorf("%s: viewer %+v level %d cap %d unread %v, want viewer 5, level %d, cap %d, unread %v",
				c.name, req.Viewer, req.ViewerLevel, req.Cap, req.ViewerLevelUnread, c.wantLevel, c.wantCap, c.wantUnread)
		}
	}
	// Signed out, the switch on: no viewer, no level read (the cap answers it in resolveLevel).
	ctx := auth.WithResolved(context.Background(), nil, nil)
	s := &Server{Models: &modelfeed.Deps{Config: modelfeed.Config{ServeLevelAbsent: true}}, Hosts: goldenHosts, HostPrimaries: goldenPrimaries}
	r, err := SyntheticModelGetAllRequest(ctx, ShadowRequest{Input: noLevel, Headers: map[string]string{"host": "red.example.test"}})
	if err != nil {
		t.Fatal(err)
	}
	if req, _, err := s.prepareModelGetAllViewer(ctx, r); err != nil || req.Viewer != nil || req.ViewerLevel != 0 || req.Cap != 1 {
		t.Errorf("signed out: %v, viewer %+v level %d cap %d; want no viewer, level 0, cap 1", err, req.Viewer, req.ViewerLevel, req.Cap)
	}
}
