// Package activesales answers `model.getActiveSales` (getActiveSalesForModels,
// src/server/services/paid-access.service.ts): for a set of model ids already on screen, the deepest
// sale running now on each, as the card badge shows it. It reads the per-model sale-window cache Node
// reads (createModelSaleCache, a createCachedObject) and, for the ids that cache does not answer, the
// replica with Node's own lookup statement (querySalesForModels). It writes nothing: a miss looked up
// here is not written back, so it stays a miss until the Node app fills it. DESIGN.md §27.
package activesales

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Key is createModelSaleCache's key, `${REDIS_KEYS.CACHES.PAID_ACCESS}:ModelSales:v2`
// (packages/civitai-redis/src/client.ts: PAID_ACCESS is `packed:caches:paid-access`): one entry per
// model id, `${Key}:${id}`, idKey `modelId`, `{ modelId, sales: [...], cachedAt }` for a model with
// sale rows and `{ modelId, notFound: true, cachedAt }` for one without. No stale-while-revalidate, no
// L1, no compression.
const Key = "packed:caches:paid-access:ModelSales:v2"

// MaxIDs is MODEL_SALE_IDS_PER_QUERY (src/server/schema/model-sale.schema.ts): the schema's `.max`.
const MaxIDs = 500

// Hand-back reasons of this package (the route's own are in internal/server/activesales.go).
const (
	// ReasonID: an id that is not a positive int4. The schema takes any finite number; Node then
	// spells the cache key from it and binds it in the statement, which this port does for positive
	// int4 ids only.
	ReasonID = "active-sales-id"
	// ReasonCacheID: an entry whose `modelId` is not the id it is filed under. Node keys the entries
	// it read by their `modelId` (createCachedObject's fetch), so such an entry stands for another id,
	// or for none.
	ReasonCacheID = "active-sales-cache-id"
	// ReasonCacheValue: an entry's `sales` is not a list of sale windows of the shape the cache
	// writes (numbers where it writes numbers, a string discountType): Node would read it as it is,
	// with JS coercions this port does not model.
	ReasonCacheValue = "active-sales-cache-value"
	// ReasonTerms: a sale row's PaidAccess terms that gatePrices reads otherwise than this port: a
	// truthy `generation` that is not an object (Node's `in` throws), or a `price` that is present and
	// neither null nor a finite number (Math.max coerces it).
	ReasonTerms = "active-sales-terms"
	// ReasonValue: an answer value superjson writes otherwise than the writer here (a discountType that
	// is not plain UTF-8, an end outside the years a Date's ISO string writes with four digits).
	ReasonValue = "active-sales-value"
)

// Querier runs one statement on the replica (the pool Node's dbRead reads).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Deps are what Serve reads.
type Deps struct {
	// Cache reads the Key entries; never written here.
	Cache *hydrate.PackedReader
	// Replica answers the lookup statement for the ids the cache does not answer.
	Replica Querier
}

var errInvalid = fallback.New("input-invalid")

// inputKeys is getActiveSalesSchema's one key; `authed` is the key the web client adds to a signed-in
// browser's input (authedCacheBypassLink), which zod strips.
var inputKeys = map[string]bool{"ids": true, "authed": true}

