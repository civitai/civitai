package modelfeed

import (
	"context"
	"fmt"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// `pending` (Ports.Pending, FEED_GO_GETALL_SERVE_INPUT_PENDING). Off, it is the input-pending fallback
// it always was; on, the expectations below are transcribed from the Node code each names
// (src/server/services/model.service.ts, src/server/services/image.service.ts,
// src/server/common/image-visibility.ts).

func TestPendingSwitchOffFallsBackAsBefore(t *testing.T) {
	every := Ports{IDs: true, Followed: true, HidePaid: true, NewCreators: true, PublishedRange: true, Query: true,
		Hidden: true, RecentlyAdded: true, SupportsGeneration: true, IsFeatured: true, Availability: true, Page: true, UnknownKeys: true}
	for _, p := range []Ports{{}, every} {
		if _, err := parseWith(t, `{"json":{"pending":true}}`, p); fallback.Reason(err) != "input-pending" {
			t.Errorf("off %+v: %v (%q), want input-pending", p, err, fallback.Reason(err))
		}
	}
	// Positive control: false is not a fallback either way.
	if _, err := parseWith(t, `{"json":{"pending":false}}`, Ports{}); err != nil {
		t.Fatalf("pending false: %v", err)
	}
}

// `pending: z.boolean().optional()` (src/server/schema/model.schema.ts:141).
func TestPortPendingParse(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"json":{"pending":true}}`:  true,
		`{"json":{"pending":false}}`: false,
		`{"json":{}}`:                false,
	} {
		in, err := parseWith(t, raw, Ports{Pending: true})
		if err != nil || in.Pending != want {
			t.Errorf("on, %s: %+v, %v; want Pending %v", raw, in, err, want)
		}
	}
	for _, raw := range []string{`{"json":{"pending":null}}`, `{"json":{"pending":"true"}}`, `{"json":{"pending":1}}`} {
		if _, err := parseWith(t, raw, Ports{Pending: true}); fallback.Reason(err) != "input-invalid" {
			t.Errorf("on, %s: %v, want input-invalid", raw, err)
		}
	}
}

// getModelsRaw's level clause (model.service.ts:1273-1284): `pending && (isModerator || userId)`
// admits unrated models (a moderator's any, the viewer's own), the level bound first; signed out it
// is the plain clause.
func TestBuildPendingLevelClause(t *testing.T) {
	for _, c := range []struct {
		name string
		q    PageQuery
		want string
		args []any
	}{
		{"moderator", PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 31, IsModerator: true, ViewerID: 3, Pending: true},
			`((mm."nsfwLevel" & $1) != 0 OR mm."nsfwLevel" = 0)`, []any{31}},
		{"viewer", PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, ViewerID: 7, Pending: true},
			`((mm."nsfwLevel" & $1) != 0 OR (mm."nsfwLevel" = 0 AND mm."userId" = $2))`, []any{1, 7}},
		{"signed out", PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, Pending: true},
			`AND (mm."nsfwLevel" & $1) != 0 ORDER BY`, []any{1}},
		{"viewer, not pending", PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, ViewerID: 7},
			`AND (mm."nsfwLevel" & $1) != 0 ORDER BY`, []any{1}},
	} {
		stmt := build(t, c.q)
		got := norm(stmt.Text)
		if !strings.Contains(got, c.want) {
			t.Errorf("%s: missing %s in\n%s", c.name, c.want, got)
		}
		// The withheld clause binds the viewer last; the level clause's values lead the rest.
		if !reflect.DeepEqual(stmt.Args[:len(c.args)], c.args) {
			t.Errorf("%s: args %#v, want prefix %#v", c.name, stmt.Args, c.args)
		}
	}
}

// getImagesForModelVersion's pending read (image.service.ts:5000-5112) for each viewer shape:
// a moderator at a level, a signed-in viewer at a level (pendingOthersImageConditions and
// pendingLevelImageSql, image-visibility.ts:447-472), and signed out (the reviewed branch at the
// request's level). onlySelectableLevels drops a non-selectable bit first (an all-blocked level reads
// the reviewed branch at every level).
func TestPendingImageQuery(t *testing.T) {
	for _, c := range []struct {
		name  string
		q     pendingImageQuery
		frags []string
		args  []any
	}{
		{"moderator", pendingImageQuery{VersionIDs: []int{50, 60}, ViewerID: 3, IsModerator: true, Level: 31},
			[]string{
				`AND p."publishedAt" IS NOT NULL AND i."tosViolation" = FALSE AND ((i."nsfwLevel" & $2) != 0 OR i."nsfwLevel" = 0) AND TRUE AND ((i."nsfwLevel" & 60) = 0 OR NOT i."modelRestricted" OR i."userId" = $3) ORDER BY i."postId", i.index, i.id LIMIT $4`,
			},
			[]any{[]int{50, 60}, 31, 3, 20}},
		{"viewer", pendingImageQuery{VersionIDs: []int{50}, ViewerID: 7, Level: 1},
			[]string{
				`AND p."publishedAt" IS NOT NULL AND i."tosViolation" = FALSE AND (i."blockedFor" IS NULL OR (i."userId" = $2 AND`,
				// blockedMediaListConditions: the owner's own Blocked scan with no reason is withheld too.
				`AND ("i"."userId" <> $3 OR (CASE WHEN "i"."blockedFor" IS NOT NULL THEN "i"."blockedFor" IN ('AiNotVerified') ELSE "i"."ingestion" <> 'Blocked'::"ImageIngestionStatus" END)) AND`,
				`AND (i."needsReview" IS NULL OR i."userId" = $4) AND (i."acceptableMinor" = FALSE OR i."userId" = $5) AND (i."userId" = $6 OR i."nsfwLevel" = 0 OR ("i"."ingestion" = 'Scanned'::"ImageIngestionStatus"`,
				`AND (i."needsReview" IS NULL OR i."needsReview" NOT IN ($7,$8)) AND ((i."nsfwLevel" & $9) != 0 OR (i."nsfwLevel" = 0 AND i."userId" = $10)) AND (NOT`,
				`OR i."userId" = $11) AND ((i."nsfwLevel" & 60) = 0 OR NOT i."modelRestricted" OR i."userId" = $12) ORDER BY i."postId", i.index, i.id LIMIT $13`,
			},
			[]any{[]int{50}, 7, 7, 7, 7, 7, "csam", "minor", 1, 7, 7, 7, 20}},
		{"signed out", pendingImageQuery{VersionIDs: []int{50}, Level: 3},
			[]string{
				`AND p."publishedAt" IS NOT NULL AND i."tosViolation" = FALSE AND (i."blockedFor" IS NULL) AND TRUE AND i."needsReview" IS NULL AND i."acceptableMinor" = FALSE AND (i."nsfwLevel" & $2) != 0 AND ("i"."ingestion" = 'Scanned'`,
				`AND ((i."nsfwLevel" & 60) = 0 OR NOT i."modelRestricted") ORDER BY i."postId", i.index, i.id LIMIT $3`,
			},
			[]any{[]int{50}, 3, 20}},
		{"viewer, only a blocked bit", pendingImageQuery{VersionIDs: []int{50}, ViewerID: 7, Level: 32},
			[]string{`AND i."needsReview" IS NULL AND i."acceptableMinor" = FALSE AND (i."nsfwLevel" & $4) != 0 AND`},
			[]any{[]int{50}, 7, 7, browsing.AllLevels}},
	} {
		sql, args := c.q.build()
		got := norm(sql)
		for _, f := range c.frags {
			if !strings.Contains(got, f) {
				t.Errorf("%s: missing\n  %s\nin\n  %s", c.name, f, got)
			}
		}
		if !reflect.DeepEqual(args[:len(c.args)], c.args) {
			t.Errorf("%s: args %#v, want prefix %#v", c.name, args, c.args)
		}
		if !strings.HasSuffix(got, `FROM targets t JOIN "Image" i ON i.id = t.id JOIN "Post" p ON p.id = i."postId" ORDER BY i."postId", i."index", i.id`) {
			t.Errorf("%s: the outer select's tail: %s", c.name, got)
		}
	}
	// 31 & AllLevels is 31, and AllLevels is the selectable set; pinned so the control above is not
	// vacuous (a level of 32 must read the reviewed branch at every level).
	if browsing.OnlySelectable(32) != 0 || browsing.AllLevels != 31 {
		t.Fatalf("level fixtures: OnlySelectable(32) = %d, AllLevels = %d", browsing.OnlySelectable(32), browsing.AllLevels)
	}
}

type fakePendingTags struct {
	tags  map[int]any
	calls [][]int
}

func (f *fakePendingTags) ImageTagIDs(_ context.Context, ids []int) (map[int]any, error) {
	f.calls = append(f.calls, append([]int(nil), ids...))
	return f.tags, nil
}

// pendingRow is one row of the pending image read, in its SELECT order, uploaded by user 9 to version 10.
func pendingRow(id, level int, metadata string) []any {
	var meta any
	if metadata != "" {
		meta = metadata
	}
	return []any{id, 9, nil, "u" + strconv.Itoa(id), level, 512, 768, nil, "image", meta, false, false, 10, "Public",
		false, false, false, nil}
}

var pendingCols = []string{"id", "userId", "name", "url", "nsfwLevel", "width", "height", "hash", "type", "metadata",
	"minor", "poi", "modelVersionId", "availability", "hasMeta", "hasPositivePrompt", "onSite", "remixOfId"}

// pendingEnv is an env whose model 1 (owner 9, version 10) has data, with the pending image read
// answering rows and recording its statements.
func pendingEnv(rows [][]any, page []testRow) (*env, *[]string) {
	e, _ := searchEnv(nil, page)
	var stmts []string
	e.db.Routes = append([]testkit.Route{{Match: `"hasPositivePrompt"`, SQLRows: func(sql string, _ []any) (*testkit.Rows, error) {
		stmts = append(stmts, sql)
		return testkit.NewRows(pendingCols, rows...), nil
	}}}, e.db.Routes...)
	return e, &stmts
}

// The images of a pending page come from the pending read, not the version-images cache
// (model.service.ts:2065-2081): the viewer's own unrated image shows (filterImagesForViewer keeps an
// owner's level-0 image), in the read's order, each without the dropped keys and, with no excluded
// tags, without `tags` (no include). The cache's own images for the version are not read.
func TestServePendingImages(t *testing.T) {
	e, stmts := pendingEnv([][]any{
		pendingRow(801, 0, `{"width": 512}`),
		pendingRow(802, 1, ""),
	}, []testRow{{id: 1, owner: 9, cursor: "a"}})
	e.sources.images[10] = []superjson.Object{image(999, 9, 1, nil)} // the cache: must not be read
	in, err := parseWith(t, `{"json":{"pending":true,"limit":2,"browsingLevel":1}}`, Ports{Pending: true})
	if err != nil {
		t.Fatal(err)
	}
	ans, err := serve(t, e, in, &Viewer{ID: 9})
	if err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	if len(*stmts) != 1 {
		t.Fatalf("%d pending reads, want 1", len(*stmts))
	}
	if q := norm(e.queries[0]); !strings.Contains(q, `((mm."nsfwLevel" & $`) || !strings.Contains(q, `OR (mm."nsfwLevel" = 0 AND mm."userId" = $`) {
		t.Fatalf("page query level clause: %s", q)
	}
	got := items(t, ans)
	if len(got) != 1 {
		t.Fatalf("items %v", got)
	}
	imgs, _ := got[0].Get("images")
	list, _ := imgs.([]any)
	if len(list) != 2 {
		t.Fatalf("images %v, want 801 and 802", imgs)
	}
	first := list[0].(superjson.Object)
	keys := make([]string, 0, len(first))
	for _, f := range first {
		keys = append(keys, f.Key)
	}
	wantKeys := []string{"id", "userId", "name", "url", "nsfwLevel", "width", "height", "hash", "type", "metadata", "minor", "poi", "remixOfId"}
	if !reflect.DeepEqual(keys, wantKeys) {
		t.Fatalf("image keys %v, want %v", keys, wantKeys)
	}
	if id, _ := first.Get("id"); fmt.Sprint(id) != "801" {
		t.Fatalf("first image %v (%T), want 801", id, id)
	}
	if md, _ := first.Get("metadata"); md == nil {
		t.Fatalf("metadata not decoded: %#v", md)
	}
}

// Beside excluded tags (`include: excludedTagIds ? ['tags'] : undefined`) each image gets `tags` last
// from tagIdsForImagesCache, undefined for an image the cache holds none for
// (`image.tags = tagIdsVar?.[image.id]?.tags`); the owner's own images are not filtered by them.
func TestServePendingImagesTags(t *testing.T) {
	e, _ := pendingEnv([][]any{pendingRow(801, 1, ""), pendingRow(802, 1, "")},
		[]testRow{{id: 1, owner: 9, cursor: "a"}})
	tags := &fakePendingTags{tags: map[int]any{801: []any{int64(5)}}}
	e.deps.PendingTags = tags
	in, err := parseWith(t, `{"json":{"pending":true,"limit":2,"browsingLevel":1,"excludedTagIds":[5]}}`, Ports{Pending: true})
	if err != nil {
		t.Fatal(err)
	}
	ans, err := serve(t, e, in, &Viewer{ID: 9})
	if err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	if len(tags.calls) != 1 || !reflect.DeepEqual(tags.calls[0], []int{801, 802}) {
		t.Fatalf("tag reads %v, want [[801 802]]", tags.calls)
	}
	imgs, _ := items(t, ans)[0].Get("images")
	list := imgs.([]any)
	t1, _ := list[0].(superjson.Object).Get("tags")
	t2, _ := list[1].(superjson.Object).Get("tags")
	if !reflect.DeepEqual(t1, []any{int64(5)}) || t2 != (superjson.Undefined{}) {
		t.Fatalf("tags %#v and %#v, want [5] and undefined", t1, t2)
	}
	last := list[0].(superjson.Object)
	if last[len(last)-1].Key != "tags" {
		t.Fatalf("tags not last: %v", last)
	}
	// No tag reader configured: a page that needs tags falls back.
	e, _ = pendingEnv([][]any{pendingRow(801, 1, "")}, []testRow{{id: 1, owner: 9, cursor: "a"}})
	if _, err := serve(t, e, in, &Viewer{ID: 9}); fallback.Reason(err) != "pending-tags-unconfigured" {
		t.Fatalf("no reader: %v", err)
	}
}
