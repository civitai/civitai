package main

import (
	"reflect"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/server"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// What run() hands the resolver for API keys: none with FEED_GO_BEARER_AUTH off; the principal cache
// alone with it on; the primary and the counters (their api-key-principal series seeded at 0) only
// with FEED_GO_BEARER_KEY_MISS_FILL on too, outside eval mode and with the wall clock, with the fill
// cap. Fails if the switch, eval mode or a frozen clock is ignored, if the primary is handed over with
// the switch off, or if the cap or the counters are not wired.
func TestAPIKeys(t *testing.T) {
	packed := &hydrate.PackedReader{Redis: testkit.NewRedis(), Prefix: "ns:"}
	primary := &testkit.DB{}
	reg := prometheus.NewRegistry()
	m := server.NewMetrics(reg)
	if k := apiKeys(&config.Config{BearerKeyMissFill: true}, packed, primary, m); k != nil {
		t.Fatalf("FEED_GO_BEARER_AUTH off: %+v, want nil", k)
	}
	k := apiKeys(&config.Config{BearerAuth: true, APIKeySecret: "s"}, packed, primary, m)
	if k == nil || k.Cache != packed || k.Secret != "s" || k.Primary != nil || k.Observe != nil || k.ObserveWrite != nil {
		t.Fatalf("switch off: %+v, want the cache alone", k)
	}
	if got := cacheWrites(t, reg); len(got) != 0 {
		t.Fatalf("switch off seeded %v, want nothing", got)
	}
	evalOn := &config.Config{BearerAuth: true, BearerKeyMissFill: true}
	evalOn.Eval.Mode = true
	frozen := &config.Config{BearerAuth: true, BearerKeyMissFill: true}
	frozen.Eval.Now = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for name, cfg := range map[string]*config.Config{"eval mode": evalOn, "a frozen clock": frozen} {
		if k := apiKeys(cfg, packed, primary, m); k == nil || k.Primary != nil || k.Observe != nil || k.ObserveWrite != nil {
			t.Fatalf("%s: %+v, want the cache alone", name, k)
		}
		if got := cacheWrites(t, reg); len(got) != 0 {
			t.Fatalf("%s seeded %v, want nothing", name, got)
		}
	}
	if keyMissFillOn(evalOn) || keyMissFillOn(frozen) || !keyMissFillOn(&config.Config{BearerKeyMissFill: true}) {
		t.Fatal("keyMissFillOn must hold exactly with the switch on, outside eval mode and with the wall clock")
	}
	k = apiKeys(&config.Config{BearerAuth: true, BearerKeyMissFill: true, BearerKeyMissFillConcurrency: 5}, packed, primary, m)
	if k == nil || k.Primary != primary || k.Observe == nil || k.ObserveWrite == nil || k.MaxFills != 5 {
		t.Fatalf("switch on: %+v, want the primary, both counters and the cap 5", k)
	}
	want := map[string]float64{"api-key-principal/written": 0, "api-key-principal/nx_lost": 0, "api-key-principal/error": 0}
	if got := cacheWrites(t, reg); !reflect.DeepEqual(got, want) {
		t.Fatalf("seeded %v, want %v", got, want)
	}
	k.ObserveWrite("api-key-principal", "written", 1)
	k.Observe("api-key-principal", "computed", 1)
	want["api-key-principal/written"] = 1
	if got := cacheWrites(t, reg); !reflect.DeepEqual(got, want) {
		t.Fatalf("after a write %v, want %v", got, want)
	}
	if got := testCounter(t, reg, "feed_go_cache_miss_total", map[string]string{"cache": "api-key-principal", "result": "computed"}); got != 1 {
		t.Fatalf("computed misses %v, want 1", got)
	}
}

// testCounter is the value of the counter series of family name whose labels include want (-1: none).
func testCounter(t *testing.T, reg *prometheus.Registry, name string, want map[string]string) float64 {
	t.Helper()
	families, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range families {
		if mf.GetName() != name {
			continue
		}
	series:
		for _, s := range mf.GetMetric() {
			l := map[string]string{}
			for _, p := range s.GetLabel() {
				l[p.GetName()] = p.GetValue()
			}
			for k, v := range want {
				if l[k] != v {
					continue series
				}
			}
			return s.GetCounter().GetValue()
		}
	}
	return -1
}

// The key-hash check's counter is seeded at 0 for every result whatever the switches (its presence
// shows the build), rises through the APIKeys run() builds, and FEED_GO_BEARER_KEY_HASH_REQUIRED is
// handed over. Fails if the series are not seeded, the counter is not wired, or the switch is dropped.
func TestAPIKeysKeyHashCounter(t *testing.T) {
	packed := &hydrate.PackedReader{Redis: testkit.NewRedis(), Prefix: "ns:"}
	reg := prometheus.NewRegistry()
	m := server.NewMetrics(reg)
	if k := apiKeys(&config.Config{}, packed, nil, m); k != nil {
		t.Fatalf("FEED_GO_BEARER_AUTH off: %+v, want nil", k)
	}
	for _, r := range auth.KeyHashResults {
		if got := testCounter(t, reg, "feed_go_bearer_key_hash_total", map[string]string{"result": r}); got != 0 {
			t.Fatalf("%s seeded %v, want 0", r, got)
		}
	}
	k := apiKeys(&config.Config{BearerAuth: true}, packed, nil, m)
	if k == nil || k.RequireKeyHash || k.OnKeyHash == nil {
		t.Fatalf("switch off: %+v, want the counter wired and the hash not required", k)
	}
	k.OnKeyHash(auth.KeyHashMismatch)
	if got := testCounter(t, reg, "feed_go_bearer_key_hash_total", map[string]string{"result": auth.KeyHashMismatch}); got != 1 {
		t.Fatalf("mismatch %v, want 1", got)
	}
	if k := apiKeys(&config.Config{BearerAuth: true, BearerKeyHashRequired: true}, packed, nil, m); k == nil || !k.RequireKeyHash {
		t.Fatalf("switch on: %+v, want the hash required", k)
	}
}
