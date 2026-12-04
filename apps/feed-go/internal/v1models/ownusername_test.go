package v1models

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// FEED_GO_V1_MODELS_SERVE_OWN_USERNAME (Config.ServeOwnUsername). getModelsRaw calls
// enforceBlockedBrowsingTagsForModels(input, viewer) (src/server/services/model.service.ts), whose
// applyAddonExclusions (src/server/services/blocked-browsing-tags.service.ts) adds the browsing-settings
// addons' excluded tags to the input UNLESS isViewerUsername(viewer, input.username) (src/utils/
// is-viewer.ts: `username.toLowerCase() === currentUser.username?.toLowerCase()`). The input is then
// read by the statement's tag clause, the transform's excluded-tag drop and getModelsWithVersions'
// showcase filter. At the public level the default addons exclude the people tags (5161, ...).
//
// The world's model carries tag 5161, so the transform drops it whenever the addons' tags are in the
// input: an own-username listing returns it (1 item), every other request returns none. 5161 is no
// other value the world binds, so its presence in the statement's arguments can only come from the
// addons.

// ownWorld is the test world with the model tagged 5161 (a default-addon people tag) and the username
// `viewer_a` resolving to user 4242.
func ownWorld() *testWorld {
	w := newTestWorld()
	cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
	w.entries[KeyModelTags+":5001"] = append(meta("modelId", int64(5001), "tagIds", []any{int64(11), int64(5161)}), cached)
	w.entries[KeyBasicTags+":5161"] = append(meta("id", int64(5161), "name", "person"), cached)
	return w
}

func bindsPeopleTag(w *testWorld) bool {
	for _, call := range w.modelArgs {
		for _, a := range call {
			if fmt.Sprint(a) == "5161" {
				return true
			}
		}
	}
	return false
}

func TestServeListOwnUsername(t *testing.T) {
	viewerA := &ListViewer{ID: 4242, Username: "Viewer_A"}
	for _, c := range []struct {
		name     string
		on       bool
		viewer   *ListViewer
		query    string
		reason   string // "" = answered
		items    int
		own      bool // Answer.OwnUsername
		bindsTag bool // the addons' 5161 bound into the statement
	}{
		{"on: the viewer's own username, the addon tags left out", true, viewerA, "username=viewer_a", "", 1, true, false},
		{"on: as typed, slugified to the viewer's", true, viewerA, "username=Viewer%20A", "", 1, true, false},
		{"on: another user's username keeps the addon tags", true, viewerA, "username=artist_one", "", 0, false, true},
		{"on: no username filter keeps the addon tags", true, viewerA, "", "", 0, false, true},
		{"on: signed out, the same username keeps the addon tags", true, nil, "username=viewer_a", "", 0, false, true},
		{"on: a non-ASCII viewer username is not the filter: answered, the addon tags kept", true, &ListViewer{ID: 4242, Username: "Vïewer_A"}, "username=vewer_a", "", 0, false, true},
		{"on: a Kelvin-sign viewer username lowers to the filter: the addon tags left out", true, &ListViewer{ID: 4242, Username: "\u212Aelvin"}, "username=kelvin", "", 1, true, false},
		{"off: the viewer's own username: today's hand-back", false, viewerA, "username=viewer_a", "v1-models-signed-in-own-username", 0, false, false},
		{"off: another user's username: unchanged", false, viewerA, "username=artist_one", "", 0, false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := ownWorld()
			w.usernames["viewer_a"] = 4242
			w.usernames["artist_one"] = 1001
			// The filters the non-ASCII rows name (the lookup finds a user for each, as for viewer_a).
			w.usernames["vewer_a"] = 4242
			w.usernames["kelvin"] = 4242
			d := w.deps(t)
			d.Config.ServeOwnUsername = c.on
			ans, err := ServeList(context.Background(), d, d.Sources,
				ListRequest{Query: c.query, Path: "/api/v1/models", Host: "site.example.test", Viewer: c.viewer})
			if got := reason(err); got != c.reason || (err != nil && got == "") {
				t.Fatalf("ServeList = %v (%q), want %q", err, got, c.reason)
			}
			if c.reason != "" {
				if len(w.modelArgs) != 0 {
					t.Fatalf("a hand-back ran %d model statements, want 0", len(w.modelArgs))
				}
				return
			}
			items, _ := getVal(ans.Body, "items").([]any)
			if len(items) != c.items {
				t.Fatalf("items %d, want %d", len(items), c.items)
			}
			if ans.OwnUsername != c.own {
				t.Fatalf("OwnUsername %v, want %v", ans.OwnUsername, c.own)
			}
			if got := bindsPeopleTag(w); got != c.bindsTag {
				t.Fatalf("5161 bound into the statement: %v, want %v", got, c.bindsTag)
			}
		})
	}
}

// ownUsername is isViewerUsername exactly for an ASCII viewer username, and false for every other.
func TestOwnUsername(t *testing.T) {
	v := &ListViewer{ID: 5, Username: "Viewer_A"}
	for _, c := range []struct {
		viewer   *ListViewer
		username string
		want     bool
	}{
		{v, "viewer_a", true},
		{v, "viewer_b", false},
		{v, "", false},
		{nil, "viewer_a", false},
		{&ListViewer{ID: 5, Username: "Vïewer"}, "vewer", false},
		{&ListViewer{ID: 5, Username: "\u212Aelvin"}, "kelvin", true},
		{&ListViewer{ID: 5, Username: "\u0130x"}, "ix", false},
		{&ListViewer{ID: 5, Username: "\u212Aelvin"}, "elvin", false},
		{&ListViewer{ID: 5}, "x", false},
	} {
		if got := ownUsername(c.viewer, c.username); got != c.want {
			t.Errorf("%+v / %q: %v, want %v", c.viewer, c.username, got, c.want)
		}
	}
}
