package v1models

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
)

// FEED_GO_V1_MODELS_SERVE_TAGNAME: the list's `tagname` (modelsEndpointSchema: `z.string().optional()`,
// no trim, no case change) read as modelFeedTagNames reads it (src/shared/utils/model-feed-tags.ts):
// `tagname !== undefined ? [tagname] : tag`, falsy names dropped. So a present `tagname` replaces
// `tag` in either order, and an empty one leaves no tag filter at all. Off, `v1-models-tagname` as
// before. The golden fixtures list-tagname-* pin the answers against Node's handler.

func TestParseListTagname(t *testing.T) {
	on := ListPorts{Tagname: true}
	for q, want := range map[string]string{
		"tagname=character":                 "character",
		"tagname=Character%20Design":        "Character Design", // as given: citext matches the case
		"tagname=%20padded%20":              " padded ",         // no trim
		"tag=style&tagname=character":       "character",
		"tagname=character&tag=style":       "character",
		"tagname=&tag=style":                "",
		"tag=style&tagname=":                "",
		"tag=style":                         "style",
		"tagname=nosuch":                    "nosuch",
		"tagname=character&unrelated=value": "character",
	} {
		in, err := ParseListWith(q, on)
		if err != nil {
			t.Errorf("%q: %v (%s)", q, err, fallback.Reason(err))
			continue
		}
		if in.Tag != want {
			t.Errorf("%q: tag %q, want %q", q, in.Tag, want)
		}
	}
	for q, want := range map[string]string{
		"tagname=a&tagname=b": "v1-models-input-duplicate", // an array: the schema's 400, not answered here
		"tagname=caf%C3%A9":   "v1-models-tagname",         // the blocked-name test's lowercasing
	} {
		if _, err := ParseListWith(q, on); fallback.Reason(err) != want {
			t.Errorf("%q: %q (%v), want %q", q, fallback.Reason(err), err, want)
		}
	}
	// Non-ASCII is read when the tag's own non-ASCII reading is on, as for `tag`.
	if in, err := ParseListWith("tagname=caf%C3%A9", ListPorts{Tagname: true, TagUnicode: true}); err != nil || in.Tag != "café" {
		t.Errorf("TagUnicode: %+v %v", in, err)
	}
	// Off: the key's own fallback, whatever else is on; and the other switches do not lift it.
	for _, p := range []ListPorts{{}, {Filters: true, Availability: true, User: true, TagUnicode: true}} {
		if _, err := ParseListWith("tagname=character", p); fallback.Reason(err) != "v1-models-tagname" {
			t.Errorf("off %+v: %q, want v1-models-tagname", p, fallback.Reason(err))
		}
	}
	// The switch reads only `tagname`.
	if _, err := ParseListWith("user=x", on); fallback.Reason(err) != "v1-models-user" {
		t.Errorf("user under Tagname: %v", err)
	}
}

// The switch on a public request; a shadow sample always reads it.
func TestDepsParseListTagname(t *testing.T) {
	on := &Deps{Config: Config{ServeTagname: true}}
	if in, err := on.ParseList("tag=style&tagname=character", true); err != nil || in.Tag != "character" {
		t.Errorf("on: %+v %v", in, err)
	}
	off := &Deps{}
	if _, err := off.ParseList("tagname=character", true); fallback.Reason(err) != "v1-models-tagname" {
		t.Errorf("off: %q, want v1-models-tagname", fallback.Reason(err))
	}
	if in, err := off.ParseList("tagname=character", false); err != nil || in.Tag != "character" {
		t.Errorf("shadow sample: %+v %v", in, err)
	}
}

// A public request: the name's lookup and EXISTS clause as for `tag` (getModelsRaw's
// `dbRead.tag.findMany({ where: { name: { in: tagNames } } })`); one name no tag has adds no clause, so
// the unfiltered page is served, not an empty one (model.service.ts: "One name no tag has adds no
// filter"); an empty `tagname` drops `tag` too; a blocked `tagname` is the empty page.
func TestServeListTagname(t *testing.T) {
	const blockedKey = feed.BlockedTagsKey
	tagClause := `tom."tagId" = $`
	list := func(w *testWorld, q string, on bool) (*Answer, error) {
		d := w.deps(t)
		d.Config.ServeTagname = on
		return ServeList(context.Background(), d, d.Sources, ListRequest{Query: q, Path: "/api/v1/models", Host: "site.example.test", Serving: true})
	}
	for _, c := range []struct {
		q      string
		lookup []string
		clause bool
	}{
		{"tagname=character", []string{"character"}, true},
		{"tagname=Character", []string{"Character"}, true},
		{"tag=nosuch&tagname=character", []string{"character"}, true},
		{"tagname=nosuch&tag=character", []string{"nosuch"}, false},
		{"tagname=&tag=character", nil, false},
	} {
		w := newTestWorld()
		w.raw[blockedKey] = `[]`
		w.tagIDs = map[string]int{"character": 11}
		if _, err := list(w, c.q, true); err != nil {
			t.Fatalf("%s: %v (%s)", c.q, err, reason(err))
		}
		if !reflect.DeepEqual(w.tagNames, c.lookup) {
			t.Errorf("%s: lookups %q, want %q", c.q, w.tagNames, c.lookup)
		}
		if sql := w.modelStatement(t); sql == "" || strings.Contains(sql, tagClause) != c.clause {
			t.Errorf("%s: clause %v, want %v, in:\n%s", c.q, strings.Contains(sql, tagClause), c.clause, sql)
		}
	}
	w := newTestWorld()
	w.raw[blockedKey] = `[{"id":99,"name":"Blocked Thing"}]`
	ans, err := list(w, "tag=character&tagname=BLOCKED%20THING", true)
	if err != nil {
		t.Fatalf("blocked: %v (%s)", err, reason(err))
	}
	if body := plain(t, ans); body != `{"items":[],"metadata":{}}` || len(w.db.Calls) != 0 {
		t.Errorf("blocked: body %s calls %v", body, w.db.Calls)
	}
	w = newTestWorld()
	w.raw[blockedKey] = `[]`
	if _, err := list(w, "tagname=character", false); reason(err) != "v1-models-tagname" {
		t.Errorf("off: %q (%v), want v1-models-tagname", reason(err), err)
	}
}
