package dbpool

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

// The replica's fields are pairwise distinct (so a field read into the wrong series changes the
// exposition), and every primary field that is nonzero differs from the replica's (so one pool's
// snapshot labelled as the other's does too). The primary is a saturated pool: all 4 acquired.
var (
	replicaSnap = Snapshot{
		AcquireCount: 1001, AcquireDuration: 2500 * time.Millisecond,
		EmptyAcquireCount: 37, EmptyAcquireWaitTime: 1250 * time.Millisecond, CanceledAcquireCount: 5,
		AcquiredConns: 6, IdleConns: 2, ConstructingConns: 1, MaxConns: 8,
	}
	primarySnap = Snapshot{
		AcquireCount: 412, AcquireDuration: 9 * time.Second,
		EmptyAcquireCount: 88, EmptyAcquireWaitTime: 7500 * time.Millisecond, CanceledAcquireCount: 3,
		AcquiredConns: 4, IdleConns: 0, ConstructingConns: 0, MaxConns: 4,
	}
)

func TestStatsCollectorExposition(t *testing.T) {
	c := NewStatsCollector()
	c.add("replica", func() Snapshot { return replicaSnap })
	c.add("primary", func() Snapshot { return primarySnap })

	const want = `
# HELP feed_go_db_pool_acquire_seconds_total Total time spent in successful connection acquires from the pool, waits included (pgxpool AcquireDuration).
# TYPE feed_go_db_pool_acquire_seconds_total counter
feed_go_db_pool_acquire_seconds_total{pool="primary"} 9
feed_go_db_pool_acquire_seconds_total{pool="replica"} 2.5
# HELP feed_go_db_pool_acquires_total Successful connection acquires from the pool (pgxpool AcquireCount).
# TYPE feed_go_db_pool_acquires_total counter
feed_go_db_pool_acquires_total{pool="primary"} 412
feed_go_db_pool_acquires_total{pool="replica"} 1001
# HELP feed_go_db_pool_canceled_acquires_total Acquires abandoned because their context ended first (pgxpool CanceledAcquireCount).
# TYPE feed_go_db_pool_canceled_acquires_total counter
feed_go_db_pool_canceled_acquires_total{pool="primary"} 3
feed_go_db_pool_canceled_acquires_total{pool="replica"} 5
# HELP feed_go_db_pool_conns Connections in the pool by state (acquired, idle, constructing); their sum is the pool's total (pgxpool TotalConns).
# TYPE feed_go_db_pool_conns gauge
feed_go_db_pool_conns{pool="primary",state="acquired"} 4
feed_go_db_pool_conns{pool="primary",state="constructing"} 0
feed_go_db_pool_conns{pool="primary",state="idle"} 0
feed_go_db_pool_conns{pool="replica",state="acquired"} 6
feed_go_db_pool_conns{pool="replica",state="constructing"} 1
feed_go_db_pool_conns{pool="replica",state="idle"} 2
# HELP feed_go_db_pool_empty_acquire_wait_seconds_total Total time successful acquires spent waiting because no connection was free (pgxpool EmptyAcquireWaitTime).
# TYPE feed_go_db_pool_empty_acquire_wait_seconds_total counter
feed_go_db_pool_empty_acquire_wait_seconds_total{pool="primary"} 7.5
feed_go_db_pool_empty_acquire_wait_seconds_total{pool="replica"} 1.25
# HELP feed_go_db_pool_empty_acquires_total Successful acquires that had to wait because no connection was free (pgxpool EmptyAcquireCount).
# TYPE feed_go_db_pool_empty_acquires_total counter
feed_go_db_pool_empty_acquires_total{pool="primary"} 88
feed_go_db_pool_empty_acquires_total{pool="replica"} 37
# HELP feed_go_db_pool_max_conns The pool's connection ceiling (pgxpool MaxConns).
# TYPE feed_go_db_pool_max_conns gauge
feed_go_db_pool_max_conns{pool="primary"} 4
feed_go_db_pool_max_conns{pool="replica"} 8
`
	if err := testutil.CollectAndCompare(c, strings.NewReader(want)); err != nil {
		t.Fatal(err)
	}
	// It registers (Describe and Collect agree) beside other collectors.
	if err := prometheus.NewRegistry().Register(c); err != nil {
		t.Fatal(err)
	}
}

// A collector with no pools exposes nothing; a pool's snapshot is read at scrape time, not when added.
func TestStatsCollectorReadsAtScrape(t *testing.T) {
	c := NewStatsCollector()
	if n := testutil.CollectAndCount(c); n != 0 {
		t.Fatalf("no pools: %d series, want 0", n)
	}
	acquires := int64(1)
	c.add("replica", func() Snapshot { return Snapshot{AcquireCount: acquires, MaxConns: 8} })
	acquires = 77
	const want = `
# HELP feed_go_db_pool_acquires_total Successful connection acquires from the pool (pgxpool AcquireCount).
# TYPE feed_go_db_pool_acquires_total counter
feed_go_db_pool_acquires_total{pool="replica"} 77
`
	if err := testutil.CollectAndCompare(c, strings.NewReader(want), "feed_go_db_pool_acquires_total"); err != nil {
		t.Fatal(err)
	}
	// Six single-series families plus conns' three states, for one pool.
	if n := testutil.CollectAndCount(c); n != 9 {
		t.Fatalf("one pool: %d series, want 9", n)
	}
}

// Add reads a real *pgxpool.Pool: a pool that never connected reports its ceiling and nothing else.
func TestStatsCollectorAddRealPool(t *testing.T) {
	cfg, err := Config(base, Settings{MaxConns: 13})
	if err != nil {
		t.Fatal(err)
	}
	p := newLazyPool(t, cfg)
	c := NewStatsCollector()
	c.Add("primary", p)
	const want = `
# HELP feed_go_db_pool_max_conns The pool's connection ceiling (pgxpool MaxConns).
# TYPE feed_go_db_pool_max_conns gauge
feed_go_db_pool_max_conns{pool="primary"} 13
`
	if err := testutil.CollectAndCompare(c, strings.NewReader(want), "feed_go_db_pool_max_conns"); err != nil {
		t.Fatal(err)
	}
}

// newLazyPool opens cfg's pool without connecting (MinConns 0: connections open on first acquire), so
// a unit test can read a real pool's Stat with no database.
func newLazyPool(t *testing.T, cfg *pgxpool.Config) *pgxpool.Pool {
	t.Helper()
	p, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}
