//go:build integration

package modelfeed

import (
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The collection name-query models live in 3_110_000..3_110_999: collection 3110501 (Public, owner
// 3110901) holds
//
//	3110001 "Cat Girl"     ACCEPTED
//	3110002 "CATS"         REVIEW, added by 3110903
//	3110003 "Dog"          ACCEPTED
//	3110004 "Cat rejected" REJECTED
//
// and 3110005 "Cat outside" is in no collection. Every page is held to them (OnlyModelIDs), and they
// are removed afterwards.
const (
	cqCatGirl     = 3110001
	cqCATS        = 3110002
	cqDog         = 3110003
	cqCatRejected = 3110004
	cqCatOutside  = 3110005
	cqCollection  = 3110501
	cqAdder       = 3110903
)

var collectionQueryModels = []int{cqCatGirl, cqCATS, cqDog, cqCatRejected, cqCatOutside}

func integSeedCollectionQuery(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	const clear = `
		DELETE FROM "Model" WHERE id BETWEEN 3110000 AND 3110999;
		DELETE FROM "ModelMetric" WHERE "modelId" BETWEEN 3110000 AND 3110999;
		DELETE FROM "ModelVersion" WHERE id BETWEEN 3110000 AND 3110999;
		DELETE FROM "Collection" WHERE id BETWEEN 3110000 AND 3110999;
		DELETE FROM "CollectionItem" WHERE id BETWEEN 3110000 AND 3110999;`
	integtest.Exec(t, pool, clear)
	t.Cleanup(func() { integtest.Exec(t, pool, clear) })
	integtest.Exec(t, pool, `
		INSERT INTO "Model" (id, "userId", name, type, "nsfwLevel", status, availability) VALUES
		  (3110001, 3110901, 'Cat Girl', 'Checkpoint', 1, 'Published', 'Public'),
		  (3110002, 3110901, 'CATS', 'Checkpoint', 1, 'Published', 'Public'),
		  (3110003, 3110901, 'Dog', 'Checkpoint', 1, 'Published', 'Public'),
		  (3110004, 3110901, 'Cat rejected', 'Checkpoint', 1, 'Published', 'Public'),
		  (3110005, 3110902, 'Cat outside', 'Checkpoint', 1, 'Published', 'Public');
		INSERT INTO "ModelMetric" ("modelId", "userId", "thumbsUpCount", "nsfwLevel", status, availability, "lastVersionAt")
		  SELECT m.id, m."userId", 3111000 - m.id, 1, 'Published', 'Public', '2026-06-01 00:00:00'
		  FROM "Model" m WHERE m.id BETWEEN 3110001 AND 3110005;
		INSERT INTO "ModelVersion" (id, "modelId", status, availability)
		  SELECT i + 100, i, 'Published', 'Public' FROM generate_series(3110001, 3110005) i;
		INSERT INTO "Collection" (id, "userId", read) VALUES (3110501, 3110901, 'Public');
		INSERT INTO "CollectionItem" (id, "collectionId", "modelId", "addedById", status) VALUES
		  (3110601, 3110501, 3110001, 3110901, 'ACCEPTED'),
		  (3110602, 3110501, 3110002, 3110903, 'REVIEW'),
		  (3110603, 3110501, 3110003, 3110901, 'ACCEPTED'),
		  (3110604, 3110501, 3110004, 3110901, 'REJECTED');
	`)
}

// getModelsRaw's nameQuery beside a collection against Postgres: the collection's items the semi-join
// keeps (accepted ones, and the viewer's own in-review ones), narrowed to names containing the text
// case-insensitively; never a model outside the collection or a rejected item, whatever its name.
func TestIntegrationModelCollectionNameQuery(t *testing.T) {
	pool := integtest.Postgres(t)
	integSeedCollectionQuery(t, pool)
	page := func(viewer int, nameQuery string, sort string) []int {
		ids := integIDs(integPage(t, pool, PageQuery{Take: 50, Sort: sort, BrowsingLevel: 1, ViewerID: viewer,
			OnlyModelIDs: collectionQueryModels, CollectionID: cqCollection, NameQuery: nameQuery}))
		slices.Sort(ids)
		return ids
	}
	integWant(t, "no name query, signed out", page(0, "", SortNewest), []int{cqCatGirl, cqDog})
	integWant(t, "cat, signed out", page(0, "cat", SortNewest), []int{cqCatGirl})
	integWant(t, "cat, the in-review item's adder", page(cqAdder, "cat", SortNewest), []int{cqCatGirl, cqCATS})
	integWant(t, "CAT, Recently Added", page(cqAdder, "CAT", SortRecentlyAdded), []int{cqCatGirl, cqCATS})
	integWant(t, "no match", page(0, "zebra", SortNewest), []int{})
}
