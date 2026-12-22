package feed

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// withItem is r as a collection page returns it: joined to an item with this status, adder and note.
func withItem(r RawImage, status string, addedBy *int, note *string) RawImage {
	r.Collection = &CollectionItem{Status: status, AddedByID: addedBy, Note: note}
	return r
}

// `collectionId` parses on image.getInfinite (a positive int4), with `collectionTagId` beside it and
// the Recently Added sort only beside it. Regression: before the port every collectionId fell back
// with input-collectionId.
func TestParseInfiniteCollection(t *testing.T) {
	in, err := ParseInfinite(parseObj(t, `{"collectionId":9101,"collectionTagId":31,"sort":"Recently Added","limit":3}`))
	if err != nil {
		t.Fatalf("collectionId: reason %q (err %v), want it parsed", fallback.Reason(err), err)
	}
	if in.CollectionID != 9101 || in.CollectionTagID != 31 || in.Sort != SortRecentlyAdded || in.Limit != 3 {
		t.Fatalf("parsed %+v, want collection 9101, tag 31, Recently Added, limit 3", *in)
	}
	if !in.dbPath() {
		t.Fatal("a collection is not the Postgres path (requiresImageDbPath)")
	}
	// collectionTagId 0 is falsy in Node: no tag filter, and no BAD_REQUEST without a collection.
	for _, input := range []string{`{"collectionId":5,"collectionTagId":0}`, `{"collectionTagId":0}`, `{"collectionId":null}`} {
		in, err := ParseInfinite(parseObj(t, input))
		if err != nil || in.CollectionTagID != 0 {
			t.Errorf("ParseInfinite %s: err %v, tag %v; want parsed without a tag", input, err, in != nil && in.CollectionTagID != 0)
		}
	}
	for input, want := range map[string][2]string{
		`{"collectionId":"5"}`:                             {"input-invalid", "collectionId"},
		`{"collectionId":5,"collectionTagId":"x"}`:         {"input-invalid", "collectionTagId"},
		`{"collectionId":0}`:                               {"collection-id", ""},
		`{"collectionId":-3}`:                              {"collection-id", ""},
		`{"collectionId":1.5}`:                             {"collection-id", ""},
		`{"collectionId":2147483648}`:                      {"collection-id", ""},
		`{"collectionId":5,"collectionTagId":2.5}`:         {"collection-tag-id", ""},
		`{"collectionTagId":31}`:                           {"input-collectionTagId", ""},
		`{"sort":"Recently Added"}`:                        {"input-sort", "Recently?Added"},
		`{"collectionId":5,"sort":"Random"}`:               {"input-sort", "Random"},
		`{"sort":"Hot"}`:                                   {"input-sort", "Hot"},
		`{"collectionId":5,"sort":"Hot"}`:                  {"input-sort", "Hot"},
		`{"collectionId":5,"hubId":3}`:                     {"input-hubId", ""},
		`{"collectionId":5,"pendingReviewOnly":true}`:      {"input-pendingReviewOnly", ""},
		`{"collectionId":5,"sort":"Recently Added","x":1}`: {"input-unknown-key", "x"},
	} {
		_, err := ParseInfinite(parseObj(t, input))
		if fallback.Reason(err) != want[0] || (want[1] != "" && fallback.SafeDetail(err) != want[1]) {
			t.Errorf("ParseInfinite %s: reason %q detail %q, want %q / %q", input, fallback.Reason(err), fallback.SafeDetail(err), want[0], want[1])
		}
	}
	// The gallery is not widened.
	if _, err := Parse(parseObj(t, `{"collectionId":5}`)); fallback.Reason(err) != "input-collectionId" {
		t.Errorf("Parse collectionId: reason %q (err %v), want input-collectionId", fallback.Reason(err), err)
	}
}

