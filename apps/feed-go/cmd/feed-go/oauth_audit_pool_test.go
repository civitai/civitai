package main

import (
	"context"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/server"
)

// stallingDB accepts every connection and never answers it, so each connection a pool opens stays in its
// startup until the caller's context ends: a pool of N connections is then saturated by N writes, and
// accepted counts the connections the pools opened.
type stallingDB struct {
	ln       net.Listener
	accepted atomic.Int32
	mu       sync.Mutex
	conns    []net.Conn
}

func newStallingDB(t *testing.T) *stallingDB {
	t.Helper()
	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	db := &stallingDB{ln: ln}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			db.mu.Lock()
			db.conns = append(db.conns, c)
			db.mu.Unlock()
			db.accepted.Add(1)
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		db.mu.Lock()
		defer db.mu.Unlock()
		for _, c := range db.conns {
			_ = c.Close()
		}
	})
	return db
}

func (db *stallingDB) url() string {
	return "postgres://feedgo@" + db.ln.Addr().String() + "/db?sslmode=disable"
}

// waitAccepted waits up to d for at least n accepted connections and reports the count reached.
func (db *stallingDB) waitAccepted(n int32, d time.Duration) int32 {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if got := db.accepted.Load(); got >= n {
			return got
		}
		time.Sleep(5 * time.Millisecond)
	}
	return db.accepted.Load()
}

// The external-OAuth audit rows (FEED_GO_INFINITE_OAUTH_AUDIT_WRITE) go through a pool of their own,
// never the lastUsedAt write's: with the audit path saturated (server.MaxOAuthAuditInFlight inserts
// stalled on a database that never answers), a lastUsedAt write still gets a connection of its own.
// Sharing the pool, the audit inserts hold both of its connections, the lastUsedAt write waits behind
// them, and past auth.MaxLastUsedInFlight every API-key request due a write on every route falls back
// (`bearer-last-used-busy`). Red when wireOAuthAudit hands srv the lastUsed pool: no third connection.
// Also: no audit pool without the switch, or without the lastUsedAt write.
func TestWireOAuthAuditOwnPool(t *testing.T) {
	db := newStallingDB(t)
	ctx := context.Background()
	lastUsed, err := openWritePool(ctx, db.url(), lastUsedMaxConns, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer lastUsed.Close()

	for _, c := range []struct {
		name     string
		on       bool
		lastUsed auth.Execer
	}{
		{"switch off", false, lastUsed},
		{"no lastUsedAt write", true, nil},
	} {
		srv := &server.Server{}
		p, err := wireOAuthAudit(ctx, &config.Config{InfiniteOAuthAuditWrite: c.on, APIKeyWriteDatabaseURL: db.url()}, srv, c.lastUsed, nil)
		if err != nil || p != nil || srv.OAuthAudit != nil {
			t.Fatalf("%s: pool %v writer %v err %v, want none", c.name, p, srv.OAuthAudit, err)
		}
	}

	srv := &server.Server{}
	cfg := &config.Config{InfiniteOAuthAuditWrite: true, APIKeyWriteDatabaseURL: db.url()}
	audit, err := wireOAuthAudit(ctx, cfg, srv, lastUsed, nil)
	if err != nil || audit == nil || srv.OAuthAudit == nil {
		t.Fatalf("on: pool %v writer %v err %v, want a pool", audit, srv.OAuthAudit, err)
	}
	defer audit.Close()
	if got := audit.Config().MaxConns; got != oauthAuditMaxConns {
		t.Fatalf("audit pool MaxConns %d, want %d", got, oauthAuditMaxConns)
	}
	if db.accepted.Load() != 0 {
		t.Fatalf("%d connections before any write, want 0 (pools open lazily)", db.accepted.Load())
	}

	// Saturate the audit path: as many inserts as it ever runs at once, each stalled.
	hold, release := context.WithCancel(ctx)
	var wg sync.WaitGroup
	for range server.MaxOAuthAuditInFlight {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = srv.OAuthAudit.Exec(hold, "SELECT 1")
		}()
	}
	defer func() { release(); wg.Wait() }()
	if got := db.waitAccepted(oauthAuditMaxConns, 5*time.Second); got != oauthAuditMaxConns {
		t.Fatalf("audit inserts opened %d connections, want %d", got, oauthAuditMaxConns)
	}
	// Settle: the saturated audit pool opens no more.
	time.Sleep(100 * time.Millisecond)
	if got := db.accepted.Load(); got != oauthAuditMaxConns {
		t.Fatalf("audit inserts opened %d connections, want at most %d", got, oauthAuditMaxConns)
	}

	// A lastUsedAt write now still opens a connection of its own.
	wctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = lastUsed.Exec(wctx, "SELECT 1")
	}()
	if got := db.waitAccepted(oauthAuditMaxConns+1, 2*time.Second); got != oauthAuditMaxConns+1 {
		t.Fatalf("lastUsedAt write with the audit path saturated: %d connections, want %d (the audit inserts hold the lastUsedAt pool)",
			got, oauthAuditMaxConns+1)
	}
	cancel()
}
