//go:build integration

package activesales

// The lookup statement (LookupSQL) against a real Postgres: every predicate the answer depends on, the
// dearest covered version as the anchor, and that the driver binds the ids and the instant and scans
// what the statement carries (the SaleDiscountType value, the terms jsonb, the timestamp(3) columns).
// Ids live in 4_127_000..4_127_999.

import (
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The fixture, at now (the statement's and the pick's instant):
//
//	model 4127001 (owner 4127901): versions 4127101 Published (download 300), 4127102 Published
//	  (download 500, generation 700), 4127103 Draft (download 9999: not a covered price);
//	  sale 4127501 by the owner, 33%, live, over all three -> anchor 700, badged;
//	  sale 4127502 by another user over 4127101 -> not the owner's, left out;
//	  sale 4127503 by the owner, cancelled an hour ago -> left out;
//	  sale 4127504 by the owner, ended yesterday -> left out.
//	model 4127002 (owner 4127901): version 4127201 Published under a timed (7-day) gate, sale 4127505 by
//	  the owner -> left out (permanent gates only).
//	model 4127003 (owner 4127901): version 4127301 Published (download 100), sale 4127506 by the owner
//	  starting tomorrow -> a row (not ended), no badge (not started).
//	model 4127004: no versions -> nothing.
func TestIntegrationLookup(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "ModelVersionSaleItem" WHERE "saleId" BETWEEN 4127000 AND 4127999;
		DELETE FROM "ModelVersionSale" WHERE id BETWEEN 4127000 AND 4127999;
		DELETE FROM "PaidAccess" WHERE "entityId" BETWEEN 4127000 AND 4127999;
		DELETE FROM "ModelVersion" WHERE id BETWEEN 4127000 AND 4127999;
		DELETE FROM "Model" WHERE id BETWEEN 4127000 AND 4127999;
		INSERT INTO "Model" (id, "userId") VALUES (4127001, 4127901), (4127002, 4127901), (4127003, 4127901), (4127004, 4127901);
		INSERT INTO "ModelVersion" (id, "modelId", status) VALUES
		  (4127101, 4127001, 'Published'), (4127102, 4127001, 'Published'), (4127103, 4127001, 'Draft'),
		  (4127201, 4127002, 'Published'), (4127301, 4127003, 'Published');
		INSERT INTO "PaidAccess" ("entityType", "entityId", "ownerId", "timeframeDays", terms) VALUES
		  ('ModelVersion', 4127101, 4127901, NULL, '{"download": {"price": 300}}'),
		  ('ModelVersion', 4127102, 4127901, NULL, '{"download": {"price": 500}, "generation": {"price": 700}}'),
		  ('ModelVersion', 4127103, 4127901, NULL, '{"download": {"price": 9999}}'),
		  ('ModelVersion', 4127201, 4127901, 7, '{"download": {"price": 800}}'),
		  ('ModelVersion', 4127301, 4127901, NULL, '{"download": {"price": 100}}');
		INSERT INTO "ModelVersionSale" (id, "userId", "discountType", "discountAmount", "startsAt", "endsAt", "canceledAt") VALUES
		  (4127501, 4127901, 'Percent', 33, '2026-12-03 10:00:00', '2026-12-05 10:00:00', NULL),
		  (4127502, 4127902, 'Fixed', 250, '2026-12-03 10:00:00', '2026-12-05 10:00:00', NULL),
		  (4127503, 4127901, 'Fixed', 290, '2026-12-03 10:00:00', '2026-12-05 10:00:00', '2026-12-04 09:00:00'),
		  (4127504, 4127901, 'Percent', 90, '2026-12-01 10:00:00', '2026-12-03 10:00:00', NULL),
		  (4127505, 4127901, 'Percent', 50, '2026-12-03 10:00:00', '2026-12-05 10:00:00', NULL),
		  (4127506, 4127901, 'Percent', 50, '2026-12-05 10:00:00', '2026-12-06 10:00:00', NULL);
		INSERT INTO "ModelVersionSaleItem" ("saleId", "modelVersionId") VALUES
		  (4127501, 4127101), (4127501, 4127102), (4127501, 4127103),
		  (4127502, 4127101), (4127503, 4127101), (4127504, 4127102),
		  (4127505, 4127201), (4127506, 4127301);
	`)
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	ctx := integtest.Ctx(t)

	found, err := lookup(ctx, pool, []int{4127004, 4127003, 4127002, 4127001}, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(found) != 2 || len(found[4127001]) != 1 || len(found[4127003]) != 1 {
		t.Fatalf("lookup %+v; want one window each for 4127001 and 4127003", found)
	}
	w := found[4127001][0]
	want := window{saleID: 4127501, startsAtMs: float64(now.Add(-24 * time.Hour).UnixMilli()),
		endsAtMs: float64(now.Add(24 * time.Hour).UnixMilli()), discountType: "Percent", discount: 33, anchorPrice: 700}
	if w != want {
		t.Errorf("4127001 window %+v, want %+v", w, want)
	}

	// Through Serve with an empty cache: every id a miss, one statement, 33% of 700 badged.
	got, err := Serve(ctx, &Deps{Cache: &hydrate.PackedReader{}, Replica: pool}, []int{4127004, 4127003, 4127002, 4127001}, now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.SerializeBuffer(got)
	if err != nil {
		t.Fatal(err)
	}
	const wantBody = `{"json":{"4127001":{"endsAt":"2026-12-05T10:00:00.000Z","discountType":"Percent","discountAmount":33}},"meta":{"values":{"4127001.endsAt":["Date"]},"v":1}}`
	if string(b.Bytes()) != wantBody {
		t.Errorf("answer\n got %s\nwant %s", b.Bytes(), wantBody)
	}
}
