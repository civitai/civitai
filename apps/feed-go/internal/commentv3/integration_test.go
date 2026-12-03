//go:build integration

package commentv3

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
)

// The golden cases on real Postgres: the seed Node's cases ran over (seed.sql), loaded into a
// database of its own, and every case's answer from Go's statements compared with Node's. What the
// unit test cannot see: the statements run (types, casts, the ltree operators), and pgx's values
// convert as the fixture's JSON does.
func TestIntegrationCommentSectionGolden(t *testing.T) {
	admin := integtest.Postgres(t)
	ctx := integtest.Ctx(t)
	const dbName = "feedgo_commentv3_golden"
	integtest.Exec(t, admin, "DROP DATABASE IF EXISTS "+dbName+" WITH (FORCE)")
	integtest.Exec(t, admin, "CREATE DATABASE "+dbName)
	t.Cleanup(func() { _, _ = admin.Exec(ctx, "DROP DATABASE IF EXISTS "+dbName+" WITH (FORCE)") })

	cfg, err := pgxpool.ParseConfig(os.Getenv(integtest.EnvPostgresURL))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.Database = dbName
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	seed, err := os.ReadFile(filepath.Join(goldenDir, "seed.sql"))
	if err != nil {
		t.Fatal(err)
	}
	// No arguments: pgx sends it as one simple query, every statement of the file in turn.
	if _, err := pool.Exec(ctx, string(seed)); err != nil {
		t.Fatalf("seed: %v", err)
	}

	f := loadGolden(t)
	ran := 0
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			got, err := c.run(ctx, pool)
			checkAnswer(t, c, got, err)
		})
		ran++
	}
	if ran != len(f.Cases) {
		t.Fatalf("ran %d of %d cases", ran, len(f.Cases))
	}
}
