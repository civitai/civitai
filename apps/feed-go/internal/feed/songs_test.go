package feed

import (
	"strconv"
	"strings"
	"testing"
)

const (
	songsHiddenSQL      = `i."type" != 'audio'`
	songsHiddenOwnerSQL = `(i."type" != 'audio' OR i."userId" = $`
)

// songsHiddenSql (getAllImagesUncaptured): no song but the viewer's own, right after the types
// clause; a viewer who can see songs (moderator, or the `music` flag) gets no clause.
func TestBuildSongsHidden(t *testing.T) {
	b := (&ImagesQuery{Limit: 5, Sort: SortNewest, BrowsingLevel: 1, Types: []string{"audio"}, ViewerID: 7}).Build()
	types := strings.Index(b.SQL, `i.type = ANY($`)
	songs := strings.Index(b.SQL, songsHiddenOwnerSQL)
	if types < 0 || songs < 0 || types >= songs {
		t.Fatalf("clause order types %d, songs %d:\n%s", types, songs, b.SQL)
	}
	n, err := strconv.Atoi(strings.SplitN(b.SQL[songs+len(songsHiddenOwnerSQL):], ")", 2)[0])
	if err != nil || n < 1 || n > len(b.Args) || b.Args[n-1] != any(7) {
		t.Fatalf("the owner carve-out does not bind the viewer: $%d of %v", n, b.Args)
	}

	b = (&ImagesQuery{Limit: 5, Sort: SortNewest, BrowsingLevel: 1}).Build()
	if !strings.Contains(b.SQL, songsHiddenSQL) || strings.Contains(b.SQL, songsHiddenOwnerSQL) {
		t.Fatalf("signed out: want the bare clause:\n%s", b.SQL)
	}

	// The availability clause already binds the viewer, so a model gallery keeps the owner carve-out.
	b = (&ImagesQuery{Limit: 5, BrowsingLevel: 1, ModelVersionID: 60, ViewerID: 7}).Build()
	if !strings.Contains(b.SQL, songsHiddenOwnerSQL) {
		t.Fatalf("model gallery: want the owner carve-out:\n%s", b.SQL)
	}

	b = (&ImagesQuery{Limit: 5, Sort: SortNewest, BrowsingLevel: 1, ViewerID: 7, CanSeeSongs: true}).Build()
	if strings.Contains(b.SQL, songsHiddenSQL) {
		t.Fatalf("music flag: want no song clause:\n%s", b.SQL)
	}

	b = (&ImagesQuery{Limit: 5, Sort: SortNewest, BrowsingLevel: 1, ViewerID: 7, IsModerator: true}).Build()
	if strings.Contains(b.SQL, songsHiddenSQL) {
		t.Fatalf("moderator: want no song clause:\n%s", b.SQL)
	}
}

// A signed-out image.getInfinite (the /music feed) serves songs when the `music` flag is on for
// `anonymous` (canSeeSongs(undefined)), and hides them when it is off.
func TestServeInfiniteSignedOutSongs(t *testing.T) {
	for _, c := range []struct {
		flag   bool
		hidden bool
	}{{true, false}, {false, true}} {
		f := newInfFixture(t)
		f.rows = []RawImage{infRow(31, 702)}
		if _, _, _, err := serveInf(t, f, map[string]any{"reactions": []any{"Like"}, "types": []any{"audio"}}, InfiniteRequest{SignedOutCanSeeSongs: c.flag}); err != nil {
			t.Fatalf("flag %v: %v", c.flag, err)
		}
		if len(f.sql) != 1 {
			t.Fatalf("flag %v: %d page queries, want 1", c.flag, len(f.sql))
		}
		if got := strings.Contains(f.sql[0], songsHiddenSQL); got != c.hidden {
			t.Fatalf("flag %v: audio clause %v, want %v:\n%s", c.flag, got, c.hidden, f.sql[0])
		}
	}
}
