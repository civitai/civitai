package resourceselect

import (
	"context"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// KeyOfficialPin is REDIS_KEYS.CACHES.RESOURCE_SELECT_OFFICIAL_PIN: officialPinRecordsCache
// (src/server/services/resource-select.service.ts), a createCachedObject keyed by model id that holds
// the official pin's records as getModelSearchIndexRecords builds them, for 60 s
// (staleWhileRevalidate off, so the key's EX is the ttl and a present entry is fresh).
const KeyOfficialPin = "packed:caches:resource-select-official-pin"

// errOfficialPin is the pinned first page handed back: the switch off, no cache configured, or an id
// the cache does not answer (Node builds it from Postgres and fills the cache).
var errOfficialPin = fallback.New("resource-select-official-pin")

// PinReader reads the official pin's cached records.
type PinReader interface {
	// Records answers each id's entry: its record as Node's unpack reads it, or nil for a notFound
	// marker (the lookup found no record; Node leaves the id out). all is false when any id is a miss
	// (no key, a bust's debounce marker, a value that does not decode, a failed read).
	Records(ctx context.Context, ids []int) (records map[int]superjson.Object, all bool)
}

// PackedPin reads officialPinRecordsCache's `${key}:${id}` entries (msgpackr, as every
// createCachedObject: hydrate.PackedReader's format). Prefix is the cache namespace
// (hydrate.PackedReader.Prefix).
type PackedPin struct {
	Redis  redis.UniversalClient
	Prefix string
}

// Records implements PinReader: one pipeline of GETs (the ids may sit on different cluster slots).
func (p *PackedPin) Records(ctx context.Context, ids []int) (map[int]superjson.Object, bool) {
	return nil, false // stub
}

// pinEntry is one cached value of id, read as fetch reads it after the packed read's `unpack`
// (jspack.DecodeBigInt): a notFound marker (`cached.notFound` truthy, tested first), ok false for what
// fetch treats as a miss (`cached.debounce` truthy; a value that is not an object, or whose `id` is not
// id: fetch files each value under its own `id`) or that does not decode, else the record with
// `cachedAt` removed, as the superjson and devalue writers take it (jspack.Wire: a value Node's
// writers would write otherwise, a BigInt or -0 say, is a miss too, so Node answers it).
func pinEntry(raw []byte, id int) (rec superjson.Object, notFound, ok bool) {
	return nil, false, false // stub
}

// pinnedItems is the official pin of the first page (getResourceSelectModels): the records of ids in
// their order (an id the cache marks notFound left out, a repeated id repeated), through
// transformModelHits, then the per-request filter (keepPinned). Every id must be answered by the
// cache, else the page is handed back (errOfficialPin).
func pinnedItems(ctx context.Context, d *Deps, in Input, ids []int) ([]any, error) {
	return nil, errOfficialPin // stub
}

// errPinned is a pinned record the per-request filter would throw on, or read otherwise than here.
var errPinned = fallback.New("resource-select-hit")

// keepPinned is the pin's per-request filter (getResourceSelectModels), over a transformed record m:
//
//	if (input.hidePaid && !m.versions.some((v) => versionSatisfiesPricingFilter(v.pricing, input))) return false;
//	const baseModels = input.resources.filter((r) => r.type === m.type).flatMap((r) => r.baseModels);
//	return baseModels.length === 0 || m.versions.some((v) => baseModels.includes(v.baseModel));
//
// Handed back (resource-select-hit): `versions` that is not an array of objects where it is read, a
// `pricing` that is neither absent, null, undefined nor an array.
func keepPinned(in Input, m superjson.Object) (bool, error) {
	return false, nil // stub
}

// satisfiesPricing is versionSatisfiesPricingFilter(v.pricing, { hidePaid: true })
// (src/shared/search/model-pricing-filter.ts): no signals (absent, null, undefined, empty) pass,
// else the list must hold GenerationFree.
func satisfiesPricing(v superjson.Object) (bool, error) {
	return false, nil // stub
}
