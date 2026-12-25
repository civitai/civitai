//go:build integration

package entitycollaborators

// entityCollaborator.get's statement (Serve) against a real Postgres: that pgx binds the join's 'Post'
// literal against the EntityType enum and the id as an int4, and that the left join answers a post with
// no collaborator (one row, nulls), a missing post (no row) and a post with collaborators (handed back).
// Ids live in 4_143_000..4_143_999.

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

func TestIntegrationServe(t *testing.T) {
	pool := integtest.Postgres(t)
	integtest.Exec(t, pool, `
		DELETE FROM "EntityCollaborator" WHERE "entityId" BETWEEN 4143000 AND 4143999;
		DELETE FROM "Post" WHERE id BETWEEN 4143000 AND 4143999;
		INSERT INTO "Post" (id, "userId") VALUES (4143001, 4143101), (4143002, 4143101), (4143003, 4143101);
		INSERT INTO "EntityCollaborator" ("entityType", "entityId", "userId", status) VALUES
		  ('Post',  4143002, 4143102, 'Approved'),
		  -- another type's row on post 4143003's id: the join's entityType keeps it out
		  ('Image', 4143003, 4143103, 'Approved');
	`)
	for _, c := range []struct {
		name   string
		id     int
		reason string // "" = answered []
	}{
		{"a post with no collaborator", 4143001, ""},
		{"a missing post", 4143999, ""},
		{"another type's row on the id", 4143003, ""},
		{"a post with a collaborator", 4143002, ReasonPresent},
	} {
		got, err := Serve(integtest.Ctx(t), pool, Input{EntityID: c.id, EntityType: "Post"})
		if c.reason == "" {
			if err != nil || got == nil || len(got) != 0 {
				t.Errorf("%s: %v, %v; want []", c.name, got, err)
			}
			continue
		}
		if fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v, %v; want %s", c.name, got, err, c.reason)
		}
	}
}
