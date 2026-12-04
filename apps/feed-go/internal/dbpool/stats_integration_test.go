//go:build integration

package dbpool

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/integtest"
	"github.com/jackc/pgx/v5/pgxpool"
)

// SnapshotOf against a real pool: each field moves with the pool state it names.
func TestIntegrationSnapshotOf(t *testing.T) {
	integtest.Postgres(t) // fails unless the database answers
	ctx := integtest.Ctx(t)
	cfg, err := Config(os.Getenv(integtest.EnvPostgresURL), Settings{MaxConns: 3})
	if err != nil {
		t.Fatal(err)
	}
	p, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	// Close waits for every acquired connection, so a failure below must not leave any held (cleanups
	// run last in, first out; a second Release does nothing).
	held := make([]*pgxpool.Conn, 0, 3)
	t.Cleanup(func() {
		for _, c := range held {
			c.Release()
		}
	})
	for range 3 {
		c, err := p.Acquire(ctx)
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, c)
	}
	s := SnapshotOf(p.Stat())
	// Each of the three built a connection: a build is an empty acquire too.
	if s.AcquiredConns != 3 || s.IdleConns != 0 || s.MaxConns != 3 || s.AcquireCount != 3 || s.CanceledAcquireCount != 0 ||
		s.NewConnsCount != 3 || s.EmptyAcquireCount != 3 {
		t.Fatalf("three held: %+v", s)
	}

	// The pool is full: a fourth acquire waits, then its context ends.
	short, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if c, err := p.Acquire(short); err == nil {
		c.Release()
		t.Fatal("a fourth acquire on a full pool of 3 succeeded")
	}
	if s := SnapshotOf(p.Stat()); s.CanceledAcquireCount != 1 || s.AcquireCount != 3 {
		t.Fatalf("after the canceled acquire: %+v", s)
	}

	// A waiter that gets a released connection is an empty acquire, and its wait is counted.
	got := make(chan error, 1)
	go func() {
		c, err := p.Acquire(ctx)
		if err == nil {
			c.Release()
		}
		got <- err
	}()
	time.Sleep(100 * time.Millisecond)
	held[0].Release()
	if err := <-got; err != nil {
		t.Fatal(err)
	}
	s = SnapshotOf(p.Stat())
	if s.EmptyAcquireCount != 4 || s.NewConnsCount != 3 || s.EmptyAcquireWaitTime < 50*time.Millisecond || s.AcquireCount != 4 {
		t.Fatalf("after the waited acquire: %+v", s)
	}
	if s.AcquiredConns != 2 || s.IdleConns != 1 || s.AcquireDuration < s.EmptyAcquireWaitTime {
		t.Fatalf("two still held, one returned: %+v", s)
	}
}
