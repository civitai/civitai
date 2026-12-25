// Package stickercosmetics answers `cosmetic.getSticker` (getStickerCosmetics,
// src/server/services/cosmetic.service.ts): for a list of cosmetic ids, the sticker art each one is,
// as the sticker overlays and picker draw it. It reads the cosmetic cache Node reads (cosmeticCache, a
// createCachedObject) and nothing else: an id the cache does not answer is handed back to the app,
// which looks it up and fills the entry. Nothing is written. DESIGN.md §40.
package stickercosmetics

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// MaxIDs is STICKER_OFFER_LIMIT (src/server/schema/cosmetic.schema.ts): the schema's `.max`.
const MaxIDs = 100

// CosmeticTTL is cosmeticCache's ttl (CacheTTL.day): an older entry is refetched by Node.
const CosmeticTTL = 24 * time.Hour

// TreeFarmEvent is TREE_FARM_2026_EVENT (src/shared/constants/treefarm2026.constants.ts): an ornament's
// `data.event`.
const TreeFarmEvent = "treefarm2026"

// Hand-back reasons of this package.
const (
	// ReasonID: an id past int4 (Node binds any positive integer; this port reads by int4 id).
	ReasonID = "sticker-cosmetics-id"
	// ReasonMiss: an id the cache does not answer (no entry, a debounce marker, an unreadable value, a
	// failed read, an entry past CosmeticTTL). Node looks it up on the replica and writes the entry
	// back; the app answers it here so the entry gets filled.
	ReasonMiss = "sticker-cosmetics-miss"
	// ReasonCacheID: an entry whose `id` is not the id it is filed under.
	ReasonCacheID = "sticker-cosmetics-cache-id"
	// ReasonValue: an entry member this port does not read as Node does: a `type` that is not a
	// string, a `slug` or `url` that is neither a string nor null/absent (JS truthiness of anything
	// else is not modelled), an `animated` that is neither a boolean nor null/absent, or an anchor
	// coordinate that is negative zero (devalue writes -0 apart from 0).
	ReasonValue = "sticker-cosmetics-value"
)

// Reasons are every reason the package returns (input-invalid and input-unknown-key are the route's).
var Reasons = []string{ReasonID, ReasonMiss, ReasonCacheID, ReasonValue}

var errInvalid = fallback.New("input-invalid")

// Deps reads the cosmetic cache (hydrate.KeyCosmetics); never written here.
type Deps struct {
	Cache *hydrate.PackedReader
}

// inputKeys is getStickerCosmeticsSchema's one key and `authed`, which the web client adds to a
// signed-in browser's input and zod strips.
var inputKeys = map[string]bool{"ids": true, "authed": true}

