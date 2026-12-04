// Package activesales answers `model.getActiveSales` (getActiveSalesForModels,
// src/server/services/paid-access.service.ts): for a set of model ids already on screen, the deepest
// sale running now on each, as the card badge shows it. It reads the per-model sale-window cache Node
// reads (createModelSaleCache, a createCachedObject) and, for the ids that cache does not answer, the
// replica with Node's own lookup statement (querySalesForModels). It writes nothing: a miss looked up
// here is not written back, so it stays a miss until the Node app fills it. DESIGN.md §27.
package activesales

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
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

// window is one CachedModelSaleWindow.
type window struct {
	saleID       float64
	startsAtMs   float64
	endsAtMs     float64
	discountType string
	discount     float64
	anchorPrice  float64
}

var errStub = fallback.New("active-sales-unported")

// ParseInput is a stub (red commit): the port lands in the next commit.
func ParseInput(map[string]any) ([]int, error) { return nil, errStub }

// Serve is a stub (red commit).
func Serve(context.Context, *Deps, []int, time.Time) (superjson.Object, error) { return nil, errStub }

// SaleDiscountFor is a stub (red commit).
func SaleDiscountFor(float64, string, float64) float64 { return 0 }

// LookupSQL is a stub (red commit).
func LookupSQL([]int, time.Time) (string, []any) { return "", nil }

// lookup is a stub (red commit).
func lookup(context.Context, Querier, []int, time.Time) (map[int][]window, error) {
	return nil, errStub
}

// AnchorPrice is a stub (red commit).
func AnchorPrice([]byte) (float64, error) { return 0, errStub }