// ParseInput reads the input getActiveSalesSchema accepts (raw is trpc.ParseInput's, numbers as
// json.Number) and returns `ids` as sent. Handed back:
//
//   - `input-unknown-key`: a key other than `ids` and `authed` (zod strips it; the client never sends one);
//   - `input-invalid`: `ids` absent or not an array of at most MaxIDs JSON numbers (the schema's 400);
//   - ReasonID: an id that is not a positive int4.
func ParseInput(raw map[string]any) ([]int, error) {
	for k := range raw {
		if !inputKeys[k] {
			return nil, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	list, ok := raw["ids"].([]any)
	if !ok || len(list) > MaxIDs {
		return nil, errInvalid
	}
	ids := make([]int, len(list))
	bad := false
	for i, v := range list {
		f, ok := number(v)
		if !ok {
			return nil, errInvalid
		}
		if f != math.Trunc(f) || f < 1 || f > math.MaxInt32 {
			bad = true
			continue
		}
		ids[i] = int(f)
	}
	if bad {
		return nil, fallback.New(ReasonID)
	}
	return ids, nil
}

// number is a JSON number's finite value.
func number(v any) (float64, bool) {
	switch t := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	case float64:
		return t, !math.IsInf(t, 0) && !math.IsNaN(t)
	}
	return 0, false
}

// window is one CachedModelSaleWindow: what the cache holds per sale, and what the lookup builds.
type window struct {
	saleID       float64
	startsAtMs   float64
	endsAtMs     float64
	discountType string
	discount     float64
	anchorPrice  float64
}

// Serve answers getActiveSalesForModels(ids, now): `{ [modelId]: { endsAt, discountType,
// discountAmount } }` for every model with a sale running at now that takes something off its anchor
// price, the deepest such sale (the first of equals), model ids ascending (JS integer-key order).
//
// Each distinct id's entry is read; a notFound marker is a model without sales; every other miss (no
// key, a debounce marker, an unreadable value or a failed read) is looked up with Node's statement, in
// the ids' order, and not written back. Handed back: ReasonCacheID, ReasonCacheValue, ReasonTerms,
// ReasonValue (see each). A failed statement is an error.
func Serve(ctx context.Context, d *Deps, ids []int, now time.Time) (superjson.Object, error) {
	ids = unique(ids)
	sales := make(map[int][]window, len(ids))
	if len(ids) == 0 {
		return answer(sales, now)
	}
	b := hydrate.NewBatch()
	rd := d.Cache.Queue(b, Key, ids, 0)
	b.Exec(ctx)
	got := rd.Entries()
	for id, e := range got {
		if m, ok := e.Value["modelId"]; !ok || !sameNumber(m, id) {
			return nil, fallback.Newf(ReasonCacheID, "%v under %d", m, id)
		}
		if e.NotFound {
			continue
		}
		ws, err := cachedWindows(e.Value["sales"])
		if err != nil {
			return nil, err
		}
		sales[id] = ws
	}
	if miss := hydrate.Missing(ids, got); len(miss) > 0 {
		found, err := lookup(ctx, d.Replica, miss, now)
		if err != nil {
			return nil, err
		}
		for id, ws := range found {
			sales[id] = ws
		}
	}
	return answer(sales, now)
}

// unique is `[...new Set(ids)]`: each id once, first occurrence first.
func unique(ids []int) []int {
	seen := make(map[int]bool, len(ids))
	out := make([]int, 0, len(ids))
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

// sameNumber reports whether a decoded `modelId` is the number id.
func sameNumber(v any, id int) bool {
	f, ok := num(v)
	return ok && f == float64(id)
}

// num is a decoded msgpack number as the float64 JS holds (hydrate.Unpack's int64, uint64 or float64).
func num(v any) (float64, bool) {
	switch t := v.(type) {
	case int64:
		return float64(t), true
	case uint64:
		return float64(t), true
	case float64:
		return t, true
	}
	return 0, false
}

// cachedWindows reads an entry's `sales` (`row.sales ?? []`): absent is no sale; anything but a list of
// objects holding a finite number for every numeric member and a string discountType is
// ReasonCacheValue.
func cachedWindows(v any) ([]window, error) {
	if v == nil {
		return nil, nil
	}
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.Newf(ReasonCacheValue, "sales is a %T", v)
	}
	out := make([]window, 0, len(list))
	for _, x := range list {
		m, ok := x.(map[string]any)
		if !ok {
			return nil, fallback.Newf(ReasonCacheValue, "a sale is a %T", x)
		}
		var w window
		for _, f := range []struct {
			key string
			dst *float64
		}{{"saleId", &w.saleID}, {"startsAtMs", &w.startsAtMs}, {"endsAtMs", &w.endsAtMs}, {"discountAmount", &w.discount}, {"anchorPrice", &w.anchorPrice}} {
			n, ok := num(m[f.key])
			if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
				return nil, fallback.Newf(ReasonCacheValue, "%s %v", f.key, m[f.key])
			}
			*f.dst = n
		}
		s, ok := m["discountType"].(string)
		if !ok {
			return nil, fallback.Newf(ReasonCacheValue, "discountType %v", m["discountType"])
		}
		w.discountType = s
		out = append(out, w)
	}
	return out, nil
}

