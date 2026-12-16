//go:build integration

package donationgoal

// This package's statements against a real Postgres: the visibility read (the enum columns as text, a
// null release time, poi), the lookup's three statements as kysely and Prisma.sql spell them (the
// PaidAccessEntityType enum and the boolean bound as parameters, the SUM per goal), the paid-access row
// and the owner's jsonb settings, then Serve over an empty cache. Ids live in 4_151_000..4_151_999.

import (
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The fixture, at now:
//
//	model 4151001 (owner 4151901, Published): version 4151101 Published, released yesterday, early
//	  access until tomorrow; one active goal 4151301 (user 4151901, null description) with donations of
//	  40 and 60, one inactive goal 4151302 (left out);
//	model 4151002 (owner 4151902, Published, poi): version 4151201 Published, no release time;
//	user 4151901's settings say `hideDonationGoals: false`, then (below) true.
func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Donation" WHERE id BETWEEN 4151000 AND 4151999;
		DELETE FROM "DonationGoal" WHERE id BETWEEN 4151000 AND 4151999;
		DELETE FROM "PaidAccess" WHERE "entityId" BETWEEN 4151000 AND 4151999;
		DELETE FROM "ModelVersion" WHERE id BETWEEN 4151000 AND 4151999;
		DELETE FROM "Model" WHERE id BETWEEN 4151000 AND 4151999;
		DELETE FROM "User" WHERE id BETWEEN 4151000 AND 4151999;
		INSERT INTO "User" (id, settings) VALUES (4151901, '{"hideDonationGoals": false}'), (4151902, NULL);
		INSERT INTO "Model" (id, "userId", status, poi) VALUES
		  (4151001, 4151901, 'Published', false), (4151002, 4151902, 'Published', true);
		INSERT INTO "ModelVersion" (id, "modelId", status, "publishedAt", availability) VALUES
		  (4151101, 4151001, 'Published', '2026-12-03 10:00:00', 'EarlyAccess'),
		  (4151201, 4151002, 'Published', NULL, 'Public');
		INSERT INTO "PaidAccess" ("entityType", "entityId", "ownerId", "endsAt", "timeframeDays", terms) VALUES
		  ('ModelVersion', 4151101, 4151901, '2026-12-05 10:00:00', 2, '{}');
		INSERT INTO "DonationGoal" (id, "userId", title, description, "goalAmount", "entityType", "entityId", "createdAt", active) VALUES
		  (4151301, 4151901, 'Upkeep', NULL, 500, 'ModelVersion', 4151101, '2026-12-01 08:30:00.123', true),
		  (4151302, 4151901, 'Old', 'x', 900, 'ModelVersion', 4151101, '2026-11-01 00:00:00', false);
		INSERT INTO "Donation" (id, "userId", "donationGoalId", amount) VALUES
		  (4151401, 4151902, 4151301, 40), (4151402, 4151902, 4151301, 60), (4151403, 4151902, 4151302, 7);
	`)
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	ctx := integtest.Ctx(t)

	v, err := visibility(ctx, pool, 4151101)
	if err != nil || v == nil {
		t.Fatalf("visibility: %+v, %v", v, err)
	}
	if !v.visible(now) || v.private() || v.ownerID != 4151901 || v.availability != "EarlyAccess" {
		t.Errorf("4151101 read %+v; want visible, not private, owner 4151901, EarlyAccess", v)
	}
	if v, err := visibility(ctx, pool, 4151201); err != nil || v == nil || v.publishedAt != nil || !v.poi || v.visible(now) {
		t.Errorf("4151201 read %+v, %v; want no release time, poi, not visible", v, err)
	}
	if v, err := visibility(ctx, pool, 4151999); err != nil || v != nil {
		t.Errorf("a missing version: %+v, %v; want none", v, err)
	}

	// Through Serve with an empty cache: the lookup (the inactive goal left out, 100 donated), the
	// gate's row (live), the settings (not opted out).
	got, err := Serve(ctx, &Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: pool}, 4151101, 4151902, now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.SerializeBuffer(got)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"json":{"id":4151301,"goalAmount":500,"title":"Upkeep","active":true,"userId":4151901,` +
		`"createdAt":"2026-12-01T08:30:00.123Z","description":null,"total":100},"meta":{"values":{"createdAt":["Date"]},"v":1}}`
	if string(b.Bytes()) != want {
		t.Errorf("answer\n got %s\nwant %s", b.Bytes(), want)
	}

	// The opt-out read on jsonb: opted out, and no membership entry, is the hand-back.
	integtest.Exec(t, pool, `UPDATE "User" SET settings = '{"hideDonationGoals": true}' WHERE id = 4151901;`)
	if _, err := Serve(ctx, &Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: pool}, 4151101, 4151902, now); fallback.Reason(err) != ReasonMembershipMiss {
		t.Errorf("opted out with no membership entry: %v, want %s", err, ReasonMembershipMiss)
	}

	// The gate over: null, after the same lookup.
	if got, err := Serve(ctx, &Deps{Cache: &hydrate.PackedReader{Redis: testkit.NewRedis()}, Replica: pool}, 4151101, 4151902, now.Add(48*time.Hour)); err != nil || got != nil {
		t.Errorf("after the gate's end: %v, %v; want nil", got, err)
	}
}
