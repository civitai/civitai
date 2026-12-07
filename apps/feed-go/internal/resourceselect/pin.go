package resourceselect

import (
	"context"
	"strconv"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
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
	if p == nil || p.Redis == nil {
		return nil, false
	}
	distinct := make([]int, 0, len(ids))
	seen := make(map[int]bool, len(ids))
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			distinct = append(distinct, id)
		}
	}
	cmds := make([]*redis.StringCmd, len(distinct))
	_, _ = p.Redis.Pipelined(ctx, func(pipe redis.Pipeliner) error {
		for i, id := range distinct {
			cmds[i] = pipe.Get(ctx, p.Prefix+KeyOfficialPin+":"+strconv.Itoa(id))
		}
		return nil
	})
	out := make(map[int]superjson.Object, len(distinct))
	for i, id := range distinct {
		raw, err := cmds[i].Bytes()
		if err != nil || len(raw) == 0 {
			return nil, false
		}
		rec, notFound, ok := pinEntry(raw, id)
		if !ok {
			return nil, false
		}
		if notFound {
			out[id] = nil
		} else {
			out[id] = rec
		}
	}
	return out, true
}

// pinEntry is one cached value of id, read as fetch reads it after the packed read's `unpack`
// (jspack.DecodeBigInt): a notFound marker (`cached.notFound` truthy, tested first), ok false for what
// fetch treats as a miss (`cached.debounce` truthy; a value that is not an object, or whose `id` is not
// id: fetch files each value under its own `id`) or that does not decode, else the record with
// `cachedAt` removed, as the superjson and devalue writers take it (jspack.Wire: a value Node's
// writers would write otherwise, a BigInt or -0 say, is a miss too, so Node answers it).
func pinEntry(raw []byte, id int) (rec superjson.Object, notFound, ok bool) {
	v, err := jspack.DecodeBigInt(raw)
	if err != nil {
		return nil, false, false
	}
	obj, isObj := v.(jspack.Obj)
	if !isObj {
		return nil, false, false
	}
	if own, _ := obj.Get("id"); own != float64(id) {
		return nil, false, false
	}
	if nf, _ := obj.Get("notFound"); jspack.Truthy(nf) {
		return nil, true, true
	}
	if db, _ := obj.Get("debounce"); jspack.Truthy(db) {
		return nil, false, false
	}
	rest := make(jspack.Obj, 0, len(obj))
	for _, kv := range obj {
		if kv.K != "cachedAt" {
			rest = append(rest, kv)
		}
	}
	w, err := jspack.Wire(rest)
	if err != nil {
		return nil, false, false
	}
	rec, _ = w.(superjson.Object)
	return rec, false, true
}

// pinnedItems is the official pin of the first page (getResourceSelectModels): the records of ids in
// their order (an id the cache marks notFound left out, a repeated id repeated), through
// transformModelHits, then the per-request filter (keepPinned). Every id must be answered by the
// cache, else the page is handed back (errOfficialPin).
func pinnedItems(ctx context.Context, d *Deps, in Input, ids []int) ([]any, error) {
	if !d.ServeOfficialPin || d.Pin == nil {
		return nil, errOfficialPin
	}
	records, all := d.Pin.Records(ctx, ids)
	if !all {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errOfficialPin
	}
	items := make([]any, 0, len(ids))
	for _, id := range ids {
		rec, ok := records[id]
		if !ok {
			return nil, errOfficialPin
		}
		if rec == nil {
			continue
		}
		item, err := transformHit(rec)
		if err != nil {
			return nil, err
		}
		keep, err := keepPinned(in, item)
		if err != nil {
			return nil, err
		}
		if keep {
			items = append(items, item)
		}
	}
	return items, nil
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
	versions := func() ([]superjson.Object, error) {
		raw, _ := get(m, "versions")
		list, ok := raw.([]any)
		if !ok {
			return nil, errPinned
		}
		out := make([]superjson.Object, 0, len(list))
		for _, v := range list {
			obj, ok := v.(superjson.Object)
			if !ok {
				return nil, errPinned
			}
			out = append(out, obj)
		}
		return out, nil
	}
	if in.HidePaid != nil && *in.HidePaid {
		vs, err := versions()
		if err != nil {
			return false, err
		}
		free := false
		for _, v := range vs {
			ok, err := satisfiesPricing(v)
			if err != nil {
				return false, err
			}
			if ok {
				free = true
				break
			}
		}
		if !free {
			return false, nil
		}
	}
	typ, _ := get(m, "type")
	var baseModels []string
	for _, r := range in.Resources {
		if t, ok := typ.(string); ok && r.Type == t {
			baseModels = append(baseModels, r.BaseModels...)
		}
	}
	if len(baseModels) == 0 {
		return true, nil
	}
	vs, err := versions()
	if err != nil {
		return false, err
	}
	for _, v := range vs {
		bm, _ := get(v, "baseModel")
		s, ok := bm.(string)
		if !ok {
			continue
		}
		for _, b := range baseModels {
			if b == s {
				return true, nil
			}
		}
	}
	return false, nil
}

// satisfiesPricing is versionSatisfiesPricingFilter(v.pricing, { hidePaid: true })
// (src/shared/search/model-pricing-filter.ts): no signals (absent, null, undefined, empty) pass,
// else the list must hold GenerationFree.
func satisfiesPricing(v superjson.Object) (bool, error) {
	raw, _ := get(v, "pricing")
	switch t := raw.(type) {
	case nil, superjson.Undefined:
		return true, nil
	case []any:
		if len(t) == 0 {
			return true, nil
		}
		for _, p := range t {
			if f, ok := p.(float64); ok && f == generationFree {
				return true, nil
			}
		}
		return false, nil
	}
	return false, errPinned
}
