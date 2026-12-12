//go:build integration

package commentv3

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The seam between Node's post rule and this port's statement. The route golden's post cases were
// answered by Node's REAL Prisma findFirst (getPostCommentsVisibility) over PGlite holding `postSeed`;
// here PostVisibleSQL runs on real Postgres over the same `postSeed` (its own schema, first on the
// search_path, so the integration schema's tables are not read), and every case's verdict and owner
// must be Node's: a post Node found is visible here with the seed's owner, a post Node did not find is
// the ReasonPostNotVisible hand-back.
func TestIntegrationPostVisibleIsNodes(t *testing.T) {
	admin := integtest.Postgres(t)
	ctx := integtest.Ctx(t)
	const schema = "feedgo_post_golden"
	integtest.Exec(t, admin, "DROP SCHEMA IF EXISTS "+schema+" CASCADE")
	integtest.Exec(t, admin, "CREATE SCHEMA "+schema)
	t.Cleanup(func() { _, _ = admin.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+schema+" CASCADE") })

	cfg, err := pgxpool.ParseConfig(os.Getenv(integtest.EnvPostgresURL))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	raw, err := os.ReadFile("../../testdata/golden/comment-section-route/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var g struct {
		PostSeed string      `json:"postSeed"`
		Cases    []routeCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	if g.PostSeed == "" {
		t.Fatal("the golden holds no postSeed")
	}
	// No arguments: pgx sends it as one simple query, every statement in turn.
	if _, err := pool.Exec(ctx, g.PostSeed); err != nil {
		t.Fatalf("postSeed: %v", err)
	}

	visible, refused := 0, 0
	for _, c := range g.Cases {
		if entityTypeOf(t, c) != "post" {
			continue
		}
		t.Run(c.Name, func(t *testing.T) {
			var found *bool
			for _, p := range c.Prisma {
				if p.Call == "post.findFirst" {
					f := p.Result != nil
					found = &f
				}
			}
			if found == nil {
				t.Fatal("no post.findFirst recorded")
			}
			req := goldenRequest(t, c)
			req.Now = time.Now()
			owner, err := assertReadable(ctx, pool, req)
			if !*found {
				if fallback.Reason(err) != ReasonPostNotVisible {
					t.Fatalf("Node found no post; Go: owner %d, %v", owner, err)
				}
				refused++
				return
			}
			if err != nil {
				t.Fatalf("Node found the post; Go: %v", err)
			}
			if c.EntityOwner == nil || owner != *c.EntityOwner {
				t.Fatalf("owner %d, want the seed's %v", owner, c.EntityOwner)
			}
			visible++
		})
	}
	// Positive control: both verdicts were compared, across the rule's branches.
	if visible < 24 || refused < 12 {
		t.Fatalf("%d visible and %d refused post cases compared, want at least 24 and 12", visible, refused)
	}
}