// ParseInput reads `{ ids }` as getStickerCosmeticsSchema does: 1..MaxIDs positive integers. A key other
// than `ids` and `authed` is `input-unknown-key` (zod strips it; the client never sends one), anything
// the schema refuses is `input-invalid` (its 400), an id past int4 is ReasonID.
func ParseInput(raw map[string]any) ([]int, error) {
	for k := range raw {
		if !inputKeys[k] {
			return nil, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	list, ok := raw["ids"].([]any)
	if !ok || len(list) == 0 || len(list) > MaxIDs {
		return nil, errInvalid
	}
	ids := make([]int, len(list))
	past := false
	for i, v := range list {
		f, ok := inputNumber(v)
		if !ok || f != math.Trunc(f) || f <= 0 {
			return nil, errInvalid
		}
		if f > math.MaxInt32 {
			past = true
			continue
		}
		ids[i] = int(f)
	}
	if past {
		return nil, fallback.New(ReasonID)
	}
	return ids, nil
}

func inputNumber(v any) (float64, bool) {
	switch t := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	case float64:
		return t, !math.IsInf(t, 0) && !math.IsNaN(t)
	}
	return 0, false
}

// Serve is getStickerCosmetics(ids): every distinct id's cache entry (one pipeline), in ascending id
// order (the fetch result's integer keys, as Object.values reads them), kept when its `type` is
// `Sticker`, mapped to `{ id, name, slug, url, animated, anchor, contentScale }` and kept when `slug`
// and `url` are both truthy. A `{ notFound: true }` marker is no cosmetic (left out, as Node leaves it).
func Serve(ctx context.Context, d *Deps, ids []int) ([]any, error) {
	ids = slices.Clone(ids)
	slices.Sort(ids)
	ids = slices.Compact(ids)
	b := hydrate.NewBatch()
	rd := d.Cache.Queue(b, hydrate.KeyCosmetics, ids, CosmeticTTL)
	b.Exec(ctx)
	got := rd.Entries()
	out := []any{}
	for _, id := range ids {
		e, ok := got[id]
		if !ok || e.Stale {
			return nil, fallback.Newf(ReasonMiss, "%d", id)
		}
		rec := e.Ordered()
		if v, _ := rec.Get("id"); !sameNumber(v, id) {
			return nil, fallback.Newf(ReasonCacheID, "%v under %d", v, id)
		}
		if e.NotFound {
			continue
		}
		s, keep, err := sticker(rec)
		if err != nil {
			return nil, err
		}
		if keep {
			out = append(out, s)
		}
	}
	return out, nil
}

// sticker is one entry's answer, keep false when Node's filters drop it.
func sticker(rec superjson.Object) (superjson.Object, bool, error) {
	typ, present := rec.Get("type")
	if t, ok := typ.(string); !ok {
		if present && typ != nil {
			return nil, false, fallback.Newf(ReasonValue, "type %T", typ)
		}
		return nil, false, nil
	} else if t != "Sticker" {
		return nil, false, nil
	}
	id, _ := rec.Get("id")
	name, hasName := rec.Get("name")
	if !hasName {
		name = superjson.Undefined{}
	}
	raw, _ := rec.Get("data")
	data, isObj := raw.(superjson.Object)
	if !isObj {
		// `(data ?? {})` destructures to undefined members (a scalar or array likewise): no slug.
		return nil, false, nil
	}
	slug, slugOK, err := truthyString(data, "slug")
	if err != nil {
		return nil, false, err
	}
	url, urlOK, err := truthyString(data, "url")
	if err != nil {
		return nil, false, err
	}
	if !slugOK || !urlOK {
		return nil, false, nil
	}
	animated, has := data.Get("animated")
	switch {
	case !has:
		animated = superjson.Undefined{}
	case animated == nil:
	default:
		if _, ok := animated.(bool); !ok {
			return nil, false, fallback.Newf(ReasonValue, "animated %T", animated)
		}
	}
	anchor, err := parseAnchor(data)
	if err != nil {
		return nil, false, err
	}
	return superjson.Object{
		{Key: "id", Val: id},
		{Key: "name", Val: name},
		{Key: "slug", Val: slug},
		{Key: "url", Val: url},
		{Key: "animated", Val: animated},
		{Key: "anchor", Val: anchor},
		{Key: "contentScale", Val: contentScale(data)},
	}, true, nil
}

// truthyString is data[k] when it is a non-empty string (ok true); ok false for an absent, null or
// empty one (falsy); any other type is ReasonValue.
func truthyString(data superjson.Object, k string) (any, bool, error) {
	v, has := data.Get(k)
	if !has || v == nil {
		return nil, false, nil
	}
	s, ok := v.(string)
	if !ok {
		return nil, false, fallback.Newf(ReasonValue, "%s %T", k, v)
	}
	return s, s != "", nil
}

// parseAnchor is parseStickerAnchor (src/shared/utils/sticker-anchor.ts): `data.anchor`'s x and y, each
// a finite number clamped to [-0.5, 0.5] or else 0; undefined when anchor is not an object or both are
// 0.
func parseAnchor(data superjson.Object) (any, error) {
	raw, _ := data.Get("anchor")
	a, ok := raw.(superjson.Object)
	if !ok {
		return superjson.Undefined{}, nil
	}
	x, xv := a.Get("x")
	y, yv := a.Get("y")
	cx, cy := clampHalf(x, xv), clampHalf(y, yv)
	if cx == 0 && cy == 0 {
		return superjson.Undefined{}, nil
	}
	if (cx == 0 && math.Signbit(cx)) || (cy == 0 && math.Signbit(cy)) {
		return nil, fallback.New(ReasonValue)
	}
	return superjson.Object{{Key: "x", Val: cx}, {Key: "y", Val: cy}}, nil
}

func clampHalf(v any, present bool) float64 {
	if !present {
		return 0
	}
	f, ok := num(v)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0
	}
	return math.Min(0.5, math.Max(-0.5, f))
}

// contentScale is parseStickerContentScale: 1 unless the data is an ornament's (`event` the tree-farm
// event and `ornament` true), then its finite `contentScale` clamped to [0.5, 2], else 1.
func contentScale(data superjson.Object) any {
	ev, _ := data.Get("event")
	orn, _ := data.Get("ornament")
	if ev != TreeFarmEvent || orn != true {
		return int64(1)
	}
	v, _ := data.Get("contentScale")
	f, ok := num(v)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return int64(1)
	}
	return math.Min(2, math.Max(0.5, f))
}

func sameNumber(v any, id int) bool {
	f, ok := num(v)
	return ok && f == float64(id)
}

// num is a decoded msgpack number as the float64 JS holds.
func num(v any) (float64, bool) {
	switch t := v.(type) {
	case int64:
		return float64(t), true
	case uint64:
		return float64(t), true
	case int:
		return float64(t), true
	case float64:
		return t, true
	}
	return 0, false
}