// The read decision, one case per getUserCollectionPermissionsByIds branch: Public and Unlisted read
// for anyone; a missing collection, and a private one for a signed-out viewer, a contributor without
// VIEW or anyone else, read for no one; the owner reads; a moderator, or a contributor with VIEW, on a
// collection that is not theirs falls back.
func TestCollectionReadable(t *testing.T) {
	private := func(contrib ...string) *hydrate.CollectionPermission {
		return &hydrate.CollectionPermission{Read: "Private", OwnerID: 7, Contributor: contrib}
	}
	for _, c := range []struct {
		name   string
		p      *hydrate.CollectionPermission
		viewer Viewer
		read   bool
		reason string
	}{
		{"missing", nil, Viewer{ID: 9}, false, ""},
		{"public signed out", &hydrate.CollectionPermission{Read: "Public", OwnerID: 7}, Viewer{}, true, ""},
		{"unlisted signed out", &hydrate.CollectionPermission{Read: "Unlisted", OwnerID: 7}, Viewer{}, true, ""},
		{"public to a moderator", &hydrate.CollectionPermission{Read: "Public", OwnerID: 7}, Viewer{ID: 9, IsModerator: true}, true, ""},
		{"private signed out", private(), Viewer{}, false, ""},
		{"private to its owner", private(), Viewer{ID: 7}, true, ""},
		{"private to its owner, a moderator", private(), Viewer{ID: 7, IsModerator: true}, true, ""},
		{"private to another viewer", private(), Viewer{ID: 9}, false, ""},
		{"private to a contributor without VIEW", private("ADD", "ADD_REVIEW", "MANAGE"), Viewer{ID: 9}, false, ""},
		{"private to a contributor with VIEW", private("ADD", "VIEW"), Viewer{ID: 9}, false, "collection-contributor"},
		{"private to a moderator", private(), Viewer{ID: 9, IsModerator: true}, false, "collection-moderator"},
		{"an unknown read setting to another viewer", &hydrate.CollectionPermission{Read: "Hidden", OwnerID: 7}, Viewer{ID: 9}, false, ""},
	} {
		read, err := collectionReadable(c.p, c.viewer, false)
		if read != c.read || fallback.Reason(err) != c.reason || (c.reason == "" && err != nil) {
			t.Errorf("%s: read %v err %v (reason %q), want read %v reason %q", c.name, read, err, fallback.Reason(err), c.read, c.reason)
		}
	}
}

// With FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR on, a contributor row holding VIEW is Node's
// `read = true` (getUserCollectionPermissionsByIds: `contributorPermissions.includes(VIEW)`), answered
// here; every other case decides exactly as with it off: a row without VIEW reads nothing, and a
// moderator who is not the owner still falls back even when a VIEW row is theirs too (Node's
// moderator branch, whose page drops the acceptableMinor clause, is not this port).
func TestCollectionReadableContributorPort(t *testing.T) {
	private := func(contrib ...string) *hydrate.CollectionPermission {
		return &hydrate.CollectionPermission{Read: "Private", OwnerID: 7, Contributor: contrib}
	}
	for _, c := range []struct {
		name   string
		p      *hydrate.CollectionPermission
		viewer Viewer
		read   bool
		reason string
	}{
		{"private to a contributor with VIEW", private("ADD", "VIEW"), Viewer{ID: 9}, true, ""},
		{"private to a contributor with VIEW only", private("VIEW"), Viewer{ID: 9}, true, ""},
		{"private to a contributor without VIEW", private("ADD", "ADD_REVIEW", "MANAGE"), Viewer{ID: 9}, false, ""},
		{"private to a moderator holding VIEW", private("VIEW"), Viewer{ID: 9, IsModerator: true}, false, "collection-moderator"},
		{"private to a VIEW row signed out", private("VIEW"), Viewer{}, false, ""},
		{"private to another viewer", private(), Viewer{ID: 9}, false, ""},
		{"missing", nil, Viewer{ID: 9}, false, ""},
	} {
		read, err := collectionReadable(c.p, c.viewer, true)
		if read != c.read || fallback.Reason(err) != c.reason || (c.reason == "" && err != nil) {
			t.Errorf("%s: read %v err %v (reason %q), want read %v reason %q", c.name, read, err, fallback.Reason(err), c.read, c.reason)
		}
	}
}

