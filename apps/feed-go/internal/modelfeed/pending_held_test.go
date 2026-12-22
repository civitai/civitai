package modelfeed

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The review-hold rule civitai#11443 gave getImagesForModelVersion's `pending` read
// (src/server/services/image.service.ts, the `if (pending && (isModerator || userId) &&
// browsingLevel)` block; getModelsWithImagesAndModelVersions passes `ownerSeesHeld: !!heldViewer,
// asModerator: !!heldViewer && !!user?.isModerator`, model.service.ts): a signed-in viewer's read is
// `pendingOthersImageConditions(userId, { ownerSeesHeld })`, whose last clause is
// `notHeldForReviewSql(ownerSeesHeld ? userId : undefined)`, and a moderator's read adds
// `notHeldForReviewSql(ownerSeesHeld ? userId : undefined, { moderatorHoldsVisible: asModerator })`
// after its level clause (src/server/common/image-visibility.ts). With Held off the statement is the
// one TestPendingImageQuery pins.
func TestPendingHeldImageQuery(t *testing.T) {
	for _, c := range []struct {
		name  string
		q     pendingImageQuery
		frags []string
		args  []any
	}{
		{"viewer on a session: their own held images too",
			pendingImageQuery{VersionIDs: []int{50}, ViewerID: 7, Level: 1, Held: true, OwnerSeesHeld: true},
			[]string{
				`AND (i."needsReview" IS NULL OR i."userId" = $4) AND (i."acceptableMinor" = FALSE OR i."userId" = $5) AND (i."userId" = $6 OR i."nsfwLevel" = 0 OR ("i"."ingestion" = 'Scanned'::"ImageIngestionStatus"`,
				`AND (i."needsReview" IS NULL OR i."needsReview" NOT IN ($7,$8) OR (i."userId" = $9 AND i."needsReview" IS DISTINCT FROM 'csam')) AND ((i."nsfwLevel" & $10) != 0 OR (i."nsfwLevel" = 0 AND i."userId" = $11)) AND (NOT`,
				`OR i."userId" = $12) AND ((i."nsfwLevel" & 60) = 0 OR NOT i."modelRestricted" OR i."userId" = $13) ORDER BY i."postId", i.index, i.id LIMIT $14`,
			},
			[]any{[]int{50}, 7, 7, 7, 7, 7, "csam", "minor", 7, 1, 7, 7, 7, 20}},
		{"key user: the hold stays",
			pendingImageQuery{VersionIDs: []int{50}, ViewerID: 7, Level: 1, Held: true},
			[]string{
				`AND (i."needsReview" IS NULL OR i."needsReview" NOT IN ($7,$8)) AND ((i."nsfwLevel" & $9) != 0 OR (i."nsfwLevel" = 0 AND i."userId" = $10)) AND (NOT`,
			},
			[]any{[]int{50}, 7, 7, 7, 7, 7, "csam", "minor", 1, 7, 7, 7, 20}},
		{"moderator on a session: every hold but csam, and their own",
			pendingImageQuery{VersionIDs: []int{50, 60}, ViewerID: 3, IsModerator: true, Level: 31, Held: true, OwnerSeesHeld: true},
			[]string{
				`AND p."publishedAt" IS NOT NULL AND i."tosViolation" = FALSE AND ((i."nsfwLevel" & $2) != 0 OR i."nsfwLevel" = 0) AND (i."needsReview" IS NULL OR i."needsReview" NOT IN ($3,$4) OR i."needsReview" <> $5 OR (i."userId" = $6 AND i."needsReview" IS DISTINCT FROM 'csam')) AND TRUE AND ((i."nsfwLevel" & 60) = 0 OR NOT i."modelRestricted" OR i."userId" = $7) ORDER BY i."postId", i.index, i.id LIMIT $8`,
			},
			[]any{[]int{50, 60}, 31, "csam", "minor", "csam", 3, 3, 20}},
		{"moderator without the owner's view: the owner-hidden holds stay",
			pendingImageQuery{VersionIDs: []int{50, 60}, ViewerID: 3, IsModerator: true, Level: 31, Held: true},
			[]string{
				`AND ((i."nsfwLevel" & $2) != 0 OR i."nsfwLevel" = 0) AND (i."needsReview" IS NULL OR i."needsReview" NOT IN ($3,$4)) AND TRUE AND ((i."nsfwLevel" & 60) = 0 OR NOT i."modelRestricted" OR i."userId" = $5) ORDER BY i."postId", i.index, i.id LIMIT $6`,
			},
			[]any{[]int{50, 60}, 31, "csam", "minor", 3, 20}},
		{"signed out: the reviewed branch, unchanged",
			pendingImageQuery{VersionIDs: []int{50}, Level: 3, Held: true, OwnerSeesHeld: true},
			[]string{
				`AND p."publishedAt" IS NOT NULL AND i."tosViolation" = FALSE AND (i."blockedFor" IS NULL) AND TRUE AND i."needsReview" IS NULL AND i."acceptableMinor" = FALSE AND (i."nsfwLevel" & $2) != 0 AND ("i"."ingestion" = 'Scanned'`,
				`AND ((i."nsfwLevel" & 60) = 0 OR NOT i."modelRestricted") ORDER BY i."postId", i.index, i.id LIMIT $3`,
			},
			[]any{[]int{50}, 3, 20}},
	} {
		sql, args := c.q.build()
		got := norm(sql)
		for _, f := range c.frags {
			if !strings.Contains(got, f) {
				t.Errorf("%s: missing\n  %s\nin\n  %s", c.name, f, got)
			}
		}
		if !reflect.DeepEqual(args, c.args) {
			t.Errorf("%s: args %#v, want %#v", c.name, args, c.args)
		}
	}
}

