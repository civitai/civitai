// Package auctions answers `auction.getAll` (getAllAuctions, src/server/services/auction.service.ts):
// the active auctions, `{ id, auctionBase, lowestBidRequired }` each, one answer for every caller, read
// through one fetchThroughCache entry (REDIS_KEYS.CACHES.ACTIVE_AUCTIONS, ttl 30 s). Only a fresh entry
// is answered, as Node answers it (the entry's `data` as msgpackr unpacks it). A missing, malformed or
// expired entry is handed back: Node then takes the refresh lock, reads the primary and writes the entry
// (or serves the stale one while another caller holds the lock, which this service cannot tell), so the
// app answers it and keeps the entry filled. Nothing is written. DESIGN.md §43.
package auctions

import (
	"context"
	"errors"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
)

// Key is REDIS_KEYS.CACHES.ACTIVE_AUCTIONS (packages/civitai-redis/src/client.ts), read with
// `redis.packed.get` (not compressed: getAllAuctions passes no `compress`).
const Key = "packed:caches:active-auctions"

// TTL is getAllAuctions' fetchThroughCache `ttl: 30` (seconds).
const TTL = 30 * time.Second

// Hand-back reasons of Serve.
const (
	// ReasonMiss: no entry, or one fetchThroughCache treats as a miss (undecodable, not an object, no
	// `data` or an undefined one, a `cachedAt` that is not a number). Node refetches and refills it.
	ReasonMiss = "auctions-miss"
	// ReasonStale: an entry older than the ttl (`Date.now() - ttl * 1000 > cachedAt`). Node refetches it
	// under the refresh lock, or serves it while another caller holds the lock.
	ReasonStale = "auctions-stale"
	// ReasonRead: the cache read failed. Node fails open to a single-flighted origin read.
	ReasonRead = "auctions-read"
	// ReasonValue: an entry `data` superjson would write otherwise than this service's writer
	// (jspack.Wire: a BigInt, a NaN, -0, a Buffer, …). No writer of the entry produces one.
	ReasonValue = "auctions-value"
	// ReasonUnconfigured: no cache client.
	ReasonUnconfigured = "auctions-unconfigured"
)

// Reasons are every hand-back reason Serve returns, for the route's seeded series.
var Reasons = []string{ReasonMiss, ReasonStale, ReasonRead, ReasonValue, ReasonUnconfigured}

// Deps are what Serve reads: the cache cluster Node's `redis` client reads, and the key namespace
// (hydrate.PackedReader.Prefix).
type Deps struct {
	Redis  redis.UniversalClient
	Prefix string
}

// Serve reads the entry at now and answers its `data`, as fetchThroughCache answers a fresh entry.
// Handed back: Reasons.
func Serve(ctx context.Context, d *Deps, now time.Time) (any, error) {
	if d == nil || d.Redis == nil {
		return nil, fallback.New(ReasonUnconfigured)
	}
	raw, err := d.Redis.Get(ctx, d.Prefix+Key).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, fallback.New(ReasonMiss)
	}
	if err != nil {
		return nil, fallback.Wrap(ReasonRead, err)
	}
	return Entry(raw, now)
}

// Entry is one packed fetchThroughCache value read as fetchThroughCache reads it at now: the entry's
// `data` (as the superjson and devalue writers take it) when fresh, else ReasonMiss, ReasonStale or
// ReasonValue.
func Entry(raw []byte, now time.Time) (any, error) {
	v, err := jspack.DecodeBigInt(raw)
	if err != nil {
		return nil, fallback.Wrap(ReasonMiss, err)
	}
	obj, ok := v.(jspack.Obj)
	if !ok {
		return nil, fallback.Newf(ReasonMiss, "a %T, not an object", v)
	}
	data, has := obj.Get("data")
	if _, undef := data.(jspack.Undefined); !has || undef {
		return nil, fallback.Newf(ReasonMiss, "no data")
	}
	at, isNum := cachedAt(obj)
	if !isNum {
		return nil, fallback.Newf(ReasonMiss, "cachedAt not a number")
	}
	if float64(now.UnixMilli())-float64(TTL/time.Millisecond) > at {
		return nil, fallback.New(ReasonStale)
	}
	w, err := jspack.Wire(data)
	if err != nil {
		return nil, fallback.Wrap(ReasonValue, err)
	}
	return w, nil
}

// cachedAt is the entry's `cachedAt` when `typeof cachedAt === 'number'` (a NaN included: Node's
// staleness compare is then false, so the entry never expires, here as there).
func cachedAt(obj jspack.Obj) (float64, bool) {
	v, _ := obj.Get("cachedAt")
	f, ok := v.(float64)
	return f, ok
}