// parseJudgeScore is null for no note, a note JSON.parse rejects, a JSON value that is not an object,
// and an object without a score or with a null one; any other score is the parsed value, as superjson
// writes it (JS property order: integer keys ascending first; a repeated key keeps its first position
// and its last value). A score superjson would annotate, a `__proto__` key, or a note escaping a
// surrogate half is not rebuilt (ok false).
func TestJudgeScore(t *testing.T) {
	str := func(s string) *string { return &s }
	type O = superjson.Object
	type F = superjson.Field
	for _, c := range []struct {
		note *string
		want any
		ok   bool
	}{
		{nil, nil, true},
		{str(""), nil, true},
		{str("not json"), nil, true},
		{str(`{"score":`), nil, true},
		{str(`{"score":1} trailing`), nil, true},
		{str(`[{"score":1}]`), nil, true},
		{str(`"score"`), nil, true},
		{str(`7`), nil, true},
		{str(`null`), nil, true},
		{str(`{}`), nil, true},
		{str(`{"comment":"no score"}`), nil, true},
		{str(` {"score": null }`), nil, true},
		{str(`{"score":1,"score":null}`), nil, true},
		{str(`{"score":{"theme":7}}`), O{F{Key: "theme", Val: 7.0}}, true},
		{str(`{"score":0}`), 0.0, true},
		{str(`{"score":false}`), false, true},
		{str(`{"score":"7"}`), "7", true},
		{str(`{"score":null,"score":[1]}`), []any{1.0}, true},
		{str(`{"score":{}}`), O{}, true},
		{str(`{"score":{"theme":7.50,"wittiness":1e2,"humor":-3}}`), O{F{Key: "theme", Val: 7.5}, F{Key: "wittiness", Val: 100.0}, F{Key: "humor", Val: -3.0}}, true},
		{str(`{"score":{"b":1,"10":2,"a":3,"2":4}}`), O{F{Key: "2", Val: 4.0}, F{Key: "10", Val: 2.0}, F{Key: "b", Val: 1.0}, F{Key: "a", Val: 3.0}}, true},
		{str(`{"score":{"x":1,"y":2,"x":3}}`), O{F{Key: "x", Val: 3.0}, F{Key: "y", Val: 2.0}}, true},
		{str(`{"summary":"ok","score":{"theme":7,"notes":["a",null,true]},"judgeId":4}`), O{F{Key: "theme", Val: 7.0}, F{Key: "notes", Val: []any{"a", nil, true}}}, true},
		{str(`{"score":"caf\u00e9"}`), "café", true},
		// Not rebuilt here.
		{str(`{"score":-0}`), nil, false},
		{str(`{"score":{"theme":-0.0}}`), nil, false},
		{str(`{"score":1e999}`), nil, false},
		{str(`{"score":[1,-1e999]}`), nil, false},
		{str(`{"score":{"__proto__":{"a":1}}}`), nil, false},
		{str(`{"score":{"constructor":1}}`), nil, false},
		{str(`{"score":[{"prototype":{"x":1}}]}`), nil, false},
		{str(`{"score":"\ud800"}`), nil, false},
		{str(`{"note":"\uDC00","score":1}`), nil, false},
		// A surrogate escape beside a null or absent score: null, as before the port.
		{str(`{"note":"\uDC00","score":null}`), nil, true},
		{str(`{"comment":"\ud83d"}`), nil, true},
	} {
		got, ok := judgeScore(c.note)
		note := "<nil>"
		if c.note != nil {
			note = *c.note
		}
		if ok != c.ok || !reflect.DeepEqual(got, c.want) {
			t.Errorf("judgeScore(%s) = %#v, %v; want %#v, %v", note, got, ok, c.want, c.ok)
		}
	}
}

