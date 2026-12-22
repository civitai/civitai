//go:build integration

package remixgallery

// The visibility statements (visibility_sql.go) against a real Postgres: that the driver binds and
// scans what they carry (the ingestion-state text casts, the jsonb path key, the int8 counts, the
// subscription row's columns, the jsonb settings and config) and that the answer composes from them.
// Ids live in 4_102_000..4_102_999.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The fixture: owner 4102001 (score 12345.7, a gold subscription), viewer 4102002, a second viewer
// 4102003 with a pending free submission. Host 4102101 R, in post 4102401; its image level prices 200,
// its post level offers 2 free slots (both within every tier's caps at that score, so the owner's
// unread tier does not change the answer), its owner's account rule is atOrBelow. One approved entry (R) and
// one approved team-waived free row: the reserved count is 2 less 1 waived. The placement config sets a
// 29% decline fee and a 10% platform share. The router's host check reads the host first: two more of
// the owner's images, 4102102 in an unpublished post (4102403) and 4102103 in a Private one (4102404),
// are hosts it refuses, as is any host to a viewer its owner blocked, or above the request's cap.
func TestIntegrationVisibility(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Placement" WHERE id BETWEEN 4102000 AND 4102999;
		DELETE FROM "PlacementSpace" WHERE id BETWEEN 4102000 AND 4102999;
		DELETE FROM "CustomerSubscription" WHERE id LIKE 'integ-rv-%';
		DELETE FROM "Product" WHERE id LIKE 'integ-rv-%';
		DELETE FROM "Price" WHERE id LIKE 'integ-rv-%';
		DELETE FROM "KeyValue" WHERE key = 'placement:config';
		DELETE FROM "Image" WHERE id BETWEEN 4102000 AND 4102999;
		DELETE FROM "Post" WHERE id BETWEEN 4102000 AND 4102999;
		DELETE FROM "User" WHERE id BETWEEN 4102000 AND 4102999;
		INSERT INTO "User" (id, username, meta) VALUES
		  (4102001, 'integ-rv-owner', '{"scores": {"total": 12345.7}}'),
		  (4102002, 'integ-rv-viewer', '{}'), (4102003, 'integ-rv-pending', NULL);
		INSERT INTO "Post" (id, "userId", "publishedAt", availability, "nsfwLevel") VALUES
		  (4102401, 4102001, '2021-02-01 00:00:00', 'Public', 4),
		  (4102402, 4102002, '2021-02-01 00:00:00', 'Public', 4),
		  (4102403, 4102001, NULL, 'Public', 4),
		  (4102404, 4102001, '2021-02-01 00:00:00', 'Private', 4);
		INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "postId", ingestion, type) VALUES
		  (4102101, 'integ-rv-host', 4102001, 4, 4102401, 'Scanned', 'image'),
		  (4102102, 'integ-rv-unpublished', 4102001, 4, 4102403, 'Scanned', 'image'),
		  (4102103, 'integ-rv-private', 4102001, 4, 4102404, 'Scanned', 'image'),
		  (4102301, 'integ-rv-301', 4102002, 4, 4102402, 'Scanned', 'image'),
		  (4102302, 'integ-rv-302', 4102003, 1, 4102402, 'Scanned', 'image');
		INSERT INTO "Placement" (id, surface, "targetType", "targetId", status, data, "placerId", free, "ownerId") VALUES
		  (4102201, 'remixGallery', 'image', 4102101, 'approved', '{"imageId": 4102301}', 4102002, false, 4102001),
		  (4102202, 'remixGallery', 'image', 4102101, 'pending', '{"imageId": 4102302}', 4102003, true, 4102001),
		  (4102203, 'remixGallery', 'image', 4102101, 'approved', '{"imageId": 4102301, "waiver": "team"}', 4102002, true, 4102001);
		INSERT INTO "PlacementSpace" (id, surface, "entityType", "entityId", mode, price, "freeSlots", settings) VALUES
		  (4102601, 'remixGallery', 'image', 4102101, 'review', 200, NULL, '{}'),
		  (4102602, 'remixGallery', 'post', 4102401, 'review', NULL, 2, NULL),
		  (4102603, 'remixGallery', 'user', 4102001, 'review', 900, NULL, '{"contentRule": "atOrBelow"}');
		INSERT INTO "KeyValue" (key, value) VALUES ('placement:config',
		  '{"declineFeeRates": {"remixGallery": 0.29}, "approvalShares": {"remixGallery": {"platform": 0.1}}}');
		INSERT INTO "Product" (id, active, name, metadata, provider) VALUES
		  ('integ-rv-prod', true, 'Gold', '{"tier": "gold", "monthlyBuzz": "5000"}', 'Paddle');
		INSERT INTO "Price" (id, active, currency, "unitAmount", interval, "intervalCount") VALUES
		  ('integ-rv-price', true, 'usd', 2500, 'month', 1);
		INSERT INTO "CustomerSubscription" (id, "userId", metadata, status, "priceId", "productId",
		  "cancelAtPeriodEnd", "currentPeriodStart", "currentPeriodEnd", "createdAt") VALUES
		  ('integ-rv-sub', 4102001, '{}', 'active', 'integ-rv-price', 'integ-rv-prod', false,
		   '2026-11-01', '2026-12-01', '2026-01-01');`)

	notBlocked := stubBlockedBy{ok: true}
	tail := `"pendingCount":0,"viewerPending":[],`
	for _, c := range []struct {
		name    string
		host    int
		level   int
		viewer  int
		cap     int
		blocked BlockedBy
		want    string
		reason  string
	}{
		{"a viewer who may submit, every level", 4102101, 31, 4102002, 0, notBlocked, `{"json":{"open":true,"hasEntries":true,"render":true,"price":200,"ownerId":4102001,` +
			`"ownerUsername":"integ-rv-owner","ownerShare":0.9,"freeSlots":2,"freeSlotsRemaining":1,"declineFee":58,` + tail +
			`"maxSubmissionLevel":4,"acceptedMaxLevel":null}}`, ""},
		// The route holds a signed-out request to PG (Cap 1), which refuses this R host (below); with no
		// cap the level alone decides what is listed.
		{"signed out, PG: the R entry not visible", 4102101, 1, 0, 0, nil, `{"json":{"open":true,"hasEntries":false,"render":true,"price":200,"ownerId":4102001,` +
			`"ownerUsername":"integ-rv-owner","ownerShare":0.9,"freeSlots":2,"freeSlotsRemaining":null,"declineFee":58,` + tail +
			`"maxSubmissionLevel":null,"acceptedMaxLevel":null}}`, ""},
		{"the owner", 4102101, 31, 4102001, 0, notBlocked, "", "remix-visibility-owner"},
		{"a viewer with a pending submission", 4102101, 31, 4102003, 0, notBlocked, "", "remix-visibility-viewer-pending"},
		{"signed out, an R host above the PG cap", 4102101, 1, 0, 1, nil, "", "remix-visibility-host-not-visible"},
		{"the host's owner blocked the viewer", 4102101, 31, 4102002, 0, stubBlockedBy{ids: []int{4102001}, ok: true}, "", "remix-visibility-host-not-visible"},
		{"signed out, a host in an unpublished post", 4102102, 31, 0, 0, nil, "", "remix-visibility-host-not-visible"},
		{"a viewer, a host in an unpublished post", 4102102, 31, 4102002, 0, notBlocked, "", "remix-visibility-host-not-visible"},
		{"a viewer, a host in another user's Private post", 4102103, 31, 4102002, 0, notBlocked, "", "remix-visibility-host-not-visible"},
		// The owner opens their own unpublished and Private hosts: the owner's view is handed back.
		{"the owner, their unpublished host", 4102102, 31, 4102001, 0, notBlocked, "", "remix-visibility-owner"},
		{"the owner, their Private host", 4102103, 31, 4102001, 0, notBlocked, "", "remix-visibility-owner"},
	} {
		d := &Deps{Replica: pool, Primary: pool, Hosts: &hydrate.PackedReader{}, BlockedBy: c.blocked}
		in := VisibilityInput{ImageID: c.host}
		v, err := ServeVisibility(integtest.Ctx(t), d, VisibilityRequest{Input: in, Level: c.level, ViewerID: c.viewer, Cap: c.cap})
		if c.reason != "" {
			if got := fallback.Reason(err); got != c.reason {
				t.Errorf("%s: %v, want %s", c.name, err, c.reason)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		b, err := superjson.Serialize(v)
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, b, c.want)
		}
	}
	// The owner's view on: the owner is answered, their queue counted on Postgres (the one pending
	// submission, listable and shown to them) and their gallery's ceiling (atOrBelow over an R host).
	d := &Deps{Replica: pool, Primary: pool, Hosts: &hydrate.PackedReader{}, BlockedBy: notBlocked, ServeOwnerView: true}
	v, err := ServeVisibility(integtest.Ctx(t), d, VisibilityRequest{Input: VisibilityInput{ImageID: 4102101}, Level: 31, ViewerID: 4102001})
	if err != nil {
		t.Fatalf("the owner, served: %v", err)
	}
	b, err := superjson.Serialize(v)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"json":{"open":true,"hasEntries":true,"render":true,"price":200,"ownerId":4102001,` +
		`"ownerUsername":"integ-rv-owner","ownerShare":0.9,"freeSlots":2,"freeSlotsRemaining":null,"declineFee":58,` +
		`"pendingCount":1,"viewerPending":[],"maxSubmissionLevel":null,"acceptedMaxLevel":4}}`
	if string(b) != want {
		t.Errorf("the owner, served:\n got %s\nwant %s", b, want)
	}
}