// SaleDiscountFor is saleDiscountFor (packages/civitai-buzz/src/paid-access.ts): what one sale takes off
// price. A percent is floored; any other kind is the amount itself; the result is held within [0, price].
func SaleDiscountFor(price float64, discountType string, amount float64) float64 {
	if price <= 0 {
		return 0
	}
	off := amount
	if discountType == "Percent" {
		off = math.Floor((price * amount) / 100)
	}
	return math.Max(0, math.Min(price, off))
}

// answer is getActiveSalesForModels' loop over the windows at now: per model, each sale started by now
// and not yet ended (`startsAtMs > now || endsAtMs <= now` skips it), the deepest by SaleDiscountFor at
// its anchor price, a sale taking nothing off badging nothing; then `{ endsAt: new Date(endsAtMs),
// discountType, discountAmount }`, model ids ascending.
func answer(sales map[int][]window, now time.Time) (superjson.Object, error) {
	ms := float64(now.UnixMilli())
	ids := make([]int, 0, len(sales))
	for id := range sales {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	out := make(jspack.Obj, 0, len(ids))
	for _, id := range ids {
		var best *window
		bestOff := 0.0
		for i := range sales[id] {
			w := &sales[id][i]
			if w.startsAtMs > ms || w.endsAtMs <= ms {
				continue
			}
			if off := SaleDiscountFor(w.anchorPrice, w.discountType, w.discount); off > bestOff {
				best, bestOff = w, off
			}
		}
		if best == nil {
			continue
		}
		if best.endsAtMs != math.Trunc(best.endsAtMs) {
			// new Date(x) truncates a fractional time value; neither writer of the window makes one.
			return nil, fallback.Newf(ReasonValue, "endsAtMs %v", best.endsAtMs)
		}
		out = append(out, jspack.KV{K: strconv.Itoa(id), V: jspack.O(
			"endsAt", time.UnixMilli(int64(best.endsAtMs)).UTC(),
			"discountType", best.discountType,
			"discountAmount", best.discount,
		)})
	}
	w, err := jspack.Wire(out)
	if err != nil {
		return nil, fallback.Newf(ReasonValue, "%s", err.Error())
	}
	return w.(superjson.Object), nil
}

// LookupSQL is querySalesForModels' statement as Prisma.sql builds it for ids: one `$n` per id
// (Prisma.join), then `now` twice. Its text is Node's, byte for byte (the golden test holds it).
func LookupSQL(ids []int, now time.Time) (string, []any) {
	args := make([]any, 0, len(ids)+2)
	marks := make([]string, len(ids))
	for i, id := range ids {
		args = append(args, id)
		marks[i] = "$" + strconv.Itoa(i+1)
	}
	at := now.UTC().Truncate(time.Millisecond)
	args = append(args, at, at)
	n := len(ids)
	sql := `
    SELECT
      mv."modelId" AS "modelId", s.id AS "saleId", m."userId" AS "ownerId",
      pa.terms AS "terms",
      s."startsAt" AS "startsAt", s."endsAt" AS "endsAt",
      s."discountType" AS "discountType", s."discountAmount" AS "discountAmount"
    FROM "ModelVersionSaleItem" si
    JOIN "ModelVersionSale" s ON s.id = si."saleId"
    JOIN "ModelVersion" mv ON mv.id = si."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    JOIN "PaidAccess" pa ON pa."entityType" = 'ModelVersion' AND pa."entityId" = mv.id
    WHERE mv."modelId" IN (` + strings.Join(marks, ",") + `)
      AND mv.status = 'Published'::"ModelStatus"
      AND pa."timeframeDays" IS NULL
      AND s."userId" = m."userId"
      AND s."endsAt" > $` + strconv.Itoa(n+1) + `
      AND (s."canceledAt" IS NULL OR s."canceledAt" > $` + strconv.Itoa(n+2) + `)
    ORDER BY mv."modelId", s."endsAt"
  `
	return sql, args
}

// lookup is the cache's lookupFn over ids (querySalesForModels): the statement, then per model the
// sales in row order, a sale met again (one per covered version) keeping the dearest anchor price.
// Models without rows are absent.
func lookup(ctx context.Context, q Querier, ids []int, now time.Time) (map[int][]window, error) {
	sql, args := LookupSQL(ids, now)
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int][]window{}
	for rows.Next() {
		var (
			modelID, saleID, ownerID int
			terms                    []byte
			startsAt, endsAt         time.Time
			discountType             string
			discount                 int
		)
		if err := rows.Scan(&modelID, &saleID, &ownerID, &terms, &startsAt, &endsAt, &discountType, &discount); err != nil {
			return nil, err
		}
		anchor, err := AnchorPrice(terms)
		if err != nil {
			return nil, err
		}
		ws := out[modelID]
		at := slices.IndexFunc(ws, func(w window) bool { return w.saleID == float64(saleID) })
		if at >= 0 {
			ws[at].anchorPrice = math.Max(ws[at].anchorPrice, anchor)
			continue
		}
		out[modelID] = append(ws, window{
			saleID:       float64(saleID),
			startsAtMs:   float64(startsAt.UnixMilli()),
			endsAtMs:     float64(endsAt.UnixMilli()),
			discountType: discountType,
			discount:     float64(discount),
			anchorPrice:  anchor,
		})
	}
	return out, rows.Err()
}

