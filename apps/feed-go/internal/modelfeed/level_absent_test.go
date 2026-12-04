package modelfeed

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// A signed-in request with no `browsingLevel` (Config.ServeLevelAbsent, FEED_GO_GETALL_SERVE_LEVEL_ABSENT,
// DESIGN.md §15.2.22): resolveRequestBrowsingLevels (src/server/utils/browsing-level.ts) fills it with
// getRequestBrowsingLevel, which the server reads into Request.ViewerLevel, then clamps it to the
// domain cap (`(requested ?? 0) & cap || cap`). The viewer's level 13 (PG|R|X) is the one
// model.router.getall-browsing-level.test.ts uses: it equals no shared flag constant, so only the
// viewer's own level can produce it.
func TestResolveLevelAbsentSignedIn(t *testing.T) {
	viewer, mod := &Viewer{ID: 5}, &Viewer{ID: 5, IsModerator: true}
	for _, c := range []struct {
		name        string
		viewer      *Viewer
		viewerLevel int
		cap         int
		want        int
		reason      string
	}{
		{"saved level, uncapped", viewer, 13, 0, 13, ""},
		{"PG (mature content off), uncapped", viewer, 1, 0, 1, ""},
		{"SFW domain", viewer, 3, 3, 3, ""},
		{"a level the cap clamps", viewer, 13, 3, 1, ""},
		{"a level disjoint from the cap is the cap", viewer, 12, 3, 3, ""},
		// Not held to the viewer a second time: a moderator's saved Blocked bit stays.
		{"moderator, Blocked kept", mod, 1 | 32, 0, 33, ""},
		// Not read (switch off, or a saved preference of another kind): falls back, as before.
		{"not read", viewer, 0, 0, 0, "model-level-absent"},
		{"not read, capped", viewer, 0, 3, 0, "model-level-absent"},
		// Signed out: the cap, or uncapped (a verified crawler) the fallback; ViewerLevel is never set
		// signed out, and is ignored if it were.
		{"signed out", nil, 13, 1, 1, ""},
		{"signed out uncapped", nil, 13, 0, 0, "model-level-absent"},
	} {
		got, err := resolveLevel(&Input{}, Request{Viewer: c.viewer, ViewerLevel: c.viewerLevel, Cap: c.cap})
		if fallback.Reason(err) != c.reason || got != c.want {
			t.Errorf("%s: %d %v (%q), want %d %q", c.name, got, err, fallback.Reason(err), c.want, c.reason)
		}
	}
	// Saved preferences of another kind: their own reason, signed in; signed out the mark is ignored.
	if _, err := resolveLevel(&Input{}, Request{Viewer: viewer, ViewerLevelUnread: true}); fallback.Reason(err) != "model-level-prefs-unread" {
		t.Errorf("unread prefs: %v, want model-level-prefs-unread", err)
	}
	if _, err := resolveLevel(&Input{}, Request{ViewerLevelUnread: true}); fallback.Reason(err) != "model-level-absent" {
		t.Errorf("unread prefs signed out uncapped: %v, want model-level-absent", err)
	}
	// A sent level is unchanged by ViewerLevel: it is the sent one, held and clamped as before.
	sent := 4
	if got, err := resolveLevel(&Input{BrowsingLevel: &sent}, Request{Viewer: viewer, ViewerLevel: 13}); err != nil || got != 4 {
		t.Errorf("sent level: %d %v, want 4", got, err)
	}
}

// Serve reads the page at the filled level: the page query's level bound is 13, not the fallback.
func TestServeLevelAbsentQueriesViewerLevel(t *testing.T) {
	e := newEnv([]testRow{})
	in := baseInput()
	in.BrowsingLevel = nil
	if _, err := Serve(context.Background(), e.deps, Request{Input: in, Viewer: &Viewer{ID: 5}, ViewerLevel: 13}); err != nil {
		t.Fatalf("serve: %v", err)
	}
	if len(e.args) != 1 || len(e.args[0]) == 0 || e.args[0][0] != 13 {
		t.Fatalf("page query args %#v, want the level 13 bound first", e.args)
	}
	// Control: the same request with the level not read is the fallback, and no page is read.
	e = newEnv([]testRow{})
	if _, err := Serve(context.Background(), e.deps, Request{Input: in, Viewer: &Viewer{ID: 5}}); fallback.Reason(err) != "model-level-absent" {
		t.Fatalf("not read: %v, want model-level-absent", err)
	}
	if len(e.queries) != 0 {
		t.Fatalf("not read: %d page queries, want 0", len(e.queries))
	}
}
