package v1models

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// primaryBookmarks is the primary's answer to favoritesModelMissing's read (ensureBookmarkCollection's
// dbWrite.collection.findFirst for the Model type): rows of ids, or a failure; calls counts the reads.
type primaryBookmarks struct {
	rows  [][]any
	fail  bool
	calls int
}

func (p *primaryBookmarks) db() *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "Collection" WHERE "userId" = $1 AND "type" = 'Model'::"CollectionType" AND "mode" = 'Bookmark'::"CollectionMode" LIMIT 1`,
			Rows: func(args []any) (*testkit.Rows, error) {
				p.calls++
				if p.fail {
					return nil, errors.New("primary down")
				}
				if !reflect.DeepEqual(args, []any{42}) {
					return nil, errors.New("read for the wrong user")
				}
				return testkit.NewRows([]string{"id"}, p.rows...), nil
			}},
	}}
}

// FEED_GO_V1_MODELS_SERVE_FAVORITES_MISSING (Config.ServeFavoritesMissing). getUserBookmarkCollections
// (src/server/services/user.service.ts before civitai#11218) created a missing Article or Model bookmark
// collection, ensureBookmarkCollection reading the primary first, and the handler listed the Model
// one's items:
//   - no Model one on the replica nor the primary: created empty, so the empty list
//     (NoFavoritesCollection: a collection no row has);
//   - no Model one on the replica, one on the primary (lag): still handed back;
//   - only the Article one missing: the Model one's list, unchanged by the write.
//
// Off, or without a primary, every case is the hand-back it was (red at the base for the three
// answered rows: ErrFavoritesMissing whatever the switch).
func TestReadOwnListsFavoritesMissing(t *testing.T) {
	viewer := &ListViewer{ID: 42}
	cases := []struct {
		name      string
		on        bool
		primary   *primaryBookmarks
		bookmarks [][]any
		owner     []any
		reason    string
		want      int
		primaryN  int
	}{
		{"none anywhere, on", true, &primaryBookmarks{}, nil, nil, "", NoFavoritesCollection, 1},
		{"only an Article one, none on the primary, on", true, &primaryBookmarks{}, [][]any{{11, "Article"}}, nil, "", NoFavoritesCollection, 1},
		{"Model on the primary only (lag), on", true, &primaryBookmarks{rows: [][]any{{77}}}, nil, nil, ErrFavoritesMissing, 0, 1},
		{"the primary read failed, on", true, &primaryBookmarks{fail: true}, nil, nil, ErrFavoritesMissing, 0, 1},
		{"Article missing only, on: the Model list", true, &primaryBookmarks{}, [][]any{{12, "Model"}}, []any{42}, "", 12, 0},
		{"none anywhere, off", false, &primaryBookmarks{}, nil, nil, ErrFavoritesMissing, 0, 0},
		{"Article missing only, off", false, &primaryBookmarks{}, [][]any{{12, "Model"}}, []any{42}, ErrFavoritesMissing, 0, 0},
		{"none anywhere, on, no primary", true, nil, nil, nil, ErrFavoritesMissing, 0, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			d := &Deps{DB: ownListDB{bookmarks: c.bookmarks, owner: c.owner}.db(), Config: Config{ServeFavoritesMissing: c.on}}
			if c.primary != nil {
				d.Primary = c.primary.db()
			}
			got, err := d.readOwnLists(context.Background(), &ListInput{Favorites: true}, viewer)
			if reason(err) != c.reason {
				t.Fatalf("reason %q (%v), want %q", reason(err), err, c.reason)
			}
			if got.collectionID != c.want {
				t.Fatalf("collection %d, want %d", got.collectionID, c.want)
			}
			if c.primary != nil && c.primary.calls != c.primaryN {
				t.Fatalf("%d primary reads, want %d", c.primary.calls, c.primaryN)
			}
		})
	}
}

// The empty favorites list reads the items of NoFavoritesCollection: the statement keeps the
// collection's EXISTS (so not the unfiltered catalogue) bound to an id no row has, and the private
// versions stay listed as for any favorites list (hidePrivateModels false).
func TestNoFavoritesCollectionStatement(t *testing.T) {
	raw := &RawInput{}
	ownLists{collectionID: NoFavoritesCollection, viewerID: 42}.apply(raw)
	if raw.CollectionID != -1 || raw.CollectionViewerID != 42 {
		t.Fatalf("raw %+v, want collection -1 for viewer 42", raw)
	}
	if hidePrivateModels(&ListInput{Favorites: true}, raw) {
		t.Fatal("an empty favorites list hides private models; getModelsRaw's collectionId is truthy")
	}
}

// FEED_GO_V1_MODELS_ANSWER_SEARCH_BUSY (Config.AnswerSearchBusy): a search the guard refused is the
// handler's transient-search 503, byte for byte (`no-store`, `Retry-After: 2`); off it is the
// `v1-models-query` hand-back with no answer (red at the base: no answer either way).
func TestSearchRejectedAnswer(t *testing.T) {
	off := ErrSearchBusy(false)
	if reason(off) != "v1-models-query" {
		t.Fatalf("off: %q", reason(off))
	}
	if _, ok := nodeanswer.From(off); ok {
		t.Fatal("off: carries an answer")
	}
	on := ErrSearchBusy(true)
	if reason(on) != "v1-models-query" {
		t.Fatalf("on: reason %q, want v1-models-query (still counted)", reason(on))
	}
	a, ok := nodeanswer.From(on)
	if !ok {
		t.Fatal("on: no answer")
	}
	const body = "{\"error\":\"Model search is temporarily overloaded \u2014 please retry.\"}"
	if a.Kind != nodeanswer.V1ModelsSearchOverloaded || a.Status != 503 || string(a.Body) != body ||
		a.CacheControl != "no-store" || a.RetryAfter != "2" {
		t.Fatalf("on: %+v", a)
	}
}
