package hydrate

import (
	"strings"
	"testing"
)

// The cached version list names a linked VAE only when its version is publicly listable. What that
// SQL keeps and drops is run against Postgres by src/server/services/__tests__/linked-component-listable.pglite.test.ts.
func TestModelDataVaeIDIsListable(t *testing.T) {
	gate := LinkedTargetListable(`rr."resourceId"`)
	if !strings.Contains(sqlModelDataVersions, gate) {
		t.Fatalf("the vaeId subquery does not check the linked version is listable:\n%s", sqlModelDataVersions)
	}
	if strings.Contains(gate, "__VERSION_ID__") || !strings.Contains(gate, `WHERE lv.id = rr."resourceId"`) {
		t.Fatalf("the version id is not substituted:\n%s", gate)
	}
}