// The collection page's SQL: the `ct` CTE (the collection, its tag, the status filter for the
// viewer), the join after the Post join, the three item columns after "cursorId", the
// acceptableMinor rule of a collection, and the Recently Added order and cursor. Expected fragments
// are written by hand from getAllImagesUncaptured.
func TestBuildCollection(t *testing.T) {
	signedOut := (&ImagesQuery{Limit: 5, Sort: SortNewest, BrowsingLevel: 1, CollectionID: 9101}).Build()
	for _, want := range []string{
		`WITH
        ct AS (
          SELECT "imageId", note, status, "addedById", "collectionItemId", "sortKey"`,
		`abs(mod(hashtext(concat(ci.id::text, '')), 1000000000)) as "sortKey"
            FROM "CollectionItem" ci
            WHERE ci."collectionId" = $1
              AND ci."imageId" IS NOT NULL
              AND (ci."status" = 'ACCEPTED')
          ) sub
        )`,
		`i."id" "cursorId", ct.note as "collectionItemNote", ct.status as "collectionItemStatus", ct."addedById" as "collectionItemAddedById"
    FROM "Image" i`,
		`JOIN "Post" p ON p.id = i."postId"
    JOIN ct ON ct."imageId" = i.id
    WHERE`,
		` AND i."needsReview" IS NULL AND i."acceptableMinor" = FALSE AND `,
		`ORDER BY i."id" DESC`,
	} {
		if !strings.Contains(signedOut.SQL, want) {
			t.Errorf("signed out: SQL lacks\n%s\nin\n%s", want, signedOut.SQL)
		}
	}
	if signedOut.Args[0] != 9101 || !signedOut.Collection || signedOut.CacheTTL != 0 {
		t.Errorf("signed out: first arg %v, collection %v, ttl %v; want 9101, true, 0", signedOut.Args[0], signedOut.Collection, signedOut.CacheTTL)
	}

	viewer := (&ImagesQuery{Limit: 5, Sort: SortRecentlyAdded, Cursor: 95002, BrowsingLevel: 1, CollectionID: 9101, CollectionTagID: 31, ViewerID: 1003}).Build()
	for _, want := range []string{
		`WHERE ci."collectionId" = $1
              AND ci."tagId" = $2
              AND ci."imageId" IS NOT NULL
              AND (ci."status" = 'ACCEPTED' OR (ci."status" <> 'REJECTED' AND ci."addedById" = $3))`,
		`ct."collectionItemId" "cursorId", ct.note`,
		`((ct."collectionItemId" <= $`,
		`ORDER BY ct."collectionItemId" DESC`,
	} {
		if !strings.Contains(viewer.SQL, want) {
			t.Errorf("signed in: SQL lacks\n%s\nin\n%s", want, viewer.SQL)
		}
	}
	if !reflect.DeepEqual(viewer.Args[:3], []any{9101, 31, 1003}) || viewer.Args[len(viewer.Args)-1] != 6 {
		t.Errorf("signed in: args %v, want the collection, the tag and the viewer first and the limit+1 (6) last", viewer.Args)
	}
	cursorBound := false
	for _, a := range viewer.Args {
		cursorBound = cursorBound || a == 95002
	}
	if !cursorBound {
		t.Errorf("signed in: the item cursor 95002 is not bound: %v", viewer.Args)
	}
	// The viewer's own acceptableMinor images stay in a collection.
	if !strings.Contains(viewer.SQL, `(i."acceptableMinor" = FALSE OR i."userId" = $`) || strings.Contains(viewer.SQL, ` AND i."acceptableMinor" = FALSE AND `) {
		t.Errorf("signed in: the owner's acceptableMinor exemption is missing:\n%s", viewer.SQL)
	}

	// A moderator's collection view has no acceptableMinor clause at all.
	mod := (&ImagesQuery{Limit: 5, BrowsingLevel: 1, CollectionID: 9101, ViewerID: 4, IsModerator: true}).Build()
	if strings.Contains(mod.SQL, `"acceptableMinor" = FALSE`) {
		t.Errorf("moderator: an acceptableMinor clause in a collection:\n%s", mod.SQL)
	}
	// Positive control: outside a collection the same viewers keep the plain clause, and nothing of
	// the collection is in the SQL.
	for _, q := range []ImagesQuery{{Limit: 5, BrowsingLevel: 1, ViewerID: 1003}, {Limit: 5, BrowsingLevel: 1, ViewerID: 4, IsModerator: true}} {
		b := q.Build()
		if !strings.Contains(b.SQL, ` AND i."acceptableMinor" = FALSE AND `) || strings.Contains(b.SQL, `JOIN ct ON`) || strings.Contains(b.SQL, `"CollectionItem"`) || strings.Contains(b.SQL, "WITH") || b.Collection {
			t.Errorf("no collection (viewer %d, moderator %v): SQL\n%s", q.ViewerID, q.IsModerator, b.SQL)
		}
	}
	// Node does not mark a collection personalized: a version gallery in a collection keeps its cache.
	cached := (&ImagesQuery{Limit: 5, BrowsingLevel: 1, ModelVersionID: 60, CollectionID: 9101}).Build()
	if cached.CacheTTL != 10*time.Minute || !reflect.DeepEqual(cached.CacheTags, []string{"images-modelVersion:60"}) {
		t.Errorf("a version gallery in a collection: ttl %v tags %v, want 10m [images-modelVersion:60]", cached.CacheTTL, cached.CacheTags)
	}
}

