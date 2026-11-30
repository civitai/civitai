package feed

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The model read of GalleryStore.Withheld before the owner-only rule (feed-go-v0.0.61), and with it.
const (
	withheldSQLOff = `SELECT "userId", mode::text FROM "Model" WHERE id = ANY($1::int[])`
	withheldSQLOn  = `SELECT "userId", mode::text, poi FROM "Model" WHERE id = ANY($1::int[])`
)

// galleryModelRow is one "Model" row the gallery gates read.
type galleryModelRow struct {
	owner int
	mode  any // nil = live
	poi   bool
}

// recordingGallery is a GalleryStore over models whose replica records each query's SQL text and
// binds, answering the column list the query asks for.
func recordingGallery(on bool, models map[int]galleryModelRow) (*GalleryStore, *[]string, *[][]any) {
	var sqls []string
	var binds [][]any
	db := &testkit.DB{Routes: []testkit.Route{{Match: `FROM "Model"`, SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		sqls, binds = append(sqls, sql), append(binds, args)
		withPoi := strings.Contains(sql, "poi")
		var out [][]any
		for _, id := range args[0].([]int) {
			m, ok := models[id]
			if !ok {
				continue
			}
			if withPoi {
				out = append(out, []any{m.owner, m.mode, m.poi})
			} else {
				out = append(out, []any{m.owner, m.mode})
			}
		}
		if withPoi {
			return testkit.NewRows([]string{"userId", "mode", "poi"}, out...), nil
		}
		return testkit.NewRows([]string{"userId", "mode"}, out...), nil
	}}}}
	return &GalleryStore{DB: db, PostModelVisibility: on}, &sqls, &binds
}

// FEED_GO_POST_MODEL_VISIBILITY off, Withheld is feed-go-v0.0.61's: the same SQL text and binds, and
// only a taken-down model the viewer does not own is withheld. On, an owner-only model is withheld
// from everyone but its owner.
func TestGalleryWithheldPostModelVisibilitySwitch(t *testing.T) {
	models := map[int]galleryModelRow{
		301: {owner: 41, poi: true},
		302: {owner: 42, mode: "TakenDown"},
		303: {owner: 43},
	}
	cases := []struct {
		models  []int
		viewer  int
		off, on bool
	}{
		{[]int{301}, 0, false, true},
		{[]int{301}, 77, false, true},
		{[]int{303, 301}, 77, false, true},
		{[]int{301}, 41, false, false}, // the owner-only model's owner
		{[]int{302}, 0, true, true},
		{[]int{302}, 42, false, false}, // the taken-down model's owner
		{[]int{303}, 77, false, false},
	}
	for _, c := range cases {
		for _, on := range []bool{false, true} {
			g, sqls, binds := recordingGallery(on, models)
			got, err := g.Withheld(context.Background(), c.models, c.viewer)
			if err != nil {
				t.Fatal(err)
			}
			want, wantSQL := c.off, withheldSQLOff
			if on {
				want, wantSQL = c.on, withheldSQLOn
			}
			if got != want {
				t.Errorf("switch %v: withheld(%v, %d) = %v, want %v", on, c.models, c.viewer, got, want)
			}
			if !reflect.DeepEqual(*sqls, []string{wantSQL}) {
				t.Errorf("switch %v: withheld(%v, %d) queried %q, want %q", on, c.models, c.viewer, *sqls, wantSQL)
			}
			if !reflect.DeepEqual(*binds, [][]any{{c.models}}) {
				t.Errorf("switch %v: withheld(%v, %d) bound %v, want [[%v]]", on, c.models, c.viewer, *binds, c.models)
			}
		}
	}
}

// postWithheldCalls counts the queries GalleryStore.PostWithheld made on the fixture's replica.
func postWithheldCalls(f *infFixture) int {
	n := 0
	for _, sql := range f.deps.DB.(*testkit.DB).Calls {
		if strings.Contains(sql, `SELECT p."userId", m."userId"`) {
			n++
		}
	}
	return n
}

// FEED_GO_POST_MODEL_VISIBILITY off, image.getInfinite serves an owner-only model's images as
// feed-go-v0.0.61 did: to a stranger and to a post's author alike, by post and by version, without
// asking for any post's author.
func TestServeInfinitePostModelVisibilityOff(t *testing.T) {
	cases := []struct {
		name   string
		m      map[string]any
		viewer *Viewer
	}{
		{"a post, to a stranger", map[string]any{"postId": num("700")}, &Viewer{ID: 7}},
		{"a post, to its author", map[string]any{"postId": num("700")}, &Viewer{ID: 8}},
		{"a post, signed out", map[string]any{"postId": num("700")}, nil},
		{"a version, to a stranger", map[string]any{"modelVersionId": num("60")}, &Viewer{ID: 7}},
		{"a version and a post, to the post's author", map[string]any{"modelVersionId": num("60"), "postId": num("700")}, &Viewer{ID: 8}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newInfFixture(t)
			f.deps.Gallery.PostModelVisibility = false
			f.models[50], f.poi[50], f.authors[700] = "", true, 8
			f.cache.SetString("model:gallery-settings:50", []byte(`{"sfwHeld":false,"pinnedPosts":{}}`))
			f.rows = []RawImage{infRow(21, 700)}
			j, _, _, err := serveInf(t, f, c.m, InfiniteRequest{Cap: 1, Viewer: c.viewer})
			if err != nil {
				t.Fatal(err)
			}
			if got := itemIDs(j); !reflect.DeepEqual(got, []float64{21}) {
				t.Fatalf("got %v, want the owner-only model's image served", got)
			}
			if n := postWithheldCalls(f); n != 0 {
				t.Fatalf("asked PostWithheld %d times, want none", n)
			}
		})
	}
	// A taken-down model is still withheld from a stranger with the switch off.
	f := newInfFixture(t)
	f.deps.Gallery.PostModelVisibility = false
	f.models[50] = "TakenDown"
	f.rows = []RawImage{infRow(21, 700)}
	j, _, _, err := serveInf(t, f, map[string]any{"postId": num("700")}, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 7}})
	if err != nil {
		t.Fatal(err)
	}
	if got := itemIDs(j); len(got) != 0 {
		t.Fatalf("taken down, switch off: got %v, want none", got)
	}
}
