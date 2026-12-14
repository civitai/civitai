package main

import (
	"context"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/dbpool"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

const fakeDSN = "postgres://u:p@db.example:5432/app" //nolint:gosec // G101: a fake DSN, never dialled

// The primary pool's ceiling is FEED_GO_PRIMARY_MAX_CONNS as config resolved it, and a pool_max_conns
// in DATABASE_URL still wins (internal/dbpool).
func TestPrimaryPoolConfig(t *testing.T) {
	cfg, err := primaryPoolConfig(&config.Config{PrimaryDatabaseURL: fakeDSN, PrimaryMaxConns: 11})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.MaxConns != 11 {
		t.Fatalf("MaxConns = %d, want 11", cfg.MaxConns)
	}
	cfg, err = primaryPoolConfig(&config.Config{PrimaryDatabaseURL: fakeDSN + "?pool_max_conns=2", PrimaryMaxConns: 11})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.MaxConns != 2 {
		t.Fatalf("with pool_max_conns=2 in the URL: MaxConns = %d, want 2", cfg.MaxConns)
	}
}

// Unset, the primary ceiling stays 4: the value it had while it was a constant.
func TestPrimaryPoolConfigDefault(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_PRIMARY_MAX_CONNS", "")
	c, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	c.PrimaryDatabaseURL = fakeDSN
	cfg, err := primaryPoolConfig(c)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.MaxConns != 4 {
		t.Fatalf("unset: MaxConns = %d, want 4", cfg.MaxConns)
	}
}

func lazyPool(t *testing.T, maxConns int) *pgxpool.Pool {
	t.Helper()
	cfg, err := dbpool.Config(fakeDSN, dbpool.Settings{MaxConns: maxConns})
	if err != nil {
		t.Fatal(err)
	}
	p, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}

// run() exports both pools under their own labels, and only the replica when no primary is open.
func TestPoolStatsCollector(t *testing.T) {
	const want = `
# HELP feed_go_db_pool_max_conns The pool's connection ceiling (pgxpool MaxConns).
# TYPE feed_go_db_pool_max_conns gauge
feed_go_db_pool_max_conns{pool="primary"} 5
feed_go_db_pool_max_conns{pool="replica"} 9
`
	c := poolStatsCollector(lazyPool(t, 9), lazyPool(t, 5))
	if err := testutil.CollectAndCompare(c, strings.NewReader(want), "feed_go_db_pool_max_conns"); err != nil {
		t.Fatal(err)
	}
	const replicaOnly = `
# HELP feed_go_db_pool_max_conns The pool's connection ceiling (pgxpool MaxConns).
# TYPE feed_go_db_pool_max_conns gauge
feed_go_db_pool_max_conns{pool="replica"} 9
`
	c = poolStatsCollector(lazyPool(t, 9), nil)
	if err := testutil.CollectAndCompare(c, strings.NewReader(replicaOnly), "feed_go_db_pool_max_conns"); err != nil {
		t.Fatal(err)
	}
}
