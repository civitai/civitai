//go:build integration

package modelfeed

import (
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The Download Available models live in 3_107_000..3_107_999. Each page below is held to them
// (OnlyModelIDs), so no other test's rows reach it, and they are removed afterwards.
const (
	dlDownload        = 3107001 // one downloadable version; its generation-only ones are a Draft and a Private
	dlGenerationOnly  = 3107002 // every version is generation-only
	dlInternalOnly    = 3107003 // on-site generation only
	dlMixed           = 3107004 // a generation-only version beside a downloadable one
	dlDraftDownload   = 3107005 // its downloadable version is a Draft
	dlPrivateDownload = 3107006 // its downloadable version is Private; its Public one is generation-only
	dlExternalOnly    = 3107007 // external (API) generation only
)

var downloadableModels = []int{dlDownload, dlGenerationOnly, dlInternalOnly, dlMixed, dlDraftDownload,
	dlPrivateDownload, dlExternalOnly}

func integSeedDownloadable(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	const clear = `
		DELETE FROM "Model" WHERE id BETWEEN 3107000 AND 3107999;
		DELETE FROM "ModelMetric" WHERE "modelId" BETWEEN 3107000 AND 3107999;
		DELETE FROM "ModelVersion" WHERE id BETWEEN 3107000 AND 3107999;`
	integtest.Exec(t, pool, clear)
	t.Cleanup(func() { integtest.Exec(t, pool, clear) })
	integtest.Exec(t, pool, `
		INSERT INTO "Model" (id, "userId", name, type, "nsfwLevel", status, availability)
		  SELECT i, 3107901, 'Downloadable ' || i, 'Checkpoint', 1, 'Published', 'Public' FROM generate_series(3107001, 3107007) i;
		INSERT INTO "ModelMetric" ("modelId", "userId", "thumbsUpCount", "nsfwLevel", status, availability, "lastVersionAt")
		  SELECT i, 3107901, 3108000 - i, 1, 'Published', 'Public', '2026-06-01 00:00:00' FROM generate_series(3107001, 3107007) i;
		INSERT INTO "ModelVersion" (id, "modelId", status, availability, "usageControl") VALUES
		  (3107101, 3107001, 'Published', 'Public', 'Download'), (3107111, 3107001, 'Draft', 'Public', 'Generation'),
		  (3107121, 3107001, 'Published', 'Private', 'Generation'),
		  (3107102, 3107002, 'Published', 'Public', 'Generation'),
		  (3107103, 3107003, 'Published', 'Public', 'InternalGeneration'),
		  (3107104, 3107004, 'Published', 'Public', 'Generation'), (3107114, 3107004, 'Published', 'Public', 'Download'),
		  (3107105, 3107005, 'Draft', 'Public', 'Download'), (3107115, 3107005, 'Published', 'Public', 'Generation'),
		  (3107106, 3107006, 'Published', 'Private', 'Download'), (3107116, 3107006, 'Published', 'Public', 'Generation'),
		  (3107107, 3107007, 'Published', 'Public', 'ExternalGeneration');
	`)
}

// The clause against Postgres: the expectations are those of civitai#11689's
// get-models-raw.downloadable.pglite.test.ts over the same rows (its models 1–7 are 3107001–3107007).
// A Published Download version keeps the model; a Private one counts only where private models are
// shown (HidePrivate off: an `ids` list, a creator page).
func TestIntegrationModelDownloadable(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedDownloadable(t, pool)
	page := func(downloadable, hidePrivate bool) []int {
		ids := integIDs(integPage(t, pool, PageQuery{Take: 50, Sort: SortHighestRated, BrowsingLevel: 1,
			HidePrivate: hidePrivate, OnlyModelIDs: downloadableModels, Downloadable: downloadable}))
		slices.Sort(ids)
		return ids
	}
	integWant(t, "no filter", page(false, true), downloadableModels)
	integWant(t, "downloadable, private hidden", page(true, true), []int{dlDownload, dlMixed})
	integWant(t, "downloadable, private shown", page(true, false), []int{dlDownload, dlMixed, dlPrivateDownload})
}

// Download Disabled over the same rows, for a moderator: one Published Download version drops the
// model, a Private one only where private models are shown.
func TestIntegrationModelDownloadDisabled(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedDownloadable(t, pool)
	page := func(moderator, hidePrivate bool) []int {
		ids := integIDs(integPage(t, pool, PageQuery{Take: 50, Sort: SortHighestRated, BrowsingLevel: 1, ViewerID: 3107902,
			IsModerator: moderator, HidePrivate: hidePrivate, OnlyModelIDs: downloadableModels, DownloadDisabled: true}))
		slices.Sort(ids)
		return ids
	}
	integWant(t, "moderator, private hidden", page(true, true), []int{dlGenerationOnly, dlInternalOnly,
		dlDraftDownload, dlPrivateDownload, dlExternalOnly})
	integWant(t, "moderator, private shown", page(true, false), []int{dlGenerationOnly, dlInternalOnly,
		dlDraftDownload, dlExternalOnly})
	integWant(t, "not a moderator", page(false, true), downloadableModels)
}
