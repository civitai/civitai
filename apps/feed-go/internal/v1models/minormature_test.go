package v1models

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// getImagesForModelVersionCache's appendFn drops, for every viewer, a showcase image the minor content
// rule restricts, before any other showcase filter. The addons here carry no minor exclusion, so the
// rule alone decides: 8002 (minor-flagged, R) is left out; 8001 (PG), 8003 (minor-flagged, PG-13) and
// 8004 (unflagged, R) stay.
func TestServeDetailLeavesOutMinorMatureShowcaseImages(t *testing.T) {
	w := newTestWorld()
	cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
	w.entries[hydrate.KeyVersionImages+":6001"] = append(meta("modelVersionId", int64(6001), "images", []any{
		meta("id", int64(8001), "url", "u1", "nsfwLevel", int64(1), "type", "image", "poi", false, "minor", false),
		meta("id", int64(8002), "url", "u2", "nsfwLevel", int64(4), "type", "image", "poi", false, "minor", true),
		meta("id", int64(8003), "url", "u3", "nsfwLevel", int64(2), "type", "image", "poi", false, "minor", true),
		meta("id", int64(8004), "url", "u4", "nsfwLevel", int64(4), "type", "image", "poi", false, "minor", false),
	}), cached)
	for _, id := range []string{"8002", "8003", "8004"} {
		w.entries[hydrate.KeyTagIDs+":"+id] = append(meta("imageId", int64(0), "tags", []any{int64(1)}), cached)
	}
	d := w.deps(t)
	w.sys.SetString("system:browsing-setting-addons", []byte(`[{"type":"some","nsfwLevels":[1,2,4,8,16],"disablePoi":true,"excludedTagIds":[9901]}]`))
	ans, err := ServeDetail(context.Background(), d, DetailRequest{ID: "5001"})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	body, err := superjson.Plain(ans.Body)
	if err != nil {
		t.Fatal(err)
	}
	for _, kept := range []string{`/u1/original=true/8001.jpeg`, `/u3/original=true/8003.jpeg`, `/u4/original=true/8004.jpeg`} {
		if !strings.Contains(string(body), kept) {
			t.Errorf("body lacks %s:\n%s", kept, body)
		}
	}
	if strings.Contains(string(body), `"id":8002`) || strings.Contains(string(body), `/u2/`) {
		t.Errorf("the minor-flagged R image 8002 is served:\n%s", body)
	}
}

// The same read keeps only the showcase images at a selectable level.
func TestServeDetailShowcaseLevels(t *testing.T) {
	w := newTestWorld()
	cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
	w.entries[hydrate.KeyVersionImages+":6001"] = append(meta("modelVersionId", int64(6001), "images", []any{
		meta("id", int64(8001), "url", "u1", "nsfwLevel", int64(1), "type", "image", "poi", false, "minor", false),
		meta("id", int64(8005), "url", "u5", "nsfwLevel", int64(32), "type", "image", "poi", false, "minor", false),
	}), cached)
	w.entries[hydrate.KeyTagIDs+":8005"] = append(meta("imageId", int64(0), "tags", []any{int64(1)}), cached)
	d := w.deps(t)
	w.sys.SetString("system:browsing-setting-addons", []byte(`[{"type":"some","nsfwLevels":[1,2,4,8,16],"disablePoi":true,"excludedTagIds":[9901]}]`))
	ans, err := ServeDetail(context.Background(), d, DetailRequest{ID: "5001"})
	if err != nil {
		t.Fatalf("serve: %v (%s)", err, reason(err))
	}
	body, err := superjson.Plain(ans.Body)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), `/u1/original=true/8001.jpeg`) {
		t.Errorf("body lacks 8001:\n%s", body)
	}
	if strings.Contains(string(body), `/u5/`) {
		t.Errorf("8005 is served:\n%s", body)
	}

	// The list with nsfw=true passes every image level through, so only the read mask keeps 8005 out;
	// 8006 (X) shows the pass-through works.
	w = newTestWorld()
	w.usernames["artist_one"] = 1001
	w.entries[hydrate.KeyVersionImages+":6001"] = append(meta("modelVersionId", int64(6001), "images", []any{
		meta("id", int64(8001), "url", "u1", "nsfwLevel", int64(1), "type", "image", "poi", false, "minor", false),
		meta("id", int64(8005), "url", "u5", "nsfwLevel", int64(32), "type", "image", "poi", false, "minor", false),
		meta("id", int64(8006), "url", "u6", "nsfwLevel", int64(8), "type", "image", "poi", false, "minor", false),
	}), cached)
	for _, id := range []string{"8005", "8006"} {
		w.entries[hydrate.KeyTagIDs+":"+id] = append(meta("imageId", int64(0), "tags", []any{int64(1)}), cached)
	}
	d = w.deps(t)
	list, err := ServeList(context.Background(), d, d.Sources, ListRequest{Query: "username=Artist%20One&nsfw=true", Path: "/api/v1/models", Host: "site.example.test"})
	if err != nil {
		t.Fatalf("list: %v (%s)", err, reason(err))
	}
	lb, _ := superjson.Plain(list.Body)
	if !strings.Contains(string(lb), `/u6/original=true/8006.jpeg`) {
		t.Errorf("list lacks 8006 (no pass-through):\n%s", lb)
	}
	if strings.Contains(string(lb), `/u5/`) {
		t.Errorf("list serves 8005:\n%s", lb)
	}
}

