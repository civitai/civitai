//go:build integration

package checknotifications

// Every statement Serve sends (BlockedRegionsSQL, HeldCountsSQL, DefinitionsSQL, PrizesSQL,
// PlacementsSQL, ReviewsSQL) against a real Postgres, through Serve with a fake notification service:
// each predicate the counts depend on, that the driver binds the ids, the viewer, the int array and
// the enum values (bound as text), and scans what the statements return (count(*)::int, a bigint
// count, the jsonb params and value). Ids live in 4_140_000..4_140_999.

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// The fixture, for viewer 4140901:
//
//	boxes: 2 held of published box 4140011, 1 of archived box 4140012 -> 3; one of draft box 4140013
//	  and one of cosmetic 4140014 left out; another user's box left out. Blocked list ["DE"].
//	prizes: one unclaimed -> 1; one claimed, one voided, another user's left out.
//	placements: pending sticker x2, pending remixGallery x1 -> 2 and 1; an approved sticker and another
//	  owner's pending one left out.
//	reviews: collection 4140401 (the viewer's) and 4140402 (MANAGE) count; 4140403 (VIEW only) does not.
//	  REVIEW items: a PG model, a PG post, a PG image, a PG article -> 4; an R model -> counted only at
//	  every level; an image of a POI -> left out (disablePoi at every level); an ACCEPTED item and a
//	  VIEW-only collection's item left out.
func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "KeyValue" WHERE key = 'mysteryBox:blockedRegions';
		DELETE FROM "Item" WHERE id BETWEEN 4140000 AND 4140999;
		DELETE FROM "ItemDefinition" WHERE id BETWEEN 4140000 AND 4140999;
		DELETE FROM "Prize" WHERE id BETWEEN 4140000 AND 4140999;
		DELETE FROM "Placement" WHERE id BETWEEN 4140000 AND 4140999;
		DELETE FROM "CollectionItem" WHERE id BETWEEN 4140000 AND 4140999;
		DELETE FROM "CollectionContributor" WHERE "collectionId" BETWEEN 4140000 AND 4140999;
		DELETE FROM "Collection" WHERE id BETWEEN 4140000 AND 4140999;
		DELETE FROM "ModelMetric" WHERE "modelId" BETWEEN 4140000 AND 4140999;
		DELETE FROM "Image" WHERE id BETWEEN 4140000 AND 4140999;
		DELETE FROM "Post" WHERE id BETWEEN 4140000 AND 4140999;
		DELETE FROM "Article" WHERE id BETWEEN 4140000 AND 4140999;
		INSERT INTO "KeyValue" (key, value) VALUES ('mysteryBox:blockedRegions', '["DE"]');
		INSERT INTO "ItemDefinition" (id, type, status, params) VALUES
		  (4140011, 'box', 'published', '{}'), (4140012, 'box', 'archived', '{"emptyRule": "keep"}'),
		  (4140013, 'box', 'draft', '{}'), (4140014, 'cosmetic', 'published', '{}');
		INSERT INTO "Item" (id, "itemDefinitionId", "holderType", "holderId") VALUES
		  (4140101, 4140011, 'user', 4140901), (4140102, 4140011, 'user', 4140901),
		  (4140103, 4140012, 'user', 4140901), (4140104, 4140013, 'user', 4140901),
		  (4140105, 4140014, 'user', 4140901), (4140106, 4140011, 'user', 4140801);
		INSERT INTO "Prize" (id, "userId", "claimedAt", "voidedAt") VALUES
		  (4140201, 4140901, NULL, NULL), (4140202, 4140901, '2026-12-01', NULL),
		  (4140203, 4140901, NULL, '2026-12-01'), (4140204, 4140801, NULL, NULL);
		INSERT INTO "Placement" (id, surface, "targetType", "targetId", status, "ownerId") VALUES
		  (4140301, 'sticker', 'image', 1, 'pending', 4140901), (4140302, 'sticker', 'image', 2, 'pending', 4140901),
		  (4140303, 'remixGallery', 'image', 3, 'pending', 4140901), (4140304, 'sticker', 'image', 4, 'approved', 4140901),
		  (4140305, 'sticker', 'image', 5, 'pending', 4140801);
		INSERT INTO "Collection" (id, "userId") VALUES (4140401, 4140901), (4140402, 4140801), (4140403, 4140801);
		INSERT INTO "CollectionContributor" ("userId", "collectionId", permissions) VALUES
		  (4140901, 4140402, ARRAY['ADD', 'MANAGE']::"CollectionContributorPermission"[]),
		  (4140901, 4140403, ARRAY['VIEW']::"CollectionContributorPermission"[]);
		INSERT INTO "ModelMetric" ("modelId", status, "nsfwLevel") VALUES
		  (4140601, 'Published', 1), (4140602, 'Published', 4);
		INSERT INTO "Post" (id, "userId", "publishedAt", "nsfwLevel") VALUES (4140711, 4140801, '2026-01-01', 1);
		INSERT INTO "Image" (id, url, "userId", "postId", "nsfwLevel", ingestion, poi) VALUES
		  (4140701, 'u1', 4140801, 4140711, 1, 'Scanned', false),
		  (4140702, 'u2', 4140801, 4140711, 1, 'Scanned', true);
		INSERT INTO "Article" (id, "userId", "publishedAt", ingestion, status, "nsfwLevel") VALUES
		  (4140721, 4140801, '2026-01-01', 'Scanned', 'Published', 1);
		INSERT INTO "CollectionItem" (id, "collectionId", "modelId", "postId", "imageId", "articleId", "addedById", status) VALUES
		  (4140501, 4140401, 4140601, NULL, NULL, NULL, 4140801, 'REVIEW'),
		  (4140502, 4140401, NULL, 4140711, NULL, NULL, 4140801, 'REVIEW'),
		  (4140503, 4140402, NULL, NULL, 4140701, NULL, 4140801, 'REVIEW'),
		  (4140504, 4140402, NULL, NULL, NULL, 4140721, 4140801, 'REVIEW'),
		  (4140505, 4140403, 4140601, NULL, NULL, NULL, 4140801, 'REVIEW'),
		  (4140506, 4140401, 4140601, NULL, NULL, NULL, 4140801, 'ACCEPTED'),
		  (4140507, 4140401, NULL, NULL, 4140702, NULL, 4140801, 'REVIEW'),
		  (4140508, 4140401, 4140602, NULL, NULL, NULL, 4140801, 'REVIEW');
	`)
	ctx := integtest.Ctx(t)
	svc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`[{"category":"Comment","count":"3"}]`))
	}))
	defer svc.Close()
	client, err := NewCountClient(svc.URL, "tok", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []struct {
		levels  int
		reviews string
	}{
		{browsing.AllLevels, "5"},
		{browsing.SFWLevels, "4"},
	} {
		var degraded []string
		d := &Deps{Notifications: client, Replica: pool, Observe: func(p string) { degraded = append(degraded, p) }}
		got, err := Serve(ctx, d, Request{ViewerID: 4140901, MysteryBox: true, UserMenuV2: true, Country: "US", Levels: k.levels})
		if err != nil {
			t.Fatal(err)
		}
		b, err := superjson.Serialize(got)
		if err != nil {
			t.Fatal(err)
		}
		want := `{"json":{"all":3,"comment":3,"unreadCountsAreFloors":0,"pendingPlacements":3,"pendingStickerPlacements":2,"pendingRemixSubmissions":1,"pendingCollectionReviews":` +
			k.reviews + `,"unopenedBoxes":3,"unclaimedPrizes":1}}`
		if string(b) != want || len(degraded) != 0 {
			t.Errorf("levels %d: answer\n got %s\nwant %s\ndegraded %v", k.levels, b, want, degraded)
		}
	}

	// The blocked country: no boxes read.
	d := &Deps{Notifications: client, Replica: pool}
	got, err := Serve(ctx, d, Request{ViewerID: 4140901, MysteryBox: true, Country: "DE", Levels: browsing.AllLevels})
	if err != nil {
		t.Fatal(err)
	}
	if v, _ := got.Get("unopenedBoxes"); v != float64(0) {
		t.Errorf("blocked country: unopenedBoxes %v, want 0", v)
	}
}
