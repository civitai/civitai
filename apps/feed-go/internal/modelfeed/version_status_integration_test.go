//go:build integration

package modelfeed

import (
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The `status`, `needsReview` and `modelVersionIds` models live in 3_133_000..3_133_999. Each page below
// is held to them (OnlyModelIDs), so no other test's rows reach it, and they are removed afterwards.
const (
	vsiPublished    = 3133001 // Published, nothing flagged
	vsiDraft        = 3133002 // Draft
	vsiUnpublished  = 3133003 // Unpublished
	vsiViolation    = 3133004 // UnpublishedViolation
	vsiDeleted      = 3133005 // Deleted
	vsiFlagged      = 3133006 // Published, the model flagged for review
	vsiRuleFlagged  = 3133007 // Published, flagged by a Model rules takedown (not listed)
	vsiVersionFlag  = 3133008 // Published, one version flagged for review
	vsiNullRuleFlag = 3133009 // Published, flagged with a JSON-null modelRules (listed)
)

var statusModels = []int{vsiPublished, vsiDraft, vsiUnpublished, vsiViolation, vsiDeleted, vsiFlagged,
	vsiRuleFlagged, vsiVersionFlag, vsiNullRuleFlag}

func integSeedStatus(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	const clear = `
		DELETE FROM "Model" WHERE id BETWEEN 3133000 AND 3133999;
		DELETE FROM "ModelMetric" WHERE "modelId" BETWEEN 3133000 AND 3133999;
		DELETE FROM "ModelVersion" WHERE id BETWEEN 3133000 AND 3133999;`
	integtest.Exec(t, pool, clear)
	t.Cleanup(func() { integtest.Exec(t, pool, clear) })
	integtest.Exec(t, pool, `
		INSERT INTO "Model" (id, "userId", name, type, "nsfwLevel", status, availability, meta) VALUES
		  (3133001, 3133901, 'S1', 'Checkpoint', 1, 'Published', 'Public', '{}'),
		  (3133002, 3133901, 'S2', 'Checkpoint', 1, 'Draft', 'Public', '{}'),
		  (3133003, 3133901, 'S3', 'Checkpoint', 1, 'Unpublished', 'Public', '{}'),
		  (3133004, 3133901, 'S4', 'Checkpoint', 1, 'UnpublishedViolation', 'Public', '{}'),
		  (3133005, 3133901, 'S5', 'Checkpoint', 1, 'Deleted', 'Public', '{}'),
		  (3133006, 3133901, 'S6', 'Checkpoint', 1, 'Published', 'Public', '{"needsReview": true}'),
		  (3133007, 3133901, 'S7', 'Checkpoint', 1, 'Published', 'Public', '{"needsReview": true, "modelRules": {"ruleId": 4}}'),
		  (3133008, 3133901, 'S8', 'Checkpoint', 1, 'Published', 'Public', '{}'),
		  (3133009, 3133901, 'S9', 'Checkpoint', 1, 'Published', 'Public', '{"needsReview": true, "modelRules": null}');
		INSERT INTO "ModelMetric" ("modelId", "userId", "thumbsUpCount", "nsfwLevel", status, availability, "lastVersionAt")
		  SELECT id, 3133901, 3134000 - id, 1, status, 'Public', '2026-06-01 00:00:00' FROM "Model" WHERE id BETWEEN 3133001 AND 3133009;
		INSERT INTO "ModelVersion" (id, "modelId", status, availability, meta) VALUES
		  (3133101, 3133001, 'Published', 'Public', NULL), (3133111, 3133001, 'Draft', 'Public', NULL),
		  (3133102, 3133002, 'Draft', 'Public', NULL),
		  (3133108, 3133008, 'Published', 'Public', '{"needsReview": true}'),
		  (3133109, 3133009, 'Published', 'Public', '{}');
	`)
}

// The clauses against Postgres, over getModelsRaw's semantics: a moderator's status list replaces
// Published (Unpublished with UnpublishedViolation); needsReview holds a moderator's page to the
// flagged models but a rules takedown's; modelVersionIds holds the page to the versions' owners,
// whatever the version's status. A non-moderator's page carrying the same fields stays Published.
func TestIntegrationModelStatusNeedsReviewVersionIDs(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedStatus(t, pool)
	page := func(q PageQuery) []int {
		q.Take, q.Sort, q.BrowsingLevel, q.OnlyModelIDs = 50, SortHighestRated, 1, statusModels
		ids := integIDs(integPage(t, pool, q))
		slices.Sort(ids)
		return ids
	}
	published := []int{vsiPublished, vsiFlagged, vsiRuleFlagged, vsiVersionFlag, vsiNullRuleFlag}
	integWant(t, "no filter", page(PageQuery{}), published)
	integWant(t, "moderator, Draft + Unpublished (+UnpublishedViolation)",
		page(PageQuery{IsModerator: true, Statuses: []string{"Draft", "Unpublished", "UnpublishedViolation"}}),
		[]int{vsiDraft, vsiUnpublished, vsiViolation})
	integWant(t, "moderator, Deleted", page(PageQuery{IsModerator: true, Statuses: []string{"Deleted"}}), []int{vsiDeleted})
	integWant(t, "non-moderator with a status list", page(PageQuery{ViewerID: 3133902, Statuses: []string{"Draft", "Deleted"}}), published)
	integWant(t, "moderator, needsReview", page(PageQuery{IsModerator: true, NeedsReview: true}),
		[]int{vsiFlagged, vsiVersionFlag, vsiNullRuleFlag})
	integWant(t, "non-moderator with needsReview", page(PageQuery{ViewerID: 3133902, NeedsReview: true}), published)
	integWant(t, "a Draft version of a Published model", page(PageQuery{ModelVersionIDs: []int{3133111}}), []int{vsiPublished})
	integWant(t, "a Draft model's version, signed out", page(PageQuery{ModelVersionIDs: []int{3133102}}), []int{})
	integWant(t, "two versions", page(PageQuery{ModelVersionIDs: []int{3133101, 3133108}}), []int{vsiPublished, vsiVersionFlag})
	// The published-range CTE: a moderator's status list reaches models the default CTE leaves out.
	integtest.Exec(t, pool, `UPDATE "Model" SET "publishedAt" = '2026-06-02' WHERE id BETWEEN 3133001 AND 3133009`)
	ranged := PageQuery{IsModerator: true, Statuses: []string{"Draft"}, HasPublishedGte: true, HasPublishedLt: true,
		PublishedGte: testNow.AddDate(-1, 0, 0), PublishedLt: testNow.AddDate(1, 0, 0)}
	integWant(t, "moderator, Draft, a published range", page(ranged), []int{vsiDraft})
}
