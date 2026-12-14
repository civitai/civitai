package modelfeed

import (
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// A key user (Viewer.KeyUser: an API key that is not a full-scope personal key) is read by
// getModelsFeed with `heldViewer: isSessionOrFullUserKey(ctx)` false (model.controller.ts
// modelFeedQueryOptions), so getModelsRaw runs with `ownerView` false: ownerViewOrModerator is no one
// (withModeratorRightsFor already cleared a moderator's rights), and the taken-down, poi and minor
// clauses carve out no owner. Every other clause reads `sessionUser?.id` as for a session: the
// excluded tags' owner exemption and the hidden filter keep the viewer.
func TestBuildKeyUserNoOwnerView(t *testing.T) {
	q := PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, ViewerID: 7, KeyUser: true,
		DisablePoi: true, DisableMinor: true, ExcludedTagIDs: []int{4}, Hidden: true}
	stmt := build(t, q)
	got := norm(stmt.Text)
	want := norm(`(mm."mode" IS DISTINCT FROM 'TakenDown'::"ModelModifier")
		AND (mm."poi" = false OR mm."userId" = $1)
		AND mm."minor" = false
		AND (NOT EXISTS (SELECT 1 FROM "TagsOnModels" tom WHERE tom."modelId" = m."id" AND tom."tagId" = ANY($2::int[])) OR m."userId" = $3)`)
	if !strings.Contains(got, want) {
		t.Fatalf("key user's clauses:\n got  %s\n want %s", got, want)
	}
	if !strings.Contains(got, `e."userId" = $4 AND e."type" = 'Hide'::"ModelEngagementType"`) {
		t.Fatalf("key user's hidden filter not on the viewer:\n%s", got)
	}
	// The poi clause binds NULL (Node's `${undefined}`); the viewer is bound for the tags and hidden
	// only, and nothing is bound last for the taken-down clause.
	wantArgs := []any{nil, []int{4}, 7, 7, 1, 3}
	if !reflect.DeepEqual(stmt.Args, wantArgs) {
		t.Fatalf("args %#v, want %#v", stmt.Args, wantArgs)
	}

	// The control: the same query for the session carves the owner out of all three.
	q.KeyUser = false
	session := norm(build(t, q).Text)
	for _, c := range []string{
		`(mm."mode" IS DISTINCT FROM 'TakenDown'::"ModelModifier" OR mm."userId" = $`,
		`(mm."minor" = false OR mm."userId" = $2)`,
	} {
		if !strings.Contains(session, c) {
			t.Fatalf("session: missing %s in\n%s", c, session)
		}
	}
}

// The showcase hold (holdForViewer / holdCovers, `holdExempt = heldViewer ? user : undefined`): a key
// user's own minor or SFW-only model is held as anyone's, where the session owner sees it whole; the
// page query the key user's request runs carves no owner out of the taken-down clause. A moderator's
// key has already lost its rights (IsModerator false), so it is held too.
func TestServeKeyUserShowcaseHold(t *testing.T) {
	setup := func() *env {
		e := newEnv([]testRow{{id: 1, owner: 9, sfwOnly: true, cursor: "x"}, {id: 2, owner: 8, minor: true, cursor: "y"}})
		e.sources.page.Data[1] = hydrate.ModelData{Versions: []superjson.Object{version(10, "Pony", nil)}}
		e.sources.page.Data[2] = hydrate.ModelData{Versions: []superjson.Object{version(20, "Pony", nil)}}
		e.sources.images[10] = []superjson.Object{image(101, 9, 4, nil), image(102, 9, 1, nil)}
		e.sources.images[20] = []superjson.Object{image(201, 8, 2, nil), image(202, 8, 1, nil)}
		held, level := true, 1
		e.deps.Gallery = &fakeGallery{settings: map[int]*feed.GallerySettings{
			1: nil, // no settings: the flags' limit (SFW)
			2: {SfwHeld: &held, Level: &level},
		}}
		return e
	}
	in := baseInput()
	lv := 31
	in.BrowsingLevel = &lv
	ids := func(a *Answer) [][]int64 {
		list := items(t, a)
		out := make([][]int64, 0, len(list))
		for _, it := range list {
			var l []int64
			for _, img := range field(t, it, "images").([]any) {
				id, _ := img.(superjson.Object).Get("id")
				l = append(l, id.(int64))
			}
			out = append(out, l)
		}
		return out
	}
	for _, c := range []struct {
		name     string
		viewer   *Viewer
		want     [][]int64
		withheld string // the taken-down clause's tail in the page query
	}{
		{"session owner of model 1", &Viewer{ID: 9}, [][]int64{{101, 102}, {202}}, `'TakenDown'::"ModelModifier" OR mm."userId" = $`},
		{"key user owning model 1", &Viewer{ID: 9, KeyUser: true}, [][]int64{{102}, {202}}, `'TakenDown'::"ModelModifier")`},
		{"key user owning model 2", &Viewer{ID: 8, KeyUser: true}, [][]int64{{102}, {202}}, `'TakenDown'::"ModelModifier")`},
		{"moderator's key", &Viewer{ID: 3, KeyUser: true}, [][]int64{{102}, {202}}, `'TakenDown'::"ModelModifier")`},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := setup()
			a, err := serve(t, e, in, c.viewer)
			if err != nil {
				t.Fatal(err)
			}
			if got := ids(a); !reflect.DeepEqual(got, c.want) {
				t.Fatalf("images %v, want %v", got, c.want)
			}
			if len(e.queries) == 0 || !strings.Contains(norm(e.queries[0]), c.withheld) {
				t.Fatalf("page query lacks %s", c.withheld)
			}
		})
	}
}

// Invariant guard (not a regression test: Node reads `model.user.id === user?.id` here whatever the
// key): metric privacy treats a key user as the owner of their own models, as a session.
func TestServeKeyUserMetricPrivacyOwner(t *testing.T) {
	e := newEnv([]testRow{{id: 1, owner: 9, cursor: "x", meta: `{"metricVisibility":{"buzz":"hide"}}`}})
	e.sources.page.Data[1] = hydrate.ModelData{Versions: []superjson.Object{version(10, "Pony", nil)}}
	e.sources.images[10] = []superjson.Object{image(100, 9, 1, nil)}
	e.sources.page.PrivacyDefaults[9] = hydrate.PrivacyDefaults{Downloads: true}
	e.sources.members[9] = true
	a, err := serve(t, e, baseInput(), &Viewer{ID: 9, KeyUser: true})
	if err != nil {
		t.Fatal(err)
	}
	if got := field(t, items(t, a)[0], "rank.downloadCount"); got != int64(10) {
		t.Fatalf("key user's own model: downloadCount %v, want 10", got)
	}
}
