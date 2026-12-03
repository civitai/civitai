//go:build integration

package modelfeed

import (
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The price models live in 3_104_000..3_104_999 (integSeedModels owns 3_101_xxx). Each page below is
// held to them (OnlyModelIDs), so no other test's rows reach it, and they are removed afterwards.
const (
	priceFree           = 3104001 // one free version
	priceDownload500    = 3104002 // download priced 500
	priceDownload1500   = 3104003 // download priced 1500
	priceGeneration800  = 3104004 // no download price; a paid generation grant at 800
	priceFreeGeneration = 3104005 // only a free generation grant: a gate with no list price
	priceFreeAnd2000    = 3104006 // a free version beside one priced 2000
	priceExpired500     = 3104007 // its only gate, priced 500, ended in 2020
	priceDraft500       = 3104008 // the version priced 500 is a Draft; its Published one is 5000
	pricePrivateFree    = 3104009 // its only free version is Private; its Public one is priced 5000
	pricePrivatePriced  = 3104010 // its version priced 500 is Private; its Public one is priced 5000
	priceStringDownload = 3104011 // a string download price beside a generation price of 800
	priceFractional     = 3104012 // a generation price of 150.5
)

var priceModels = []int{priceFree, priceDownload500, priceDownload1500, priceGeneration800, priceFreeGeneration,
	priceFreeAnd2000, priceExpired500, priceDraft500, pricePrivateFree, pricePrivatePriced, priceStringDownload,
	priceFractional}

func integSeedPrice(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	const clear = `
		DELETE FROM "Model" WHERE id BETWEEN 3104000 AND 3104999;
		DELETE FROM "ModelMetric" WHERE "modelId" BETWEEN 3104000 AND 3104999;
		DELETE FROM "ModelVersion" WHERE id BETWEEN 3104000 AND 3104999;
		DELETE FROM "PaidAccess" WHERE "entityId" BETWEEN 3104000 AND 3104999;`
	integtest.Exec(t, pool, clear)
	t.Cleanup(func() { integtest.Exec(t, pool, clear) })
	integtest.Exec(t, pool, `
		INSERT INTO "Model" (id, "userId", name, type, "nsfwLevel", status, availability)
		  SELECT i, 3104901, 'Price ' || i, 'Checkpoint', 1, 'Published', 'Public' FROM generate_series(3104001, 3104012) i;
		INSERT INTO "ModelMetric" ("modelId", "userId", "thumbsUpCount", "nsfwLevel", status, availability, "lastVersionAt")
		  SELECT i, 3104901, 3105000 - i, 1, 'Published', 'Public', '2026-06-01 00:00:00' FROM generate_series(3104001, 3104012) i;
		INSERT INTO "ModelVersion" (id, "modelId", status, availability) VALUES
		  (3104101, 3104001, 'Published', 'Public'),
		  (3104102, 3104002, 'Published', 'Public'),
		  (3104103, 3104003, 'Published', 'Public'),
		  (3104104, 3104004, 'Published', 'Public'),
		  (3104105, 3104005, 'Published', 'Public'),
		  (3104106, 3104006, 'Published', 'Public'), (3104116, 3104006, 'Published', 'Public'),
		  (3104107, 3104007, 'Published', 'Public'),
		  (3104108, 3104008, 'Draft', 'Public'), (3104118, 3104008, 'Published', 'Public'),
		  (3104109, 3104009, 'Published', 'Public'), (3104119, 3104009, 'Published', 'Private'),
		  (3104110, 3104010, 'Published', 'Private'), (3104120, 3104010, 'Published', 'Public'),
		  (3104111, 3104011, 'Published', 'Public'),
		  (3104112, 3104012, 'Published', 'Public');
		INSERT INTO "PaidAccess" ("entityType", "entityId", "ownerId", "endsAt", "timeframeDays", terms) VALUES
		  ('ModelVersion', 3104102, 3104901, NULL, NULL, '{"download": {"price": 500}}'),
		  ('ModelVersion', 3104103, 3104901, NULL, NULL, '{"download": {"price": 1500}}'),
		  ('ModelVersion', 3104104, 3104901, NULL, NULL, '{"generation": {"price": 800}}'),
		  ('ModelVersion', 3104105, 3104901, NULL, NULL, '{"generation": {"free": true, "price": 300}}'),
		  ('ModelVersion', 3104116, 3104901, NULL, NULL, '{"download": {"price": 2000}}'),
		  ('ModelVersion', 3104107, 3104901, '2020-01-01 00:00:00', 7, '{"download": {"price": 500}}'),
		  ('ModelVersion', 3104108, 3104901, NULL, NULL, '{"download": {"price": 500}}'),
		  ('ModelVersion', 3104118, 3104901, NULL, NULL, '{"download": {"price": 5000}}'),
		  ('ModelVersion', 3104109, 3104901, NULL, NULL, '{"download": {"price": 5000}}'),
		  ('ModelVersion', 3104110, 3104901, NULL, NULL, '{"download": {"price": 500}}'),
		  ('ModelVersion', 3104120, 3104901, NULL, NULL, '{"download": {"price": 5000}}'),
		  ('ModelVersion', 3104111, 3104901, NULL, NULL, '{"download": {"price": "n/a"}, "generation": {"price": 800}}'),
		  ('ModelVersion', 3104112, 3104901, NULL, NULL, '{"generation": {"price": 150.5}}');
	`)
}

// The price range's SQL against Postgres: the expectations are those of civitai#11385's
// get-models-raw.price-range.pglite.test.ts over the same rows (its models 1–10 are 3104001–3104010),
// plus a string download price (the generation price is used: a jsonb_typeof guard, not a cast error)
// and a fractional one (compared as numeric). Both bounds inclusive; the free arm only without a
// minimum; Private versions count only where private models are shown.
func TestIntegrationModelPriceRange(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedPrice(t, pool)
	page := func(min int, max *int, hidePrivate bool) []int {
		ids := integIDs(integPage(t, pool, PageQuery{Take: 50, Sort: SortHighestRated, BrowsingLevel: 1,
			HidePrivate: hidePrivate, OnlyModelIDs: priceModels, PriceMin: min, PriceMax: max}))
		slices.Sort(ids)
		return ids
	}
	p := func(n int) *int { return &n }
	integWant(t, "no price", page(0, nil, true), priceModels)
	integWant(t, "1..1000", page(1, p(1000), true),
		[]int{priceDownload500, priceGeneration800, priceStringDownload, priceFractional})
	integWant(t, "min 1000", page(1000, nil, true),
		[]int{priceDownload1500, priceFreeAnd2000, priceDraft500, pricePrivateFree, pricePrivatePriced})
	integWant(t, "max 600", page(0, p(600), true),
		[]int{priceFree, priceDownload500, priceFreeAnd2000, priceExpired500, priceFractional})
	integWant(t, "max 0", page(0, p(0), true), []int{priceFree, priceFreeAnd2000, priceExpired500})
	integWant(t, "500..500 (inclusive)", page(500, p(500), true), []int{priceDownload500})
	integWant(t, "501..1000", page(501, p(1000), true), []int{priceGeneration800, priceStringDownload})
	integWant(t, "500..100 (reversed: empty)", page(500, p(100), true), []int{})
	// Private models shown: a Private free version is a price of 0, a Private priced one is in range.
	integWant(t, "max 600, private shown", page(0, p(600), false),
		[]int{priceFree, priceDownload500, priceFreeAnd2000, priceExpired500, pricePrivateFree, pricePrivatePriced, priceFractional})
	integWant(t, "1..1000, private shown", page(1, p(1000), false),
		[]int{priceDownload500, priceGeneration800, pricePrivatePriced, priceStringDownload, priceFractional})
}