// A public collection signed out: the Postgres path even with the index feed on (requiresImageDbPath),
// one permission read without a viewer, the ACCEPTED-only CTE, and each item's status and adder on the
// wire with a null judgeScore. Regression: before the port this request fell back
// (input-collectionId).
func TestServeInfiniteCollectionPublic(t *testing.T) {
	f := newInfFixture(t)
	src := f.deps.Sources.(*fakeV1Sources)
	src.collections = map[int]hydrate.CollectionPermission{9101: {Read: "Public", OwnerID: 7}}
	f.rows = []RawImage{
		withItem(infRow(12, 100), "ACCEPTED", intp(7), nil),
		withItem(infRow(11, 100), "ACCEPTED", nil, strp(`{"comment":"no score"}`)),
	}
	j, _, ans, err := serveInf(t, f, map[string]any{"collectionId": num("9101"), "sort": "Newest", "limit": num("5")}, InfiniteRequest{Cap: 1})
	if err != nil {
		t.Fatalf("serve: %v (reason %q)", err, fallback.Reason(err))
	}
	if len(f.feed.queries) != 0 || j["source"] != "db" || ans.Trivial {
		t.Fatalf("feed queries %v, source %v, trivial %v; want the Postgres page", f.feed.queries, j["source"], ans.Trivial)
	}
	if !reflect.DeepEqual(src.collectionsAsked, [][2]int{{9101, 0}}) {
		t.Fatalf("permission reads %v, want one for 9101 signed out", src.collectionsAsked)
	}
	if len(f.sql) != 1 || !strings.Contains(f.sql[0], `AND (ci."status" = 'ACCEPTED')`) || f.sqlArgs[0][0] != 9101 {
		t.Fatalf("page query without the collection CTE over 9101:\n%v\nargs %v", f.sql, f.sqlArgs)
	}
	items, _ := j["items"].([]any)
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{12, 11}) {
		t.Fatalf("items %v, want [12 11]", got)
	}
	for i, want := range []map[string]any{
		// Signed out: no adder (TestServeInfiniteCollectionAdders).
		{"collectionItemStatus": "ACCEPTED", "collectionItemAddedById": nil, "judgeScore": nil},
		{"collectionItemStatus": "ACCEPTED", "collectionItemAddedById": nil, "judgeScore": nil},
	} {
		it := items[i].(map[string]any)
		for k, v := range want {
			got, present := it[k]
			if !present || got != v {
				t.Errorf("item %d: %s = %v (present %v), want %v", i, k, got, present, v)
			}
		}
		if _, leaked := it["collectionItemNote"]; leaked {
			t.Errorf("item %d carries the note (Node destructures it out)", i)
		}
	}
}

