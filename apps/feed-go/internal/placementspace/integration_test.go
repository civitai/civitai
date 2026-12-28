//go:build integration

package placementspace

// placement.getSpace's statements (internal/placement) against a real Postgres: that the driver binds
// and scans what they carry (the int4 levels, the jsonb settings and its key order, the numeric score's
// floor, the subscription row's columns, the int8 counts, the jsonb path key) and that the answer
// composes from them. Ids live in 4_128_000..4_128_999. The placement config row is shared with other
// packages' integration tests and only read here: none of them sets a sticker entry, so the sticker
// surface reads its defaults whether or not one is there.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

type known bool

func (k known) Off() bool { return bool(k) }

// The fixture: owner 4128001 (score 30000.4, a gold subscription) with a video 4128101 in post 4128401.
// The image level sets mode auto and price 700, the post 3 free slots, the account takes stickers on
// images only (closing the account level, which the image level outranks) and sets a key the image level
// overrides. Three free placements on the video: one pending, one approved and team-waived, one declined
// (not held): 2 held less 1 waived. Owner 4128002 (no score row's total, no subscription) has image
// 4128102 with no space row at all.
func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Placement" WHERE id BETWEEN 4128000 AND 4128999;
		DELETE FROM "PlacementSpace" WHERE id BETWEEN 4128000 AND 4128999;
		DELETE FROM "CustomerSubscription" WHERE id LIKE 'integ-ps-%';
		DELETE FROM "Product" WHERE id LIKE 'integ-ps-%';
		DELETE FROM "Price" WHERE id LIKE 'integ-ps-%';
		DELETE FROM "Image" WHERE id BETWEEN 4128000 AND 4128999;
		DELETE FROM "Post" WHERE id BETWEEN 4128000 AND 4128999;
		DELETE FROM "User" WHERE id BETWEEN 4128000 AND 4128999;
		INSERT INTO "User" (id, username, meta) VALUES
		  (4128001, 'integ-ps-owner', '{"scores": {"total": 30000.4}}'),
		  (4128002, NULL, '{}'),
		  (4128003, 'integ-ps-placer', NULL);
		INSERT INTO "Post" (id, "userId", "publishedAt", availability, "nsfwLevel") VALUES
		  (4128401, 4128001, '2021-02-01 00:00:00', 'Public', 1);
		INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "postId", ingestion, type) VALUES
		  (4128101, 'integ-ps-video', 4128001, 1, 4128401, 'Scanned', 'video'),
		  (4128102, 'integ-ps-image', 4128002, 1, NULL, 'Scanned', 'image');
		INSERT INTO "Placement" (id, surface, "targetType", "targetId", status, data, "placerId", free) VALUES
		  (4128201, 'sticker', 'image', 4128101, 'pending', '{}', 4128003, true),
		  (4128202, 'sticker', 'image', 4128101, 'approved', '{"waiver": "team"}', 4128003, true),
		  (4128203, 'sticker', 'image', 4128101, 'declined', '{}', 4128003, true),
		  (4128204, 'remixGallery', 'image', 4128101, 'pending', '{}', 4128003, true);
		INSERT INTO "PlacementSpace" (id, surface, "entityType", "entityId", mode, price, "freeSlots", settings) VALUES
		  (4128601, 'sticker', 'image', 4128101, 'auto', 700, NULL, '{"x": 1, "theme": "light"}'),
		  (4128602, 'sticker', 'post', 4128401, 'review', NULL, 3, NULL),
		  (4128603, 'sticker', 'user', 4128001, 'review', 50, 9, '{"theme": "dark", "mediaTypes": ["image"]}'),
		  (4128604, 'remixGallery', 'image', 4128101, 'off', 1, 1, '{}');
		INSERT INTO "Product" (id, active, name, metadata, provider) VALUES
		  ('integ-ps-prod', true, 'Gold', '{"tier": "gold", "monthlyBuzz": "5000"}', 'Paddle');
		INSERT INTO "Price" (id, active, currency, "unitAmount", interval, "intervalCount") VALUES
		  ('integ-ps-price', true, 'usd', 2500, 'month', 1);
		INSERT INTO "CustomerSubscription" (id, "userId", metadata, status, "priceId", "productId",
		  "cancelAtPeriodEnd", "currentPeriodStart", "currentPeriodEnd", "createdAt") VALUES
		  ('integ-ps-sub', 4128001, '{}', 'active', 'integ-ps-price', 'integ-ps-prod', false,
		   '2026-11-01', '2026-12-01', '2026-01-01');`)

	d := &Deps{Primary: pool, Replica: pool, ReadCache: known(true), TierKey: "tier"}
	for _, c := range []struct {
		name   string
		id     int
		want   string
		reason string
	}{
		{"every level", 4128101, `{"ownerId":4128001,"mediaType":"video","ownerUsername":"integ-ps-owner","mode":"auto","setPrice":700,` +
			`"price":700,"cap":2500,"ownerShare":1,"declineFee":210,"declineFeeRate":0.3,"hostDeclineFeePercent":null,"setFreeSlots":3,` +
			`"freeSlots":3,"freeSlotCap":8,"freeSlotsRemaining":2,"settings":{"theme":"light","mediaTypes":["image"],"x":1}}`, ""},
		{"no space row", 4128102, `{"ownerId":4128002,"mediaType":"image","ownerUsername":null,"mode":"review","setPrice":100,` +
			`"price":100,"cap":100,"ownerShare":1,"declineFee":30,"declineFeeRate":0.3,"hostDeclineFeePercent":null,"setFreeSlots":1,` +
			`"freeSlots":1,"freeSlotCap":1,"freeSlotsRemaining":1,"settings":{}}`, ""},
		{"no image", 4128999, "", "placement-space-no-image"},
	} {
		v, err := Serve(integtest.Ctx(t), d, Input{Surface: "sticker", TargetType: "image", TargetID: c.id})
		if c.reason != "" {
			if got := fallback.Reason(err); got != c.reason {
				t.Errorf("%s: %v, want %s", c.name, err, c.reason)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		b, err := superjson.Plain(v)
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, b, c.want)
		}
	}
}
