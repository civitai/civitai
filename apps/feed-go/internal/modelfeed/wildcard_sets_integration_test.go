//go:build integration

package modelfeed

// ReplicaWildcardSets (getVisibleSystemWildcardSetIdsByVersionId's filter) against a real Postgres.
// Ids live in 3_112_000..3_112_999 (this package's range, integration_test.go).

import (
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The fixture, one set per version (the column is unique):
//
//	3112001  System, usable, not nsfw       visible on every domain
//	3112002  System, usable, nsfw           visible off the green domain only
//	3112003  System, not usable             never
//	3112004  System, usable, invalidated    never
//	3112005  User-kind                      never
//	3112006  no set                         never
func TestIntegrationVisibleSystemWildcardVersions(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "WildcardSet" WHERE id BETWEEN 3112000 AND 3112999;
		INSERT INTO "WildcardSet" (id, kind, "modelVersionId", "ownerUserId", nsfw, usable, "isInvalidated") VALUES
		  (3112101, 'System', 3112001, NULL, false, true, false),
		  (3112102, 'System', 3112002, NULL, true, true, false),
		  (3112103, 'System', 3112003, NULL, false, false, false),
		  (3112104, 'System', 3112004, NULL, false, true, true),
		  (3112105, 'User', 3112005, 3112901, false, true, false);`)
	src := &ReplicaWildcardSets{DB: pool}
	ids := []int{3112001, 3112002, 3112003, 3112004, 3112005, 3112006}
	for _, c := range []struct {
		name    string
		sfwOnly bool
		want    map[int]bool
	}{
		{"every domain but green", false, map[int]bool{3112001: true, 3112002: true}},
		{"green (sfwOnly)", true, map[int]bool{3112001: true}},
	} {
		got, err := src.VisibleSystemWildcardVersions(integtest.Ctx(t), ids, c.sfwOnly)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	// Only the ids asked about.
	got, err := src.VisibleSystemWildcardVersions(integtest.Ctx(t), []int{3112002, 3112006}, false)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, map[int]bool{3112002: true}) {
		t.Errorf("two ids: %v, want only 3112002", got)
	}
}