// heldDiffers is whether the rule changes the statement: a moderator's read at a selectable level
// (the rule adds a clause it had none of, with or without the owner's view), and a signed-in viewer's
// read at a selectable level with the owner's view (the carve-out). A key user's read, a signed-out
// read, and a read at no selectable level (the reviewed branch) are the same statement.
func TestPendingHeldDiffers(t *testing.T) {
	for _, c := range []struct {
		name string
		q    pendingImageQuery
		want bool
	}{
		{"moderator on a session", pendingImageQuery{ViewerID: 3, IsModerator: true, Level: 31, OwnerSeesHeld: true}, true},
		{"moderator without the owner's view", pendingImageQuery{ViewerID: 3, IsModerator: true, Level: 31}, true},
		{"moderator, only a blocked bit", pendingImageQuery{ViewerID: 3, IsModerator: true, Level: 32, OwnerSeesHeld: true}, false},
		{"viewer on a session", pendingImageQuery{ViewerID: 7, Level: 1, OwnerSeesHeld: true}, true},
		{"key user", pendingImageQuery{ViewerID: 7, Level: 1}, false},
		{"viewer, only a blocked bit", pendingImageQuery{ViewerID: 7, Level: 32, OwnerSeesHeld: true}, false},
		{"viewer, no level", pendingImageQuery{ViewerID: 7, OwnerSeesHeld: true}, false},
		{"signed out", pendingImageQuery{Level: 1, OwnerSeesHeld: true}, false},
	} {
		if got := c.q.heldDiffers(); got != c.want {
			t.Errorf("%s: heldDiffers() = %v, want %v", c.name, got, c.want)
		}
	}
	if ReasonPendingHeld != "model-getall-pending-held" {
		t.Fatalf("ReasonPendingHeld = %q", ReasonPendingHeld)
	}
}

// pendingHeldInput is a `pending` page at level 1.
func pendingHeldInput(t *testing.T) *Input {
	t.Helper()
	in, err := parseWith(t, `{"json":{"pending":true,"limit":2,"browsingLevel":1}}`, Ports{Pending: true})
	if err != nil {
		t.Fatal(err)
	}
	return in
}

