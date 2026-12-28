package v1models

import (
	"context"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The linked VAE's files (list and single version) are read only for a publicly listable version.
// What that SQL keeps and drops is run against Postgres by src/server/services/__tests__/linked-component-listable.pglite.test.ts.
func TestVaeFilesReadOnlyListableVersions(t *testing.T) {
	var fileSQL []string
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "ModelFile" WHERE`, SQLRows: func(sql string, _ []any) (*testkit.Rows, error) {
			fileSQL = append(fileSQL, sql)
			return testkit.NewRows(vaeFileColumns), nil
		}},
	}}
	if _, err := (&Deps{DB: db}).vaeFiles(context.Background(), []int{20}); err != nil {
		t.Fatal(err)
	}
	if len(fileSQL) != 1 || !strings.Contains(fileSQL[0], hydrate.LinkedTargetListable(`"ModelFile"."modelVersionId"`)) {
		t.Fatalf("the VAE file read does not check the linked version is listable: %q", fileSQL)
	}
}

// The single version's vaeId names a linked VAE only when its file exists and its version is
// publicly listable, for a moderator too.
func TestModelVersionVaeIDIsListable(t *testing.T) {
	for name, stmt := range map[string]string{"public": sqlModelVersion, "moderator": sqlModelVersionModerator} {
		if !strings.Contains(stmt, `AND EXISTS (SELECT 1 FROM "ModelFile" mf WHERE mf.id = (rr.settings->>'fileId')::int)`) {
			t.Errorf("%s: the vaeId subquery does not check the linked file exists", name)
		}
		if !strings.Contains(stmt, hydrate.LinkedTargetListable(`rr."resourceId"`)) {
			t.Errorf("%s: the vaeId subquery does not check the linked version is listable", name)
		}
	}
}
