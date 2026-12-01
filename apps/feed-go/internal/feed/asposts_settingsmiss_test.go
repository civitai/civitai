package feed

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// rebuildHolds is the gallery-settings rebuild: the hold of each model it holds a row for, and, with
// written set, the whole entry written back (as the `gallery-settings` write-back does).
type rebuildHolds struct {
	holds   map[int]hydrate.GalleryHold
	written map[int]string
	cache   *testkit.Redis
	calls   int
}

func (f *rebuildHolds) GalleryHolds(_ context.Context, ids []int) (map[int]hydrate.GalleryHold, error) {
	f.calls++
	out := map[int]hydrate.GalleryHold{}
	for _, id := range ids {
		if h, ok := f.holds[id]; ok {
			out[id] = h
		}
		if v, ok := f.written[id]; ok {
			f.cache.SetString(hydrate.GallerySettingsKey("", id), []byte(v))
		}
	}
	return out, nil
}

// missGallery serves a version gallery (model 2116701, version 2116601) whose settings key is absent,
// on the feed path; the fake feed answers 400, so a served request ends in feed-status after its call.
func missGallery(t *testing.T, input string, ports GalleryPorts, holds *rebuildHolds, viewer *Viewer) (*fakeFeed, []string, error) {
	t.Helper()
	cache := testkit.NewRedis()
	var pinned []string
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `SELECT "modelId" FROM "ModelVersion" WHERE id = $1`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"modelId"}, []any{2116701}), nil
		}},
		{Match: `SELECT "userId" FROM "Model" WHERE id = $1`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"userId"}, []any{2116901}), nil
		}},
		{Match: `SELECT "userId", mode::text, poi FROM "Model"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"userId", "mode", "poi"}, []any{2116901, nil, false}), nil
		}},
		{Match: `"cursorId"`, SQLRows: func(sql string, _ []any) (*testkit.Rows, error) {
			pinned = append(pinned, sql)
			return testkit.NewRows(nil), nil
		}},
	}}
	feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
	d := &Deps{DB: db, Feed: feed, Gallery: &GalleryStore{Cache: cache, DB: db}, Hydrator: &recordingHydrator{page: &hydrate.Page{}},
		Config: Config{ImageIndexFeed: true, CreatorPromotions: PromotionsOff, Gallery: ports}, Now: func() time.Time { return time.Unix(0, 0) }}
	if holds != nil {
		holds.cache = cache
		d.GalleryHolds = holds
	}
	in, err := ParseGallery(parseObj(t, input), ports)
	if err != nil {
		t.Fatalf("%s: parse: %v", input, err)
	}
	_, err = Serve(context.Background(), d, Request{Input: in, Viewer: viewer})
	return feed, pinned, err
}

const (
	missPage1 = `{"modelId":2116701,"modelVersionId":2116601,"limit":10}`
	missPage2 = `{"modelId":2116701,"modelVersionId":2116601,"limit":10,"cursor":"feed:1700:20"}`
)

// Off (the default), a miss falls back as before the port. An invariant guard.
func TestGallerySettingsMissPortOffFallsBackAsBefore(t *testing.T) {
	holds := &rebuildHolds{holds: map[int]hydrate.GalleryHold{2116701: {Held: false}}}
	if feed, _, err := missGallery(t, missPage2, GalleryPorts{}, holds, nil); fallback.Reason(err) != "gallery-settings-miss" || len(feed.queries) != 0 || holds.calls != 0 {
		t.Fatalf("off: err %v, feed %v, rebuilds %d; want gallery-settings-miss, nothing else", err, feed.queries, holds.calls)
	}
}

// With the entry written back the rebuilt settings are read as any other: the first page's pinned
// posts come from them.
func TestGallerySettingsMissWrittenBack(t *testing.T) {
	holds := &rebuildHolds{
		holds:   map[int]hydrate.GalleryHold{2116701: {Held: false}},
		written: map[int]string{2116701: `{"sfwHeld":false,"pinnedPosts":{"2116601":[2116501]},"hiddenImages":{}}`},
	}
	feed, pinned, err := missGallery(t, missPage1, GalleryPorts{SettingsMiss: true}, holds, nil)
	if fallback.Reason(err) != "feed-status" || len(feed.queries) != 1 || holds.calls != 1 {
		t.Fatalf("err %v, feed %v, rebuilds %d; want one rebuild and one feed call", err, feed.queries, holds.calls)
	}
	if len(pinned) != 1 || !strings.Contains(pinned[0], `i."postId" = ANY(`) {
		t.Fatalf("pinned SQL %v: want the written entry's pinned post fetched", pinned)
	}
}

// Without write-back only the hold is known: it answers a later page (no pinned posts there), held to
// the model's level; the first page of a version (its pinned posts) and the hidden view still fall back.
func TestGallerySettingsMissHoldOnly(t *testing.T) {
	held := &rebuildHolds{holds: map[int]hydrate.GalleryHold{2116701: {Held: true, Level: 1}}}
	feed, _, err := missGallery(t, missPage2, GalleryPorts{SettingsMiss: true}, held, &Viewer{ID: 2116902})
	if fallback.Reason(err) != "feed-status" || len(feed.queries) != 1 || !strings.HasPrefix(feed.queries[0], "levels=1&") {
		t.Fatalf("later page: err %v, feed %v; want one call held to level 1", err, feed.queries)
	}
	for _, c := range []struct {
		name, input string
		ports       GalleryPorts
	}{
		{"the first page", missPage1, GalleryPorts{SettingsMiss: true}},
		{"the hidden view", `{"modelId":2116701,"modelVersionId":2116601,"limit":10,"cursor":"feed:1700:20","hidden":true}`, GalleryPorts{SettingsMiss: true, Hidden: true}},
	} {
		holds := &rebuildHolds{holds: map[int]hydrate.GalleryHold{2116701: {Held: false}}}
		if feed, _, err := missGallery(t, c.input, c.ports, holds, &Viewer{ID: 2116901}); fallback.Reason(err) != "gallery-settings-miss" || len(feed.queries) != 0 || holds.calls != 1 {
			t.Errorf("%s: err %v, feed %v, rebuilds %d; want gallery-settings-miss after one rebuild", c.name, err, feed.queries, holds.calls)
		}
	}
	// A model the rebuild finds no row for has no settings (Node's null): nothing held.
	none := &rebuildHolds{holds: map[int]hydrate.GalleryHold{}}
	if feed, _, err := missGallery(t, missPage2, GalleryPorts{SettingsMiss: true}, none, &Viewer{ID: 2116902}); fallback.Reason(err) != "feed-status" || len(feed.queries) != 1 || strings.HasPrefix(feed.queries[0], "levels=1&") {
		t.Fatalf("no row: err %v, feed %v; want one call, not held", err, feed.queries)
	}
}
