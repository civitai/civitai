package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/callerlimit"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/flipt"
	"github.com/civitai/civitai/apps/feed-go/internal/server"
)

// An enforcing count against a cache node that never answers returns within the enforce deadline on the
// caller limit's own client (and admits the call uncounted: a timeout), as a single node and as a
// cluster; the shared cache client, built from the same URL, waits for its 3 s read timeout instead:
// the control that the stall is observable. The margins are wide for a loaded CI runner: the bounded
// client must answer within 1 s of a 100 ms deadline, the shared one take at least 2.5 s.
func TestCallerLimitClientHonoursTheDeadline(t *testing.T) {
	addr := stalledCache(t)
	const deadline = 100 * time.Millisecond
	const limit = time.Second
	for _, tc := range []struct {
		name    string
		cluster bool
	}{{"single node", false}, {"cluster", true}} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := &config.Config{RedisURL: "redis://" + addr + "?read_timeout=3s&write_timeout=3s&dial_timeout=3s",
				RedisCluster: tc.cluster, TRPCCallerLimitEnforceDeadline: deadline}
			c, err := callerLimitClient(cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = c.Close() }()
			count := func(r redis.UniversalClient) (callerlimit.Verdict, time.Duration) {
				// The limiter's own deadline is out of the way (5 s): only the client can bound the call.
				l := &callerlimit.Limiter{Redis: r, EnforceDeadline: 5 * time.Second}
				start := time.Now()
				v := l.Count(context.Background(), callerlimit.SessionSubject(41), "model.getAll", callerlimit.ModeEnforce, callerlimit.DefaultLimits)
				return v, time.Since(start)
			}
			for i := range 2 {
				v, took := count(c)
				if v.Counted || v.Limited || took > limit {
					t.Fatalf("round %d: %+v after %v, want an uncounted call within %v", i, v, took, limit)
				}
			}
			shared, err := redisClient(cfg.RedisURL, cfg.RedisCluster)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = shared.Close() }()
			if _, took := count(shared); took < 2500*time.Millisecond {
				t.Errorf("control: the shared client took %v, want its 3s read timeout", took)
			}
		})
	}
}

// The caller limit's client: the context deadline reaches the socket, no retries, every timeout the
// enforce deadline.
func TestCallerLimitClientOptions(t *testing.T) {
	const bound = 500 * time.Millisecond
	c, err := callerLimitClient(&config.Config{RedisURL: "redis://127.0.0.1:6379?read_timeout=3s", TRPCCallerLimitEnforceDeadline: bound})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	o := c.(*redis.Client).Options()
	if !o.ContextTimeoutEnabled || o.MaxRetries > 0 || o.ReadTimeout != bound || o.WriteTimeout != bound ||
		o.DialTimeout != bound || o.PoolTimeout != bound {
		t.Errorf("options: ctx %v retries %d read %v write %v dial %v pool %v",
			o.ContextTimeoutEnabled, o.MaxRetries, o.ReadTimeout, o.WriteTimeout, o.DialTimeout, o.PoolTimeout)
	}
}

// Each FEED_GO_TRPC_CALLER_LIMIT value wires its mode: off nothing; log log-only with no flag read; flag
// the flag (FLIPT_URL required). Eval mode never wires it.
func TestWireCallerLimitModes(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cache := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1"})
	defer func() { _ = cache.Close() }()
	wire := func(cfg *config.Config) (*server.CallerLimit, error) {
		return wireCallerLimit(ctx, cfg, cache, "", server.NewMetrics(prometheus.NewRegistry()), log)
	}
	if cl, err := wire(&config.Config{TRPCCallerLimit: config.CallerLimitOff}); cl != nil || err != nil {
		t.Fatalf("off: %v %v", cl, err)
	}
	cl, err := wire(&config.Config{TRPCCallerLimit: config.CallerLimitLog})
	if err != nil || cl == nil || !cl.LogOnly || cl.Flag != nil {
		t.Fatalf("log: %+v %v, want log-only with no flag", cl, err)
	}
	if _, err := wire(&config.Config{TRPCCallerLimit: config.CallerLimitFlag}); err == nil {
		t.Fatal("flag without FLIPT_URL wired")
	}
	cl, err = wire(&config.Config{TRPCCallerLimit: config.CallerLimitFlag, FliptURL: "http://127.0.0.1:1"})
	if err != nil || cl == nil || cl.LogOnly || cl.Flag == nil {
		t.Fatalf("flag: %+v %v, want the flag", cl, err)
	}
	cfg := &config.Config{TRPCCallerLimit: config.CallerLimitLog}
	cfg.Eval.Mode = true
	if cl, err := wire(cfg); cl != nil || err != nil {
		t.Fatalf("eval mode: %v %v", cl, err)
	}
}

// The flag switch keeps its last good reading through failed reads however old (the app keeps its last
// snapshot): never unknown again after the first read, so a Flipt outage never changes the mode.
func TestCallerLimitFlagSwitchKeepsLastGood(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	d, err := flipt.VariantDetail{Match: true, Key: "enforce"}, error(nil)
	sw := callerLimitFlagSwitch(func(context.Context) (flipt.VariantDetail, error) { return d, err })
	sw.Now = func() time.Time { return now }
	sw.Refresh(context.Background())
	err = errors.New("down")
	now = now.Add(flipt.DefaultMaxStale + time.Hour)
	sw.Refresh(context.Background())
	if got, known := sw.Detail(); !known || got.Key != "enforce" {
		t.Fatalf("past DefaultMaxStale: %+v %v, want enforce kept", got, known)
	}
}
