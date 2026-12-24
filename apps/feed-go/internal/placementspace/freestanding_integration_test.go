//go:build integration

package placementspace

// placement.getFreeStanding's counts (FreeStanding) against a real Postgres: that pgx binds what the
// statements carry (the ISO day start into `::timestamp`, the bool, the jsonb path key) and that each
// predicate holds. Ids live in 4_129_000..4_129_999; the placer is 4129001, and each statement filters by
// it, so other tests' rows do not reach it.

import (
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

func TestIntegrationFreeStanding(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Placement" WHERE id BETWEEN 4129000 AND 4129999;
		INSERT INTO "Placement" (id, surface, "targetType", "targetId", status, data, "placerId", free, "createdAt") VALUES
		  -- today (the day of 2026-12-23): a free sticker on image 4129101, one team-waived, one event-waived
		  (4129001, 'sticker', 'image', 4129101, 'pending',  '{}',                   4129001, true,  '2026-12-23 00:00:00'),
		  (4129002, 'sticker', 'image', 4129102, 'approved', '{"waiver": "team"}',   4129001, true,  '2026-12-23 09:00:00'),
		  (4129003, 'remixGallery', 'image', 4129103, 'declined', '{"waiver": "event"}', 4129001, true, '2026-12-23 23:59:59.999'),
		  -- the millisecond before the day: not today
		  (4129004, 'sticker', 'image', 4129104, 'pending',  '{}',                   4129001, true,  '2026-12-22 23:59:59.999'),
		  -- paid, and another placer's: never counted
		  (4129005, 'sticker', 'image', 4129101, 'pending',  '{}',                   4129001, false, '2026-12-23 10:00:00'),
		  (4129006, 'sticker', 'image', 4129101, 'pending',  '{}',                   4129002, true,  '2026-12-23 10:00:00'),
		  -- an older free one on image 4129104, team-waived: it spends nothing there
		  (4129007, 'sticker', 'image', 4129104, 'approved', '{"waiver": "team"}',   4129001, true,  '2026-11-01 00:00:00');
	`)
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		target int
		want   string
	}{
		// today: 3 free rows less 1 team and 1 event = 1 used, so none remain.
		{4129101, `{"json":{"used":1,"remaining":0,"resetsAt":"2026-12-24T00:00:00.000Z","usedHere":true},"meta":{"values":{"resetsAt":["Date"]},"v":1}}`},
		// 4129102's only free row is team-waived; 4129104's are yesterday's (counted here: every day) and a
		// team-waived one: used here by the first.
		{4129102, `{"json":{"used":1,"remaining":0,"resetsAt":"2026-12-24T00:00:00.000Z","usedHere":false},"meta":{"values":{"resetsAt":["Date"]},"v":1}}`},
		{4129104, `{"json":{"used":1,"remaining":0,"resetsAt":"2026-12-24T00:00:00.000Z","usedHere":true},"meta":{"values":{"resetsAt":["Date"]},"v":1}}`},
		{4129199, `{"json":{"used":1,"remaining":0,"resetsAt":"2026-12-24T00:00:00.000Z","usedHere":false},"meta":{"values":{"resetsAt":["Date"]},"v":1}}`},
	} {
		got, err := FreeStanding(integtest.Ctx(t), pool, 4129001, Input{Surface: "sticker", TargetType: "image", TargetID: c.target}, now)
		if err != nil {
			t.Fatal(err)
		}
		b, err := superjson.Serialize(got)
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != c.want {
			t.Errorf("target %d: %s\nwant %s", c.target, b, c.want)
		}
	}
	// The next day (and a non-UTC instant on it): nothing used, one remaining.
	next := time.Date(2026, 12, 24, 1, 0, 0, 0, time.FixedZone("x", 5*3600)) // 2026-12-23T20:00Z: still the 23rd
	got, err := FreeStanding(integtest.Ctx(t), pool, 4129001, Input{Surface: "sticker", TargetType: "image", TargetID: 4129199}, next)
	if b, _ := superjson.Serialize(got); err != nil || string(b) != `{"json":{"used":1,"remaining":0,"resetsAt":"2026-12-24T00:00:00.000Z","usedHere":false},"meta":{"values":{"resetsAt":["Date"]},"v":1}}` {
		t.Errorf("a non-UTC instant on the 23rd: %s, %v", b, err)
	}
	got, err = FreeStanding(integtest.Ctx(t), pool, 4129001, Input{Surface: "sticker", TargetType: "image", TargetID: 4129199}, time.Date(2026, 12, 24, 0, 0, 0, 0, time.UTC))
	if b, _ := superjson.Serialize(got); err != nil || string(b) != `{"json":{"used":0,"remaining":1,"resetsAt":"2026-12-25T00:00:00.000Z","usedHere":false},"meta":{"values":{"resetsAt":["Date"]},"v":1}}` {
		t.Errorf("the next day: %s, %v", b, err)
	}
}