// getShowcaseImageFilterByImageLevel: the minor rule the addons turn on at R+ holds only a mature
// image, so at every level 8001 (minor-flagged, PG) and 8003 (minor-flagged, PG-13) stay while 8007
// (minor-flagged, PG|R) is left out. A rule that turns minor on at an SFW level holds the SFW ones too.
func TestServeDetailMinorRuleGoesByImageLevel(t *testing.T) {
	for _, tc := range []struct {
		name   string
		addons string
		kept   []string
		gone   []string
	}{
		{"minor off within SFW", `[{"type":"some","nsfwLevels":[4,8,16],"disableMinor":true}]`, []string{"u1", "u3"}, []string{"u7"}},
		{"minor on at PG-13", `[{"type":"some","nsfwLevels":[4,8,16],"disableMinor":true},{"type":"some","nsfwLevels":[2],"disableMinor":true}]`, nil, []string{"u1", "u3", "u7"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newTestWorld()
			cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
			w.entries[hydrate.KeyVersionImages+":6001"] = append(meta("modelVersionId", int64(6001), "images", []any{
				meta("id", int64(8001), "url", "u1", "nsfwLevel", int64(1), "type", "image", "poi", false, "minor", true),
				meta("id", int64(8003), "url", "u3", "nsfwLevel", int64(2), "type", "image", "poi", false, "minor", true),
				meta("id", int64(8007), "url", "u7", "nsfwLevel", int64(5), "type", "image", "poi", false, "minor", true),
				meta("id", int64(8004), "url", "u4", "nsfwLevel", int64(4), "type", "image", "poi", false, "minor", false),
			}), cached)
			for _, id := range []string{"8003", "8007", "8004"} {
				w.entries[hydrate.KeyTagIDs+":"+id] = append(meta("imageId", int64(0), "tags", []any{int64(1)}), cached)
			}
			d := w.deps(t)
			w.sys.SetString("system:browsing-setting-addons", []byte(tc.addons))
			ans, err := ServeDetail(context.Background(), d, DetailRequest{ID: "5001"})
			if err != nil {
				t.Fatalf("serve: %v (%s)", err, reason(err))
			}
			body, err := superjson.Plain(ans.Body)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(body), `/u4/original=true/8004.jpeg`) {
				t.Errorf("body lacks the control 8004:\n%s", body)
			}
			for _, u := range tc.kept {
				if !strings.Contains(string(body), "/"+u+"/") {
					t.Errorf("body lacks %s:\n%s", u, body)
				}
			}
			for _, u := range tc.gone {
				if strings.Contains(string(body), "/"+u+"/") {
					t.Errorf("body serves %s:\n%s", u, body)
				}
			}
		})
	}
}

// The list with nsfw=true (every level passed through) serves 8003 (minor-flagged, PG-13) and leaves
// out 8008 (minor-flagged, R): PG and PG-13 only for minor-flagged images, never R or above. With no
// addon minor rule, the cache read's own minor rule still leaves 8008 out.
func TestServeListNsfwMinorImagesPG13Only(t *testing.T) {
	for _, tc := range []struct{ name, addons string }{
		{"minor rule at R+", `[{"type":"some","nsfwLevels":[4,8,16],"disableMinor":true}]`},
		{"no addon minor rule", `[]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newTestWorld()
			w.usernames["artist_one"] = 1001
			cached := superjson.Field{Key: "cachedAt", Val: testNow.Add(-time.Minute)}
			w.entries[hydrate.KeyVersionImages+":6001"] = append(meta("modelVersionId", int64(6001), "images", []any{
				meta("id", int64(8003), "url", "u3", "nsfwLevel", int64(2), "type", "image", "poi", false, "minor", true),
				meta("id", int64(8008), "url", "u8", "nsfwLevel", int64(4), "type", "image", "poi", false, "minor", true),
				meta("id", int64(8004), "url", "u4", "nsfwLevel", int64(4), "type", "image", "poi", false, "minor", false),
			}), cached)
			for _, id := range []string{"8003", "8008", "8004"} {
				w.entries[hydrate.KeyTagIDs+":"+id] = append(meta("imageId", int64(0), "tags", []any{int64(1)}), cached)
			}
			d := w.deps(t)
			w.sys.SetString("system:browsing-setting-addons", []byte(tc.addons))
			list, err := ServeList(context.Background(), d, d.Sources, ListRequest{Query: "username=Artist%20One&nsfw=true", Path: "/api/v1/models", Host: "site.example.test"})
			if err != nil {
				t.Fatalf("list: %v (%s)", err, reason(err))
			}
			body, _ := superjson.Plain(list.Body)
			for _, kept := range []string{"/u3/original=true/8003.jpeg", "/u4/original=true/8004.jpeg"} {
				if !strings.Contains(string(body), kept) {
					t.Errorf("list lacks %s:\n%s", kept, body)
				}
			}
			if strings.Contains(string(body), "/u8/") {
				t.Errorf("list serves the minor-flagged R image 8008:\n%s", body)
			}
		})
	}
}

// showcaseFilter on its own, past the cache read's minor rule: at browsing.AllLevels under the R+
// addon minor rule it keeps a PG-13 minor-flagged image and drops an R or unrated one.
func TestShowcaseFilterMinorByImageLevel(t *testing.T) {
	w := newTestWorld()
	d := w.deps(t)
	w.sys.SetString("system:browsing-setting-addons", []byte(`[{"type":"some","nsfwLevels":[4,8,16],"disableMinor":true}]`))
	shows := d.showcaseFilter(context.Background(), RawInput{BrowsingLevel: browsing.AllLevels})
	for _, tc := range []struct {
		level int64
		want  bool
	}{{2, true}, {4, false}, {0, false}} {
		img := meta("id", int64(1), "nsfwLevel", tc.level, "poi", false, "minor", true)
		if got := shows(img); got != tc.want {
			t.Errorf("minor-flagged image at level %d: shown %v, want %v", tc.level, got, tc.want)
		}
	}
}
