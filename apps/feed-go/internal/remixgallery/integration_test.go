//go:build integration

package remixgallery

// The card-summaries statements (sql.go) against a real Postgres: every visibility clause the answer
// depends on, the order of the thumbnails, the storylines' gates, and that the driver binds and scans
// what the statements carry (the Availability value, the MediaType column, the previews jsonb, the
// int8 window counts). Ids live in 4_101_000..4_101_999.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The fixture:
//
//	users: 4101001 host owner, 4101002 remixer-a, 4101004 starter, 4101006 blocked (the host owner blocks
//	them), 4101007 the owner of host 3
//	host 4101101 PG, open, default rule (atOrBelow); placements:
//	  4101201 approved, image 4101301 PG, pinned            -> shown first
//	  4101202 approved, image 4101302 PG, position 1         -> shown second
//	  4101203 approved, image 4101303 PG on a Private post   -> hidden
//	  4101204 pending,  image 4101304 PG                     -> hidden
//	  4101205 approved, image 4101305 R (above the host)     -> hidden by the rule
//	host 4101102 R, flagged minor: 4101206 approved image 4101306 R -> hidden (the minor ceiling);
//	  4101207 approved image 4101307 PG -> shown
//	host 4101103 PG, its owner's account rule `any`: 4101208 approved image 4101308 R -> shown at R
//	host 4101104 PG, its image-level space `off`
//	storylines: 4101501 by starter sparked on host 1 (chapter 1 post 4101401, image 4101309 PG);
//	  4101502 by the blocked user on host 1; 4101503 by starter on host 4 (gallery off; its chapter 1,
//	  post 4101405, is visible, so only the gallery's mode hides it)
func TestIntegrationCardSummaries(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "Placement" WHERE id BETWEEN 4101000 AND 4101999;
		DELETE FROM "PlacementSpace" WHERE id BETWEEN 4101000 AND 4101999;
		DELETE FROM "UserEngagement" WHERE "userId" BETWEEN 4101000 AND 4101999;
		DELETE FROM "StorylineChapter" WHERE id BETWEEN 4101000 AND 4101999;
		DELETE FROM "Storyline" WHERE id BETWEEN 4101000 AND 4101999;
		DELETE FROM "Image" WHERE id BETWEEN 4101000 AND 4101999;
		DELETE FROM "Post" WHERE id BETWEEN 4101000 AND 4101999;
		DELETE FROM "User" WHERE id BETWEEN 4101000 AND 4101999;
		INSERT INTO "User" (id, username) VALUES
		  (4101001, 'integ-rg-host'), (4101002, 'integ-rg-remixer'), (4101004, 'integ-rg-starter'),
		  (4101006, 'integ-rg-blocked'), (4101007, 'integ-rg-host3');
		INSERT INTO "Post" (id, "userId", "publishedAt", availability, "nsfwLevel") VALUES
		  (4101401, 4101004, '2021-02-01 00:00:00', 'Public', 1),
		  (4101402, 4101002, '2021-02-01 00:00:00', 'Public', 1),
		  (4101403, 4101002, '2021-02-01 00:00:00', 'Private', 1),
		  (4101404, 4101006, '2021-02-01 00:00:00', 'Public', 1),
		  (4101405, 4101004, '2021-02-01 00:00:00', 'Public', 1);
		INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "postId", ingestion, type, minor, index) VALUES
		  (4101101, 'integ-rg-h1', 4101001, 1, NULL, 'Scanned', 'image', false, NULL),
		  (4101102, 'integ-rg-h2', 4101001, 4, NULL, 'Scanned', 'image', true, NULL),
		  (4101103, 'integ-rg-h3', 4101007, 1, NULL, 'Scanned', 'image', false, NULL),
		  (4101104, 'integ-rg-h4', 4101001, 1, NULL, 'Scanned', 'image', false, NULL),
		  (4101301, 'integ-rg-301', 4101002, 1, 4101402, 'Scanned', 'image', false, 0),
		  (4101302, 'integ-rg-302', 4101002, 1, 4101402, 'Scanned', 'video', false, 1),
		  (4101303, 'integ-rg-303', 4101002, 1, 4101403, 'Scanned', 'image', false, 0),
		  (4101304, 'integ-rg-304', 4101002, 1, 4101402, 'Scanned', 'image', false, 2),
		  (4101305, 'integ-rg-305', 4101002, 4, 4101402, 'Scanned', 'image', false, 3),
		  (4101306, 'integ-rg-306', 4101002, 4, 4101402, 'Scanned', 'image', false, 4),
		  (4101307, 'integ-rg-307', 4101002, 1, 4101402, 'Scanned', 'image', false, 5),
		  (4101308, 'integ-rg-308', 4101002, 4, 4101402, 'Scanned', 'image', false, 6),
		  (4101309, 'integ-rg-309', 4101004, 1, 4101401, 'Scanned', 'image', false, 0),
		  (4101310, 'integ-rg-310', 4101006, 1, 4101404, 'Scanned', 'image', false, 0);
		INSERT INTO "Placement" (id, surface, "targetType", "targetId", status, data) VALUES
		  (4101201, 'remixGallery', 'image', 4101101, 'approved', '{"imageId": 4101301, "pinnedAt": "2026-01-01"}'),
		  (4101202, 'remixGallery', 'image', 4101101, 'approved', '{"imageId": 4101302, "position": 1}'),
		  (4101203, 'remixGallery', 'image', 4101101, 'approved', '{"imageId": 4101303}'),
		  (4101204, 'remixGallery', 'image', 4101101, 'pending', '{"imageId": 4101304}'),
		  (4101205, 'remixGallery', 'image', 4101101, 'approved', '{"imageId": 4101305}'),
		  (4101206, 'remixGallery', 'image', 4101102, 'approved', '{"imageId": 4101306}'),
		  (4101207, 'remixGallery', 'image', 4101102, 'approved', '{"imageId": 4101307}'),
		  (4101208, 'remixGallery', 'image', 4101103, 'approved', '{"imageId": 4101308}');
		INSERT INTO "PlacementSpace" (id, surface, "entityType", "entityId", mode, settings) VALUES
		  (4101601, 'remixGallery', 'user', 4101007, 'review', '{"contentRule": "any"}'),
		  (4101602, 'remixGallery', 'image', 4101104, 'off', '{}');
		INSERT INTO "UserEngagement" ("userId", "targetUserId", type) VALUES (4101001, 4101006, 'Block');
		INSERT INTO "Storyline" (id, "userId", title, "maxNsfwLevel", "sparkImageId") VALUES
		  (4101501, 4101004, 'A story', 1, 4101101),
		  (4101502, 4101006, 'Blocked story', 1, 4101101),
		  (4101503, 4101004, 'Off story', 1, 4101104);
		INSERT INTO "StorylineChapter" (id, "storylineId", "postId", "userId", depth) VALUES
		  (4101701, 4101501, 4101401, 4101004, 0),
		  (4101702, 4101502, 4101404, 4101006, 0),
		  (4101703, 4101503, 4101405, 4101004, 0);`)

	hidden := &fakeHidden{ok: true}
	d := &Deps{Replica: pool, Hosts: &hydrate.PackedReader{}, Hidden: hidden, Storylines: AudienceEveryone}
	ids := []int{4101101, 4101102, 4101103, 4101104, 4101199}
	story := `"storylines":{"count":1,"entries":[{"storylineId":4101501,"title":"A story","username":"integ-rg-starter","previews":[{"url":"integ-rg-309","type":"image","nsfwLevel":1}]}]}`
	entry := func(id int, url, typ string, level int) string {
		return `{"imageId":` + itoa(id) + `,"url":"` + url + `","type":"` + typ + `","username":"integ-rg-remixer","nsfwLevel":` + itoa(level) + `}`
	}
	for _, c := range []struct {
		name     string
		level    int
		viewer   int
		excluded []int
		want     string
	}{
		{"every level, signed out", 31, 0, nil, `{"json":{` +
			`"4101101":{"count":2,"entries":[` + entry(4101301, "integ-rg-301", "image", 1) + `,` + entry(4101302, "integ-rg-302", "video", 1) + `],` + story + `},` +
			`"4101102":{"count":1,"entries":[` + entry(4101307, "integ-rg-307", "image", 1) + `]},` +
			`"4101103":{"count":1,"entries":[` + entry(4101308, "integ-rg-308", "image", 4) + `]}}}`},
		{"PG, signed out: the R entry on host 3 hidden", 1, 0, nil, `{"json":{` +
			`"4101101":{"count":2,"entries":[` + entry(4101301, "integ-rg-301", "image", 1) + `,` + entry(4101302, "integ-rg-302", "video", 1) + `],` + story + `},` +
			`"4101102":{"count":1,"entries":[` + entry(4101307, "integ-rg-307", "image", 1) + `]}}}`},
		{"PG, a viewer who hid the starter: no storyline", 1, 4101009, []int{4101004}, `{"json":{` +
			`"4101101":{"count":2,"entries":[` + entry(4101301, "integ-rg-301", "image", 1) + `,` + entry(4101302, "integ-rg-302", "video", 1) + `]},` +
			`"4101102":{"count":1,"entries":[` + entry(4101307, "integ-rg-307", "image", 1) + `]}}}`},
	} {
		hidden.ids = c.excluded
		v, err := ServeCards(integtest.Ctx(t), d, CardsRequest{Input: CardsInput{IDs: ids}, Level: c.level, ViewerID: c.viewer})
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
}

func itoa(i int) string { return superjson.FormatNumber(float64(i)) }
