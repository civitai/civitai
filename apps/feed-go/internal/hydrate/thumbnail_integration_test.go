//go:build integration

package hydrate

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The thumbnail miss query, run on Postgres: each video's thumbnail with its block-marker and
// owner-media columns as the rows decide them (a clean thumbnail, then one per block kind).
func TestIntegrationThumbnailMissMarkers(t *testing.T) {
	e := integSetup(t, true)
	integtest.Exec(t, e.pool, `DELETE FROM "Image" WHERE id BETWEEN 1191000 AND 1191099;
		INSERT INTO "Image" (id, url, "userId", type, metadata, "nsfwLevel", ingestion, "blockedFor") VALUES
		  (1191001, 'v', 1191090, 'video', '{"thumbnailId": 1191011}', 1, 'Scanned', NULL),
		  (1191002, 'v', 1191090, 'video', '{"thumbnailId": 1191012}', 1, 'Scanned', NULL),
		  (1191003, 'v', 1191090, 'video', '{"thumbnailId": 1191013}', 1, 'Scanned', NULL),
		  (1191004, 'v', 1191090, 'video', '{"thumbnailId": 1191014}', 1, 'Scanned', NULL),
		  (1191005, 'v', 1191090, 'video', '{"thumbnailId": 1191015}', 1, 'Scanned', NULL),
		  (1191011, 't-clean', 1191090, 'image', '{"parentId": 1191001}', 1, 'Scanned', NULL),
		  (1191012, 't-ingestion', 1191090, 'image', '{"parentId": 1191002}', 1, 'Blocked', NULL),
		  (1191013, 't-ai', 1191090, 'image', '{"parentId": 1191003}', 1, 'Scanned', 'AiNotVerified'),
		  (1191014, 't-tos', 1191090, 'image', '{"parentId": 1191004}', 1, 'Scanned', 'tos'),
		  (1191015, 't-32', 1191090, 'image', '{"parentId": 1191005}', 32, 'Scanned', NULL);`)
	t.Cleanup(func() { integtest.Exec(t, e.pool, `DELETE FROM "Image" WHERE id BETWEEN 1191000 AND 1191099;`) })

	got, err := e.src.thumbnailsFrom(integtest.Ctx(t), []int{1191001, 1191002, 1191003, 1191004, 1191005}, map[int]Entry{})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		video                       int
		url                         string
		servable, ownerMediaAllowed bool
	}{
		{1191001, "t-clean", true, true},
		{1191002, "t-ingestion", false, false},
		{1191003, "t-ai", false, true},
		{1191004, "t-tos", false, false},
		{1191005, "t-32", false, true},
	} {
		th, ok := got[c.video]
		if !ok {
			t.Errorf("video %d: no thumbnail", c.video)
			continue
		}
		if th.URL != c.url || th.Servable != c.servable || th.OwnerMediaAllowed != c.ownerMediaAllowed {
			t.Errorf("video %d: %v servable %v ownerMediaAllowed %v, want %s %v %v",
				c.video, th.URL, th.Servable, th.OwnerMediaAllowed, c.url, c.servable, c.ownerMediaAllowed)
		}
	}
}