// With FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR on, a contributor whose row holds VIEW gets the
// page of a private collection, computed as for the owner but bound to the contributor (Node's
// getAllImagesUncaptured uses the permissions only for `read`, then `ownerId` is the session user):
// the CTE keeps ACCEPTED items plus the contributor's own non-rejected ones, the acceptableMinor
// exemption is the contributor's. Off, the same request is the `collection-contributor` fallback
// with no page query (TestServeInfiniteCollectionFallsBack).
func TestServeInfiniteCollectionContributorPort(t *testing.T) {
	f := newInfFixture(t)
	f.deps.Ports.CollectionContributor = true
	src := f.deps.Sources.(*fakeV1Sources)
	src.collections = map[int]hydrate.CollectionPermission{9102: {Read: "Private", OwnerID: 7}}
	src.contributors = map[int]map[int][]string{9102: {9: {"ADD", "VIEW"}}}
	f.rows = []RawImage{
		withItem(infRow(22, 100), "REVIEW", intp(9), nil),
		withItem(infRow(21, 100), "ACCEPTED", intp(7), nil),
	}
	j, _, ans, err := serveInf(t, f, map[string]any{"collectionId": num("9102")}, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 9}})
	if err != nil {
		t.Fatalf("serve: %v (reason %q)", err, fallback.Reason(err))
	}
	if !reflect.DeepEqual(src.collectionsAsked, [][2]int{{9102, 9}}) {
		t.Fatalf("permission reads %v, want one for 9102 as viewer 9", src.collectionsAsked)
	}
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{22, 21}) || len(f.sql) != 1 || j["source"] != "db" || ans.Trivial {
		t.Fatalf("items %v, page queries %d, source %v, trivial %v; want [22 21] from one Postgres page", got, len(f.sql), j["source"], ans.Trivial)
	}
	for _, want := range []string{
		`AND (ci."status" = 'ACCEPTED' OR (ci."status" <> 'REJECTED' AND ci."addedById" = $2))`,
		`(i."acceptableMinor" = FALSE OR i."userId" = $`,
	} {
		if !strings.Contains(f.sql[0], want) {
			t.Errorf("page SQL lacks\n%s\nin\n%s", want, f.sql[0])
		}
	}
	if f.sqlArgs[0][0] != 9102 || f.sqlArgs[0][1] != 9 {
		t.Errorf("args %v, want the collection 9102 and the contributor 9 first", f.sqlArgs[0])
	}
	items, _ := j["items"].([]any)
	for i, want := range []map[string]any{
		{"collectionItemStatus": "REVIEW", "collectionItemAddedById": float64(9), "judgeScore": nil},
		// Someone else's item: the contributor does not manage, so no adder.
		{"collectionItemStatus": "ACCEPTED", "collectionItemAddedById": nil, "judgeScore": nil},
	} {
		it := items[i].(map[string]any)
		for k, v := range want {
			if got, present := it[k]; !present || got != v {
				t.Errorf("item %d: %s = %v (present %v), want %v", i, k, got, present, v)
			}
		}
	}

	// The port changes no other read: a contributor without VIEW is still the empty page, and a
	// moderator is still the fallback.
	for _, c := range []struct {
		name   string
		viewer Viewer
		perms  []string
		reason string
	}{
		{"a contributor without VIEW", Viewer{ID: 9}, []string{"ADD", "MANAGE"}, ""},
		{"a moderator", Viewer{ID: 4, IsModerator: true}, []string{"VIEW"}, "collection-moderator"},
	} {
		f := newInfFixture(t)
		f.deps.Ports.CollectionContributor = true
		src := f.deps.Sources.(*fakeV1Sources)
		src.collections = map[int]hydrate.CollectionPermission{9102: {Read: "Private", OwnerID: 7}}
		src.contributors = map[int]map[int][]string{9102: {c.viewer.ID: c.perms}}
		f.rows = []RawImage{withItem(infRow(21, 100), "ACCEPTED", nil, nil)}
		j, _, ans, err := serveInf(t, f, map[string]any{"collectionId": num("9102")}, InfiniteRequest{Cap: 1, Viewer: &c.viewer})
		if fallback.Reason(err) != c.reason || len(f.sql) != 0 {
			t.Fatalf("%s: reason %q (%v), page queries %d; want %q and none", c.name, fallback.Reason(err), err, len(f.sql), c.reason)
		}
		if c.reason == "" {
			items, _ := j["items"].([]any)
			if items == nil || len(items) != 0 || !ans.Trivial {
				t.Fatalf("%s: answer %v, want the empty page", c.name, j)
			}
		}
	}
}

