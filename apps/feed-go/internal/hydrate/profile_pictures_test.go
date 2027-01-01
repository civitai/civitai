package hydrate

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Every id answered by the cache: the record as cached (keys in their order, cachedAt dropped), its
// server-owned metadata keys stripped; a notFound marker absent; zeros and duplicates dropped; the
// replica never asked.
func TestViewerProfilePictures(t *testing.T) {
	s, db := commentAuthorsSources(t, map[string]map[string]any{
		key(KeyProfilePictures, 2): {"id": 9102, "userId": 2, "url": "u2", "metadata": map[string]any{"a": 1, "ruleId": "r", "z": 2}, "cachedAt": 5},
		key(KeyProfilePictures, 3): {"userId": 3, "notFound": true},
		key(KeyProfilePictures, 4): {"id": 9104, "userId": 4, "metadata": nil},
	})
	got, err := s.ViewerProfilePictures(context.Background(), []int{2, 3, 0, 4, 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(db.Calls) != 0 {
		t.Errorf("replica reads %v, want none", db.Calls)
	}
	if len(got) != 2 {
		t.Fatalf("pictures %v, want users 2 and 4", got)
	}
	for id, want := range map[int]string{
		2: `{"json":{"id":9102,"metadata":{"a":1,"z":2},"url":"u2","userId":2}}`,
		4: `{"json":{"id":9104,"metadata":null,"userId":4}}`,
	} {
		b, err := superjson.Serialize(got[id])
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != want {
			t.Errorf("user %d: %s, want %s", id, b, want)
		}
	}
}

// What the cache does not answer as Node's fetch would hand it back: a miss (the app looks it up and
// fills it), an entry filed under another user, an entry carrying a field imageForViewer rewrites.
func TestViewerProfilePicturesHandsBack(t *testing.T) {
	for name, c := range map[string]struct {
		entries map[string]map[string]any
		reason  string
	}{
		"a miss": {map[string]map[string]any{
			key(KeyProfilePictures, 2): {"id": 1, "userId": 2},
		}, ReasonProfilePictureMiss},
		"another user's entry": {map[string]map[string]any{
			key(KeyProfilePictures, 2): {"id": 1, "userId": 2},
			key(KeyProfilePictures, 5): {"id": 1, "userId": 6},
		}, ReasonProfilePictureID},
		"no userId": {map[string]map[string]any{
			key(KeyProfilePictures, 2): {"id": 1, "userId": 2},
			key(KeyProfilePictures, 5): {"id": 1},
		}, ReasonProfilePictureID},
		"needsReview": {map[string]map[string]any{
			key(KeyProfilePictures, 2): {"id": 1, "userId": 2},
			key(KeyProfilePictures, 5): {"id": 1, "userId": 5, "needsReview": "csam"},
		}, ReasonProfilePictureShape},
		"blockedFor": {map[string]map[string]any{
			key(KeyProfilePictures, 2): {"id": 1, "userId": 2},
			key(KeyProfilePictures, 5): {"id": 1, "userId": 5, "blockedFor": "tos"},
		}, ReasonProfilePictureShape},
	} {
		s, db := commentAuthorsSources(t, c.entries)
		got, err := s.ViewerProfilePictures(context.Background(), []int{2, 5})
		if fallback.Reason(err) != c.reason || got != nil {
			t.Errorf("%s: %v, %v; want %s", name, got, err, c.reason)
		}
		if len(db.Calls) != 0 {
			t.Errorf("%s: replica reads %v, want none", name, db.Calls)
		}
	}
	// Control: the same ids, both cached and well formed, are answered.
	s, _ := commentAuthorsSources(t, map[string]map[string]any{
		key(KeyProfilePictures, 2): {"id": 1, "userId": 2},
		key(KeyProfilePictures, 5): {"id": 1, "userId": 5},
	})
	if got, err := s.ViewerProfilePictures(context.Background(), []int{2, 5}); err != nil || len(got) != 2 {
		t.Errorf("control: %v, %v", got, err)
	}
}
