//go:build integration

package contestdetails

// image.getContestCollectionDetails' statement (Serve) against a real Postgres: that Node's statement
// text parses and binds the id, that an image with no entry, one whose entries are in a collection of
// another mode, and a missing image are answered, and that an entry in a Contest collection (with a tag
// and a score, so the json builders run) is handed back. Ids live in 4_144_000..4_144_999.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "CollectionItemScore" WHERE "collectionItemId" BETWEEN 4144000 AND 4144999;
		DELETE FROM "CollectionItem" WHERE id BETWEEN 4144000 AND 4144999;
		DELETE FROM "Collection" WHERE id BETWEEN 4144000 AND 4144999;
		DELETE FROM "Tag" WHERE id BETWEEN 4144000 AND 4144999;
		INSERT INTO "Collection" (id, "userId", name, metadata, mode) VALUES
		  (4144001, 4144101, 'Winter Contest', '{"entryLimit":3}', 'Contest'),
		  (4144002, 4144101, 'Bookmarks', NULL, 'Bookmark'),
		  (4144003, 4144101, 'No mode', NULL, NULL);
		INSERT INTO "Tag" (id, name) VALUES (4144001, 'contest-tag-4144001');
		INSERT INTO "CollectionItem" (id, "collectionId", "imageId", "addedById", status, "tagId", "rejectionReason", "rejectionDetail") VALUES
		  (4144011, 4144001, 4144201, 4144102, 'REJECTED', 4144001, 'OffTopic', 'not winter'),
		  (4144012, 4144002, 4144202, 4144102, 'ACCEPTED', NULL, NULL, NULL),
		  (4144013, 4144003, 4144203, 4144102, 'ACCEPTED', NULL, NULL, NULL);
		INSERT INTO "CollectionItemScore" ("userId", "collectionItemId", score) VALUES (4144103, 4144011, 7);
	`)
	for _, c := range []struct {
		name   string
		id     int
		reason string // "" = answered Empty
	}{
		{"an image in no collection", 4144299, ""},
		{"an image in a Bookmark collection only", 4144202, ""},
		{"an image in a collection with no mode", 4144203, ""},
		{"an image in a Contest collection", 4144201, ReasonPresent},
	} {
		got, err := Serve(integtest.Ctx(t), pool, Input{ID: c.id})
		if c.reason == "" {
			if err != nil || len(got) != 2 {
				t.Errorf("%s: %v, %v; want the empty answer", c.name, got, err)
			}
			continue
		}
		if fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v, %v; want %s", c.name, got, err, c.reason)
		}
	}
}