// Who added an item is answered to the collection's owner, a moderator and a contributor holding
// MANAGE; anyone else gets only their own item's adder (the collection page's Remove), as
// collectionItemAddedByIdForViewer in Node.
func TestServeInfiniteCollectionAdders(t *testing.T) {
	for _, c := range []struct {
		name   string
		viewer Viewer
		perms  []string
		want   []any // adder of items 32 (added by 9) and 31 (added by 5)
	}{
		{"the owner", Viewer{ID: 7}, nil, []any{float64(9), float64(5)}},
		{"a moderator", Viewer{ID: 4, IsModerator: true}, nil, []any{float64(9), float64(5)}},
		{"a manager", Viewer{ID: 6}, []string{"MANAGE"}, []any{float64(9), float64(5)}},
		{"a contributor who added one item", Viewer{ID: 9}, []string{"ADD", "VIEW"}, []any{float64(9), nil}},
		{"another signed-in viewer", Viewer{ID: 8}, nil, []any{nil, nil}},
		{"a signed-out viewer", Viewer{}, nil, []any{nil, nil}},
	} {
		f := newInfFixture(t)
		src := f.deps.Sources.(*fakeV1Sources)
		src.collections = map[int]hydrate.CollectionPermission{9103: {Read: "Public", OwnerID: 7}}
		if c.perms != nil {
			src.contributors = map[int]map[int][]string{9103: {c.viewer.ID: c.perms}}
		}
		f.rows = []RawImage{
			withItem(infRow(32, 100), "ACCEPTED", intp(9), nil),
			withItem(infRow(31, 100), "ACCEPTED", intp(5), nil),
		}
		req := InfiniteRequest{Cap: 1}
		if c.viewer.ID != 0 {
			req.Viewer = &c.viewer
		}
		j, _, _, err := serveInf(t, f, map[string]any{"collectionId": num("9103")}, req)
		if err != nil {
			t.Fatalf("%s: %v (reason %q)", c.name, err, fallback.Reason(err))
		}
		items, _ := j["items"].([]any)
		if len(items) != 2 {
			t.Fatalf("%s: items %v, want 2", c.name, itemIDs(j))
		}
		for i, want := range c.want {
			got, present := items[i].(map[string]any)["collectionItemAddedById"]
			if !present || got != want {
				t.Errorf("%s: item %d adder = %v (present %v), want %v", c.name, i, got, present, want)
			}
		}
	}
}

// The private collection's owner is answered (their own items in review too: the viewer-bound status
// filter); a moderator on a public collection is answered too.
func TestServeInfiniteCollectionOwnerAndModerator(t *testing.T) {
	for _, c := range []struct {
		name   string
		read   string
		viewer Viewer
	}{
		{"the owner of a private collection", "Private", Viewer{ID: 7}},
		{"a moderator on a public collection", "Public", Viewer{ID: 9, IsModerator: true}},
	} {
		f := newInfFixture(t)
		src := f.deps.Sources.(*fakeV1Sources)
		src.collections = map[int]hydrate.CollectionPermission{9102: {Read: c.read, OwnerID: 7}}
		f.rows = []RawImage{withItem(infRow(21, 100), "REVIEW", intp(c.viewer.ID), nil)}
		j, _, _, err := serveInf(t, f, map[string]any{"collectionId": num("9102")}, InfiniteRequest{Cap: 1, Viewer: &c.viewer})
		if err != nil {
			t.Fatalf("%s: %v (reason %q)", c.name, err, fallback.Reason(err))
		}
		if got := itemIDs(j); !reflect.DeepEqual(got, []float64{21}) || len(f.sql) != 1 {
			t.Fatalf("%s: items %v, page queries %d", c.name, got, len(f.sql))
		}
		if !strings.Contains(f.sql[0], `ci."status" <> 'REJECTED' AND ci."addedById" = $2`) || f.sqlArgs[0][1] != c.viewer.ID {
			t.Fatalf("%s: the viewer's own items are not kept:\n%s\nargs %v", c.name, f.sql[0], f.sqlArgs[0])
		}
		if !reflect.DeepEqual(src.collectionsAsked, [][2]int{{9102, c.viewer.ID}}) {
			t.Fatalf("%s: permission reads %v", c.name, src.collectionsAsked)
		}
	}
}

// No read is getAllImagesUncaptured's own empty page, stamped by the handler, without a page query:
// a missing collection, a private one signed out, to another viewer, and to a contributor whose row
// holds no VIEW. Privacy: none of these may reach the CollectionItem rows.
func TestServeInfiniteCollectionNoRead(t *testing.T) {
	for _, c := range []struct {
		name   string
		id     string
		viewer *Viewer
	}{
		{"a missing collection", "88", &Viewer{ID: 9}},
		{"a private collection signed out", "9102", nil},
		{"a private collection to another viewer", "9102", &Viewer{ID: 8}},
		{"a private collection to a contributor without VIEW", "9102", &Viewer{ID: 9}},
	} {
		f := newInfFixture(t)
		src := f.deps.Sources.(*fakeV1Sources)
		src.collections = map[int]hydrate.CollectionPermission{9102: {Read: "Private", OwnerID: 7}}
		src.contributors = map[int]map[int][]string{9102: {9: {"ADD", "MANAGE"}}}
		f.rows = []RawImage{withItem(infRow(21, 100), "ACCEPTED", nil, nil)}
		j, ann, ans, err := serveInf(t, f, map[string]any{"collectionId": num(c.id)}, InfiniteRequest{Cap: 1, Viewer: c.viewer})
		if err != nil {
			t.Fatalf("%s: %v (reason %q)", c.name, err, fallback.Reason(err))
		}
		items, _ := j["items"].([]any)
		next, _ := ann["nextCursor"].([]any)
		if items == nil || len(items) != 0 || j["source"] != "db" || len(next) != 1 || next[0] != "undefined" || !ans.Trivial {
			t.Fatalf("%s: answer %v (meta %v, trivial %v), want the empty Postgres page", c.name, j, ann, ans.Trivial)
		}
		if keys := ans.Value; len(keys) != 3 || keys[0].Key != "nextCursor" || keys[1].Key != "items" || keys[2].Key != "source" {
			t.Fatalf("%s: keys %v, want nextCursor, items, source", c.name, ans.Value)
		}
		if len(f.sql) != 0 || len(f.feed.queries) != 0 {
			t.Fatalf("%s: page queries %v, feed queries %v; want none", c.name, f.sql, f.feed.queries)
		}
	}
}

