package main

import (
	"context"
	"io"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
)

// stalledCache is a TCP server that accepts every connection and reads whatever is sent, but never
// answers: a cache stalled mid-command (as DEBUG SLEEP stalls one), for every command including the
// connection handshake.
func stalledCache(t *testing.T) string {
	t.Helper()
	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var conns []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
			go func() { _, _ = io.Copy(io.Discard, c) }()
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range conns {
			_ = c.Close()
		}
	})
	return ln.Addr().String()
}

// evalTook runs one write-back round trip (an EVAL in a pipeline, as hiddenprefs does) under a
// context bounded at the write-back's bound, and returns how long it took.
func evalTook(t *testing.T, w hiddenprefs.Writer) time.Duration {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), hiddenprefs.DefaultWriteTimeout)
	defer cancel()
	start := time.Now()
	_, err := w.Pipelined(ctx, func(p redis.Pipeliner) error {
		p.Eval(ctx, hiddenprefs.ReleaseScript, []string{"packed:user:1:hidden-prefs"}, "s", "f")
		return nil
	})
	took := time.Since(start)
	if err == nil {
		t.Fatal("a stalled cache answered")
	}
	return took
}

// The write-back's client returns within its bound against a cache that never answers, as a single
// node and as a cluster; the shared cache client, built the same way from the same URL, does not (it
// waits for its read timeout): the positive control that the stall is observable at all.
func TestWriteBackClientHonoursItsBound(t *testing.T) {
	addr := stalledCache(t)
	// The bound plus scheduling slack, well under the shared client's 1s read timeout below.
	limit := hiddenprefs.DefaultWriteTimeout + 150*time.Millisecond
	for _, tc := range []struct {
		name    string
		url     string
		cluster bool
	}{
		{name: "single node", url: "redis://" + addr + "?read_timeout=1s&write_timeout=1s&dial_timeout=1s"},
		{name: "cluster", url: "redis://" + addr + "?read_timeout=1s&write_timeout=1s&dial_timeout=1s", cluster: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wb, err := writeBackClient(tc.url, tc.cluster)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = wb.Close() }()
			for i := range 3 { // a fresh connection, then the pool's (a timed-out one is dropped)
				took := evalTook(t, wb)
				t.Logf("write-back client, round %d: %v", i, took)
				if took > limit {
					t.Errorf("round %d: the write-back client took %v against a stalled cache, want <= %v", i, took, limit)
				}
			}
			shared, err := redisClient(tc.url, tc.cluster)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = shared.Close() }()
			took := evalTook(t, shared)
			t.Logf("shared client: %v", took)
			if took < 900*time.Millisecond {
				t.Errorf("control: the shared client took %v, want its 1s read timeout (the stall is not observed)", took)
			}
		})
	}
}

// The write-back client's options: the context deadline reaches the socket, no retries (a retried
// EVAL could outrun the bound; go-redis stores "none" as -1 or 0 by client kind), every timeout capped at
// the bound.
func TestWriteBackClientOptions(t *testing.T) {
	const bound = 250 * time.Millisecond // hiddenprefs.DefaultWriteTimeout, pinned
	c, err := writeBackClient("redis://127.0.0.1:6379?read_timeout=3s", false)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	o := c.(*redis.Client).Options()
	if !o.ContextTimeoutEnabled || o.MaxRetries > 0 || o.ReadTimeout != bound || o.WriteTimeout != bound ||
		o.DialTimeout != bound || o.PoolTimeout != bound {
		t.Errorf("single-node options: ctx %v retries %d read %v write %v dial %v pool %v",
			o.ContextTimeoutEnabled, o.MaxRetries, o.ReadTimeout, o.WriteTimeout, o.DialTimeout, o.PoolTimeout)
	}
	cc, err := writeBackClient("redis://127.0.0.1:7000?read_timeout=3s", true)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cc.Close() }()
	co := cc.(*redis.ClusterClient).Options()
	if !co.ContextTimeoutEnabled || co.MaxRetries > 0 || co.ReadTimeout != bound || co.WriteTimeout != bound ||
		co.DialTimeout != bound || co.PoolTimeout != bound {
		t.Errorf("cluster options: ctx %v retries %d read %v write %v dial %v pool %v",
			co.ContextTimeoutEnabled, co.MaxRetries, co.ReadTimeout, co.WriteTimeout, co.DialTimeout, co.PoolTimeout)
	}
	// The shared client is untouched.
	s, err := redisClient("redis://127.0.0.1:6379", false)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	if s.(*redis.Client).Options().ContextTimeoutEnabled {
		t.Error("the shared cache client applies context deadlines: only the write-back's should")
	}
}
