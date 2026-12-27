package auctions

import (
	"context"
	"errors"
	"math"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var now = time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)

// nowMS is now in epoch milliseconds, literal (1798200000000), not derived from now.
const nowMS = 1798200000000

func entry(data any, cachedAt any) []byte {
	return jspack.Pack(jspack.O("data", data, "cachedAt", cachedAt))
}

func serialize(t *testing.T, v any) string {
	t.Helper()
	b, err := superjson.Serialize(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// A fresh entry answers its data, members in their written order; fresh up to and including the ttl.
func TestEntryFresh(t *testing.T) {
	data := []any{jspack.O("id", 301.0, "auctionBase", jspack.O("id", 11.0, "type", "Model", "ecosystem", nil, "name", "n", "slug", "s", "description", nil), "lowestBidRequired", 5001.0)}
	for name, at := range map[string]float64{
		"just cached": nowMS,
		"10 s old":    nowMS - 10_000,
		"at the ttl":  nowMS - 30_000,
		"from later":  nowMS + 5_000,
		"a NaN stamp": math.NaN(), // typeof NaN is 'number', and NaN never compares stale
	} {
		got, err := Entry(entry(data, at), now)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if s, want := serialize(t, got), `{"json":[{"id":301,"auctionBase":{"id":11,"type":"Model","ecosystem":null,"name":"n","slug":"s","description":null},"lowestBidRequired":5001}]}`; s != want {
			t.Errorf("%s: %s\nwant %s", name, s, want)
		}
	}
	// An empty list and a cached null are answered as they are.
	if got, err := Entry(entry([]any{}, float64(nowMS)), now); err != nil || serialize(t, got) != `{"json":[]}` {
		t.Errorf("empty: %v, %v", got, err)
	}
	if got, err := Entry(entry(nil, float64(nowMS)), now); err != nil || serialize(t, got) != `{"json":null}` {
		t.Errorf("null: %v, %v", got, err)
	}
}

func TestEntryHandsBack(t *testing.T) {
	big := []byte{0x82, 0xa4, 'd', 'a', 't', 'a', 0x90, 0xa8, 'c', 'a', 'c', 'h', 'e', 'd', 'A', 't', 0xd3, 0, 0, 0, 0, 0, 0, 0, 1}
	for name, c := range map[string]struct {
		raw    []byte
		reason string
	}{
		"a millisecond past the ttl": {entry([]any{}, float64(nowMS-30_001)), ReasonStale},
		"an hour old":                {entry([]any{}, float64(nowMS-3_600_000)), ReasonStale},
		"undecodable":                {[]byte{0xc1}, ReasonMiss},
		"trailing bytes":             {append(entry([]any{}, float64(nowMS)), 0x01), ReasonMiss},
		"not an object":              {jspack.Pack([]any{1.0}), ReasonMiss},
		"no data":                    {jspack.Pack(jspack.O("cachedAt", float64(nowMS))), ReasonMiss},
		"undefined data":             {entry(jspack.Undefined{}, float64(nowMS)), ReasonMiss},
		"no cachedAt":                {jspack.Pack(jspack.O("data", []any{})), ReasonMiss},
		"a string cachedAt":          {entry([]any{}, "1798200000000"), ReasonMiss},
		"a BigInt cachedAt":          {big, ReasonMiss},
		"a -0 in data":               {entry([]any{math.Copysign(0, -1)}, float64(nowMS)), ReasonValue},
		"a NaN in data":              {entry([]any{math.NaN()}, float64(nowMS)), ReasonValue},
	} {
		got, err := Entry(c.raw, now)
		if fallback.Reason(err) != c.reason || got != nil {
			t.Errorf("%s: %v, %v; want %s", name, got, err, c.reason)
		}
	}
}

// Serve reads the one key, under the namespace prefix, and writes nothing.
func TestServe(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString("ns:"+Key, entry([]any{1.0}, float64(nowMS)))
	got, err := Serve(context.Background(), &Deps{Redis: rdb, Prefix: "ns:"}, now)
	if err != nil || serialize(t, got) != `{"json":[1]}` {
		t.Errorf("prefixed: %v, %v", got, err)
	}
	if len(rdb.AllKeys()) != 1 {
		t.Errorf("keys %v after a read, want the one", rdb.AllKeys())
	}
	if Key != "packed:caches:active-auctions" {
		t.Errorf("Key %q", Key)
	}
	// Without the prefix the key is not there: a miss.
	if _, err := Serve(context.Background(), &Deps{Redis: rdb}, now); fallback.Reason(err) != ReasonMiss {
		t.Errorf("unprefixed: %v, want %s", err, ReasonMiss)
	}
	failing := testkit.NewRedis()
	failing.Err = errors.New("cache down")
	if _, err := Serve(context.Background(), &Deps{Redis: failing}, now); fallback.Reason(err) != ReasonRead {
		t.Errorf("a failed read: %v, want %s", err, ReasonRead)
	}
	for name, d := range map[string]*Deps{"nil": nil, "no client": {}} {
		if _, err := Serve(context.Background(), d, now); fallback.Reason(err) != ReasonUnconfigured {
			t.Errorf("%s: %v, want %s", name, err, ReasonUnconfigured)
		}
	}
	if now.UnixMilli() != nowMS {
		t.Fatalf("now is %d, the literal %d", now.UnixMilli(), int64(nowMS))
	}
}