// The permission-sensitive reads that are not answered here fall back before any page query: a
// contributor with VIEW, and a moderator who does not own a private collection. A failed permission
// read is the request's error. A judged item (a score in its note) falls back after the page query.
func TestServeInfiniteCollectionFallsBack(t *testing.T) {
	for _, c := range []struct {
		name   string
		viewer Viewer
		reason string
	}{
		{"a contributor with VIEW", Viewer{ID: 9}, "collection-contributor"},
		{"a moderator", Viewer{ID: 4, IsModerator: true}, "collection-moderator"},
	} {
		f := newInfFixture(t)
		src := f.deps.Sources.(*fakeV1Sources)
		src.collections = map[int]hydrate.CollectionPermission{9102: {Read: "Private", OwnerID: 7}}
		src.contributors = map[int]map[int][]string{9102: {9: {"VIEW"}}}
		f.rows = []RawImage{withItem(infRow(21, 100), "ACCEPTED", nil, nil)}
		_, _, _, err := serveInf(t, f, map[string]any{"collectionId": num("9102")}, InfiniteRequest{Cap: 1, Viewer: &c.viewer})
		if fallback.Reason(err) != c.reason || len(f.sql) != 0 {
			t.Fatalf("%s: reason %q (%v), page queries %d; want %q and none", c.name, fallback.Reason(err), err, len(f.sql), c.reason)
		}
	}

	f := newInfFixture(t)
	readErr := errors.New("replica down")
	f.deps.Sources.(*fakeV1Sources).collectionsErr = readErr
	if _, _, _, err := serveInf(t, f, map[string]any{"collectionId": num("9101")}, InfiniteRequest{Cap: 1}); !errors.Is(err, readErr) || len(f.sql) != 0 {
		t.Fatalf("a failed permission read: err %v, page queries %d; want that error and none", err, len(f.sql))
	}

	f = newInfFixture(t)
	f.deps.Sources.(*fakeV1Sources).collections = map[int]hydrate.CollectionPermission{9103: {Read: "Public", OwnerID: 7}}
	f.rows = []RawImage{
		withItem(infRow(31, 100), "ACCEPTED", nil, nil),
		withItem(infRow(32, 100), "ACCEPTED", nil, strp(`{"score":{"theme":7}}`)),
	}
	if _, _, _, err := serveInf(t, f, map[string]any{"collectionId": num("9103")}, InfiniteRequest{Cap: 1}); fallback.Reason(err) != "collection-judge-score" {
		t.Fatalf("a judged item: reason %q (%v), want collection-judge-score", fallback.Reason(err), err)
	}

	// This service's own refusals come first: an unreadable Postgres cursor never reads the
	// collection.
	f = newInfFixture(t)
	_, _, _, err := serveInf(t, f, map[string]any{"collectionId": num("9101"), "cursor": "feed:1:2"}, InfiniteRequest{Cap: 1})
	if fallback.Reason(err) != "input-cursor" || len(f.deps.Sources.(*fakeV1Sources).collectionsAsked) != 0 {
		t.Fatalf("a feed cursor on a collection: reason %q, permission reads %v; want input-cursor and none",
			fallback.Reason(err), f.deps.Sources.(*fakeV1Sources).collectionsAsked)
	}
}
