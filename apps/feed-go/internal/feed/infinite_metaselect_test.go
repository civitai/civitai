package feed

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

var metaSelectOn = InfinitePorts{MetaSelect: true}

// FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT off (the default): 'metaSelect' is the input-include
// fallback, as before. On, it is read (InfiniteInput.MetaSelect) and the rest of the list parses as
// without it; any other unknown include still falls back. The caller's map is not edited.
func TestParseInfiniteMetaSelect(t *testing.T) {
	if _, err := ParseInfinite(parseObj(t, `{"include":["cosmetics","metaSelect"]}`)); fallback.Reason(err) != "input-include" {
		t.Fatalf("off: %v, want input-include", err)
	}
	for input, base := range map[string]string{
		`{"include":["cosmetics","metaSelect"],"limit":3}`:                       `{"include":["cosmetics"],"limit":3}`,
		`{"include":["metaSelect","tagIds","profilePictures","metaSelect"]}`:     `{"include":["tagIds","profilePictures"]}`,
		`{"include":["metaSelect","count","cosmetics"],"sort":"Most Reactions"}`: `{"include":["cosmetics"],"sort":"Most Reactions"}`,
	} {
		m := parseObj(t, input)
		got, err := ParseInfiniteWith(m, metaSelectOn)
		if err != nil {
			t.Errorf("%s: %v", input, err)
			continue
		}
		want, err := ParseInfiniteWith(parseObj(t, base), metaSelectOn)
		if err != nil {
			t.Fatal(err)
		}
		if !got.MetaSelect || want.MetaSelect {
			t.Errorf("%s: MetaSelect %v (base %v), want true (false)", input, got.MetaSelect, want.MetaSelect)
		}
		want.MetaSelect = true
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %+v, want %+v", input, *got, *want)
		}
		if fresh := parseObj(t, input); !reflect.DeepEqual(m, fresh) {
			t.Errorf("%s: input edited to %v", input, m)
		}
	}
	if _, err := ParseInfiniteWith(parseObj(t, `{"include":["metaSelect","notAnInclude"]}`), metaSelectOn); fallback.Reason(err) != "input-include" {
		t.Errorf("another unknown include: %v, want input-include", err)
	}
	if in, err := ParseInfiniteWith(parseObj(t, `{"include":["cosmetics"]}`), metaSelectOn); err != nil || in.MetaSelect {
		t.Errorf("no metaSelect: %+v %v, want MetaSelect false", in, err)
	}
}

// With 'metaSelect' the page asks the hydrator for the image-meta values and keeps them; without it
// neither.
func TestHydrateRowsMetaSelect(t *testing.T) {
	rows := []RawImage{{ID: 11, UserID: 100, Type: "image"}}
	meta := map[int]any{11: superjson.Object{{Key: "id", Val: int64(11)}, {Key: "meta", Val: superjson.Object{{Key: "steps", Val: int64(9)}}}}}
	h := &recordingHydrator{page: &hydrate.Page{Meta: meta}}
	hy, err := hydrateRows(context.Background(), h, rows, Viewer{}, 0, nil, includes{metaSelect: true})
	if err != nil {
		t.Fatal(err)
	}
	if !h.req.MetaSelect || !reflect.DeepEqual(hy.Meta, meta) {
		t.Fatalf("on: asked %v, meta %v; want asked and kept", h.req.MetaSelect, hy.Meta)
	}
	h = &recordingHydrator{page: &hydrate.Page{Meta: meta}}
	if hy, err = hydrateRows(context.Background(), h, rows, Viewer{}, 0, nil, includes{}); err != nil {
		t.Fatal(err)
	}
	if h.req.MetaSelect || hy.Meta != nil {
		t.Fatalf("off: asked %v, meta %v; want neither", h.req.MetaSelect, hy.Meta)
	}
}

// `meta: imageMeta?.[i.id] ?? null`: the fetched value where there is one, null otherwise (no
// 'metaSelect', or no entry), in place after `restricted`.
func TestBuildInfiniteImagesMeta(t *testing.T) {
	r1, r2 := infRow(11, 100), infRow(12, 100)
	entry := superjson.Object{{Key: "id", Val: int64(11)}, {Key: "meta", Val: superjson.Object{{Key: "steps", Val: int64(9)}}}}
	hy := &Hydrated{Meta: map[int]any{11: entry}}
	images := BuildInfiniteImages([]RawImage{r1, r2}, hy, Viewer{}, published.Add(time.Hour))
	if len(images) != 2 {
		t.Fatalf("images = %d", len(images))
	}
	if v, ok := images[0].Wire.Get("meta"); !ok || !reflect.DeepEqual(v, entry) {
		t.Errorf("image 11 meta = %v, want its entry", v)
	}
	if v, ok := images[1].Wire.Get("meta"); !ok || v != nil {
		t.Errorf("image 12 meta = %v, want null", v)
	}
	if v, _ := BuildInfiniteImages([]RawImage{r1}, &Hydrated{}, Viewer{}, published.Add(time.Hour))[0].Wire.Get("meta"); v != nil {
		t.Errorf("without metaSelect meta = %v, want null", v)
	}
}
