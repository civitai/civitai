//go:build integration

package modelfeed

// listModelStake's statements against a real Postgres (testdata/integration/schema.sql). Ids live in
// 3_105_000..3_105_999, used by no other test.

import (
	"reflect"
	"sort"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// Viewer 3105901's stake: one recommended review (3105001); reviews that are not recommended,
// excluded, a ToS violation, or another user's do not count; Favorite, Notify and Mute engagements
// count (Mute muted), Hide does not, and another user's do not. Each row carries the model's owner
// and the touch time in epoch milliseconds (2026-06-01T10:00:00.125Z = 1780308000125).
func TestIntegrationPersonalLeadStake(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Model" WHERE id BETWEEN 3105000 AND 3105999;
		DELETE FROM "ResourceReview" WHERE id BETWEEN 3105000 AND 3105999;
		DELETE FROM "ModelEngagement" WHERE "modelId" BETWEEN 3105000 AND 3105999;
		INSERT INTO "Model" (id, "userId") VALUES
		  (3105001, 3105801), (3105002, 3105802), (3105003, 3105803), (3105004, 3105804),
		  (3105005, 3105805), (3105006, 3105806), (3105007, 3105807), (3105008, 3105808);
		INSERT INTO "ResourceReview" (id, "modelId", "modelVersionId", rating, recommended, "userId", exclude, "tosViolation", "createdAt") VALUES
		  (3105101, 3105001, 1, 5, true,  3105901, false, false, '2026-06-01 10:00:00.125'),
		  (3105102, 3105002, 1, 1, false, 3105901, false, false, '2026-06-01 10:00:00'),
		  (3105103, 3105003, 1, 5, true,  3105901, true,  false, '2026-06-01 10:00:00'),
		  (3105104, 3105004, 1, 5, true,  3105901, false, true,  '2026-06-01 10:00:00'),
		  (3105105, 3105005, 1, 5, true,  3105902, false, false, '2026-06-01 10:00:00');
		INSERT INTO "ModelEngagement" ("userId", "modelId", type, "createdAt") VALUES
		  (3105901, 3105005, 'Favorite', '2026-06-02 00:00:00'),
		  (3105901, 3105006, 'Notify',   '2026-06-03 00:00:00'),
		  (3105901, 3105007, 'Mute',     '2026-06-04 00:00:00'),
		  (3105901, 3105008, 'Hide',     '2026-06-05 00:00:00'),
		  (3105902, 3105006, 'Favorite', '2026-06-06 00:00:00');
	`)
	got, err := (&PersonalLeadStore{DB: pool}).Stake(integtest.Ctx(t), 3105901)
	if err != nil {
		t.Fatal(err)
	}
	want := []PersonalLeadStake{
		{ModelID: 3105001, UserID: 3105801, TouchedMs: 1780308000125},
		{ModelID: 3105005, UserID: 3105805, TouchedMs: 1780358400000},
		{ModelID: 3105006, UserID: 3105806, TouchedMs: 1780444800000, Notify: true},
		{ModelID: 3105007, UserID: 3105807, TouchedMs: 1780531200000, Muted: true},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v, want %+v", got, want)
	}
}

// The Notify read is newest first and capped at 500: of 501 Notify engagements, the oldest is dropped.
func TestIntegrationPersonalLeadStakeNotifyCap(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Model" WHERE id BETWEEN 3105000 AND 3105999;
		DELETE FROM "ResourceReview" WHERE id BETWEEN 3105000 AND 3105999;
		DELETE FROM "ModelEngagement" WHERE "modelId" BETWEEN 3105000 AND 3105999;
		INSERT INTO "Model" (id, "userId") SELECT 3105000 + g, 3105800 FROM generate_series(1, 501) g;
		INSERT INTO "ModelEngagement" ("userId", "modelId", type, "createdAt")
		  SELECT 3105903, 3105000 + g, 'Notify', timestamp '2026-06-01' + g * interval '1 minute' FROM generate_series(1, 501) g;
	`)
	got, err := (&PersonalLeadStore{DB: pool}).Stake(integtest.Ctx(t), 3105903)
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]int, len(got))
	for i, s := range got {
		ids[i] = s.ModelID
	}
	sort.Ints(ids)
	if len(ids) != 500 || ids[0] != 3105002 || ids[499] != 3105501 {
		t.Fatalf("%d rows, first %v last %v; want 500, 3105002 .. 3105501", len(ids), ids[:1], ids[len(ids)-1:])
	}
}

// listRecentFollows: viewer 3105904's Follow rows after the cutoff, with the follow time in epoch
// milliseconds; an older follow, a Hide, a Block and another viewer's follow do not count.
func TestIntegrationPersonalLeadFollows(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "UserEngagement" WHERE "userId" BETWEEN 3105900 AND 3105999;
		INSERT INTO "UserEngagement" ("userId", "targetUserId", type, "createdAt") VALUES
		  (3105904, 3105811, 'Follow', '2026-06-01 10:00:00.125'),
		  (3105904, 3105812, 'Follow', '2026-05-01 00:00:00'),
		  (3105904, 3105813, 'Hide',   '2026-06-01 00:00:00'),
		  (3105904, 3105814, 'Block',  '2026-06-01 00:00:00'),
		  (3105905, 3105815, 'Follow', '2026-06-01 00:00:00');
	`)
	// 2026-05-15T00:00:00Z.
	got, err := (&PersonalLeadStore{DB: pool}).Follows(integtest.Ctx(t), 3105904, 1778803200000)
	if err != nil {
		t.Fatal(err)
	}
	if want := []PersonalLeadFollow{{UserID: 3105811, FollowedMs: 1780308000125}}; !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v, want %+v", got, want)
	}
}

// The follow read is newest first and capped at personalLeadFollowsLimit: of 1001 recent follows the
// oldest is dropped, and a follow before the cutoff never counts.
func TestIntegrationPersonalLeadFollowsCap(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "UserEngagement" WHERE "userId" BETWEEN 3105900 AND 3105999;
		INSERT INTO "UserEngagement" ("userId", "targetUserId", type, "createdAt")
		  SELECT 3105906, 3110000 + g, 'Follow', timestamp '2026-06-01' + g * interval '1 minute' FROM generate_series(1, 1001) g;
		INSERT INTO "UserEngagement" ("userId", "targetUserId", type, "createdAt") VALUES
		  (3105906, 3109999, 'Follow', '2026-05-01 00:00:00');
	`)
	// 2026-05-15T00:00:00Z.
	got, err := (&PersonalLeadStore{DB: pool}).Follows(integtest.Ctx(t), 3105906, 1778803200000)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != personalLeadFollowsLimit || got[0].UserID != 3111001 || got[len(got)-1].UserID != 3110002 {
		t.Fatalf("%d rows, first %v last %v; want %d, 3111001 .. 3110002", len(got), got[:1], got[len(got)-1:], personalLeadFollowsLimit)
	}
}
