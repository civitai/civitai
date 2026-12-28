//go:build integration

package modelfeed

import (
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The creator name-query models live in 3_108_000..3_108_999, all owned by user 3108901 except the
// last (another creator with a matching name). Each page is held to them (OnlyModelIDs), and they are
// removed afterwards.
const (
	nqCatGirl    = 3108001 // "Cat Girl"
	nqCATS       = 3108002 // "CATS of the city"
	nqDog        = 3108003 // "Dog"
	nqPercent    = 3108004 // "100% cat"
	nqUnderscore = 3108005 // "cat_ears"
	nqCatXEars   = 3108006 // "catXears" (matches cat_ears only if `_` were a wildcard)
	nqBackslash  = 3108007 // `back\slash`
	nqOtherOwner = 3108008 // "Cat Girl", another creator's
)

var nameQueryModels = []int{nqCatGirl, nqCATS, nqDog, nqPercent, nqUnderscore, nqCatXEars, nqBackslash, nqOtherOwner}

func integSeedNameQuery(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	const clear = `
		DELETE FROM "Model" WHERE id BETWEEN 3108000 AND 3108999;
		DELETE FROM "ModelMetric" WHERE "modelId" BETWEEN 3108000 AND 3108999;
		DELETE FROM "ModelVersion" WHERE id BETWEEN 3108000 AND 3108999;`
	integtest.Exec(t, pool, clear)
	t.Cleanup(func() { integtest.Exec(t, pool, clear) })
	integtest.Exec(t, pool, `
		INSERT INTO "Model" (id, "userId", name, type, "nsfwLevel", status, availability) VALUES
		  (3108001, 3108901, 'Cat Girl', 'Checkpoint', 1, 'Published', 'Public'),
		  (3108002, 3108901, 'CATS of the city', 'Checkpoint', 1, 'Published', 'Public'),
		  (3108003, 3108901, 'Dog', 'Checkpoint', 1, 'Published', 'Public'),
		  (3108004, 3108901, '100% cat', 'Checkpoint', 1, 'Published', 'Public'),
		  (3108005, 3108901, 'cat_ears', 'Checkpoint', 1, 'Published', 'Public'),
		  (3108006, 3108901, 'catXears', 'Checkpoint', 1, 'Published', 'Public'),
		  (3108007, 3108901, E'back\\slash', 'Checkpoint', 1, 'Published', 'Public'),
		  (3108008, 3108902, 'Cat Girl', 'Checkpoint', 1, 'Published', 'Public');
		INSERT INTO "ModelMetric" ("modelId", "userId", "thumbsUpCount", "nsfwLevel", status, availability, "lastVersionAt")
		  SELECT m.id, m."userId", 3109000 - m.id, 1, 'Published', 'Public', '2026-06-01 00:00:00'
		  FROM "Model" m WHERE m.id BETWEEN 3108001 AND 3108008;
		INSERT INTO "ModelVersion" (id, "modelId", status, availability)
		  SELECT i + 100, i, 'Published', 'Public' FROM generate_series(3108001, 3108008) i;
	`)
}

// getModelsRaw's nameQuery against Postgres: the creator's models whose name contains the text,
// case-insensitively, with `%`, `_` and `\` matched literally (ilikeContains escapes them; ILIKE's
// default escape is the backslash), and never another creator's.
func TestIntegrationModelCreatorNameQuery(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedNameQuery(t, pool)
	page := func(nameQuery string) []int {
		ids := integIDs(integPage(t, pool, PageQuery{Take: 50, Sort: SortHighestRated, BrowsingLevel: 1,
			HidePrivate: false, OnlyModelIDs: nameQueryModels, TargetUserID: 3108901, NameQuery: nameQuery}))
		slices.Sort(ids)
		return ids
	}
	integWant(t, "no name query", page(""), []int{nqCatGirl, nqCATS, nqDog, nqPercent, nqUnderscore, nqCatXEars, nqBackslash})
	integWant(t, "cat, any case", page("cat"), []int{nqCatGirl, nqCATS, nqPercent, nqUnderscore, nqCatXEars})
	integWant(t, "CAT GIRL", page("CAT GIRL"), []int{nqCatGirl})
	integWant(t, "a literal %", page("0% c"), []int{nqPercent})
	integWant(t, "a lone %: only names holding one", page("%"), []int{nqPercent})
	integWant(t, "a literal _", page("t_e"), []int{nqUnderscore})
	integWant(t, `a literal \`, page(`k\s`), []int{nqBackslash})
	integWant(t, "no match", page("zebra"), []int{})
}