// The switches in Serve: with FEED_GO_GETALL_SERVE_PENDING_HELD on the read carries the rule; with it
// off and FEED_GO_GETALL_HANDBACK_PENDING_HELD on, a page the rule changes falls back before the read
// (ReasonPendingHeld) and every other page is answered as before; with both off, the read is the one
// without the rule (the answer this port corrects).
func TestServePendingHeldSwitches(t *testing.T) {
	carveOut := `NOT IN ($7,$8) OR (i."userId" = $9 AND i."needsReview" IS DISTINCT FROM 'csam'))`
	for _, c := range []struct {
		name                string
		serveOn, handBack   bool
		viewer              *Viewer
		raw                 string
		wantReason          string
		wantReads           int
		wantCarveOut        bool
		wantModeratorClause bool
	}{
		{"port on: the owner's held images", true, false, &Viewer{ID: 9}, "", "", 1, true, false},
		{"port on, hand-back on: computed", true, true, &Viewer{ID: 9}, "", "", 1, true, false},
		{"port on, moderator", true, false, &Viewer{ID: 4, IsModerator: true}, "", "", 1, false, true},
		{"hand-back: the owner on a session", false, true, &Viewer{ID: 9}, "", ReasonPendingHeld, 0, false, false},
		{"hand-back: a moderator", false, true, &Viewer{ID: 4, IsModerator: true}, "", ReasonPendingHeld, 0, false, false},
		{"hand-back: a key user is answered", false, true, &Viewer{ID: 9, KeyUser: true}, "", "", 1, false, false},
		{"hand-back: signed out is answered", false, true, nil, "", "", 1, false, false},
		{"hand-back: a blocked-only level is answered", false, true, &Viewer{ID: 9},
			`{"json":{"pending":true,"limit":2,"browsingLevel":32}}`, "", 1, false, false},
		{"both off: without the rule", false, false, &Viewer{ID: 9}, "", "", 1, false, false},
		{"both off, moderator: no hold clause", false, false, &Viewer{ID: 4, IsModerator: true}, "", "", 1, false, false},
	} {
		e, stmts := pendingEnv([][]any{pendingRow(801, 1, "")}, []testRow{{id: 1, owner: 9, cursor: "a"}})
		e.deps.Config.ServePendingHeld = c.serveOn
		e.deps.Config.HandBackPendingHeld = c.handBack
		in := pendingHeldInput(t)
		if c.raw != "" {
			var err error
			if in, err = parseWith(t, c.raw, Ports{Pending: true}); err != nil {
				t.Fatal(err)
			}
		}
		ans, err := serve(t, e, in, c.viewer)
		if got := fallback.Reason(err); got != c.wantReason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.wantReason)
			continue
		}
		if len(*stmts) != c.wantReads {
			t.Errorf("%s: %d pending reads, want %d", c.name, len(*stmts), c.wantReads)
			continue
		}
		if c.wantReason != "" {
			if ans != nil {
				t.Errorf("%s: an answer beside the hand-back", c.name)
			}
			continue
		}
		got := norm((*stmts)[0])
		if has := strings.Contains(got, carveOut); has != c.wantCarveOut {
			t.Errorf("%s: owner carve-out %v, want %v in\n%s", c.name, has, c.wantCarveOut, got)
		}
		if has := strings.Contains(got, `OR i."needsReview" <> $`); has != c.wantModeratorClause {
			t.Errorf("%s: moderator hold clause %v, want %v in\n%s", c.name, has, c.wantModeratorClause, got)
		}
		imgs, _ := items(t, ans)[0].Get("images")
		if list, _ := imgs.([]any); len(list) != 1 || recID(list[0]) != "801" {
			t.Errorf("%s: images %v, want [801]", c.name, imgs)
		}
	}
}

func recID(v any) string {
	o, _ := v.(superjson.Object)
	id, _ := o.Get("id")
	return fmt.Sprint(id)
}