// AnchorPrice is `terms ? saleAnchorPrice(terms) : 0` over a PaidAccess row's terms (jsonb text as the
// driver hands it; nil for SQL NULL): Math.max of gatePrices' download and generation prices.
//
// gatePrices reads `terms?.download?.price ?? 0` and, for a truthy `generation` without a `free` key,
// `generation.price ?? 0`. Terms that are not an object, and a download or a falsy generation that is
// not an object, contribute 0 as JS reads them. ReasonTerms: a truthy generation that is not an object
// (`'free' in` throws in Node) or a price present and neither null nor a finite number.
func AnchorPrice(terms []byte) (float64, error) {
	if terms == nil {
		return 0, nil
	}
	v, err := jspack.FromJSON(string(terms))
	if err != nil {
		return 0, fallback.Wrap(ReasonTerms, err)
	}
	obj, ok := v.(jspack.Obj)
	if !ok {
		return 0, nil
	}
	download := 0.0
	if d, ok := memberObj(obj, "download"); ok {
		if download, err = price(d); err != nil {
			return 0, err
		}
	}
	generation := 0.0
	if g, has := obj.Get("generation"); has && jspack.Truthy(g) {
		switch t := g.(type) {
		case jspack.Obj:
			if _, free := t.Get("free"); !free {
				if generation, err = price(t); err != nil {
					return 0, err
				}
			}
		case []any:
			// `'free' in []` is false and `[].price` undefined: 0.
		default:
			return 0, fallback.Newf(ReasonTerms, "generation is a %T", g)
		}
	}
	return math.Max(download, generation), nil
}

// memberObj is obj[key] when it is an object.
func memberObj(obj jspack.Obj, key string) (jspack.Obj, bool) {
	v, _ := obj.Get(key)
	o, ok := v.(jspack.Obj)
	return o, ok
}

// price is `grant.price ?? 0` for a price this port reads as Node does: absent or null is 0, a finite
// number is itself; anything else is ReasonTerms.
func price(grant jspack.Obj) (float64, error) {
	v, has := grant.Get("price")
	if !has || v == nil {
		return 0, nil
	}
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, fallback.Newf(ReasonTerms, "price %v", v)
	}
	return f, nil
}
