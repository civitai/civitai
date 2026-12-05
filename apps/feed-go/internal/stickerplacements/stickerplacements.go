// Package stickerplacements answers `placement.getStickerPlacementsAndCounts`
// (getStickerPlacementsAndCounts, src/server/services/sticker-placement.service.ts) for a signed-in
// viewer: the sticker listing of a set of images already on screen (approved placements, plus the
// pending ones the viewer placed or owns) and the approved count per image, both without the
// placements a moderator's flag keeps off their image. It reads the replica with Node's own listing
// statement (listStickerPlacementRows) and, for the kept-off check, the cosmetic cache Node reads
// (cosmeticCache, a createCachedObject) and the replica for the cosmetics that cache does not answer
// and for the flagged stickers' image ratings. It writes nothing. DESIGN.md §30.
package stickerplacements

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// MaxIDs is getStickerPlacementsSchema's `.max(100)` on imageIds.
const MaxIDs = 100

// The listing's bound constants: SURFACE and TARGET_TYPE of sticker-placement.service.ts.
const (
	Surface    = "sticker"
	TargetType = "image"
)

// Hand-back reasons of this package (the route's own are in internal/server/stickerplacements.go).
const (
	// ReasonID: an image id past int4. The schema takes any positive integer; Node binds it in the
	// listing statement against an int4 column, which Postgres refuses (a 500 this port does not
	// model).
	ReasonID = "sticker-placements-id"
	// ReasonCosmeticID: a listed row's `data.cosmeticId` that is not a positive int4. Node spells a
	// cache key from it and, on a miss, binds it in a Prisma lookup that refuses a fraction (a 500);
	// this port reads cosmetics by positive int4 id only.
	ReasonCosmeticID = "sticker-placements-cosmetic-id"
	// ReasonCosmeticCacheID: a cosmetic cache entry whose `id` is not the id it is filed under. Node
	// keys the entries it read by their `id` (createCachedObject's fetch), so such an entry stands for
	// another cosmetic, or for none.
	ReasonCosmeticCacheID = "sticker-placements-cosmetic-cache-id"
	// ReasonCosmeticFlags: a cosmetic's `flags` that is present, not null and not an int32 number. Node
	// reads it with JS bitwise operators (ToInt32), which this port does not model.
	ReasonCosmeticFlags = "sticker-placements-cosmetic-flags"
	// ReasonValue: an answer value superjson writes otherwise than the writer here (a -0, a non-finite
	// number or a lone surrogate in a placement's `data`, a `__proto__` member).
	ReasonValue = "sticker-placements-value"
)

// Querier runs one statement on the replica (the pool Node's dbRead and kyselyRead read).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Deps are what Serve reads.
type Deps struct {
	// Cache reads the cosmetic cache entries (hydrate.KeyCosmetics); never written here.
	Cache *hydrate.PackedReader
	// Replica answers the listing statement and the two lookups.
	Replica Querier
}

// errStub is what every stub answers until the port lands (the next commit).
var errStub = fallback.New("sticker-placements-not-implemented")

// ParseInput is stubbed: the port lands in the next commit.
func ParseInput(map[string]any) ([]int, error) { return nil, errStub }

// ListingSQL is stubbed: the port lands in the next commit.
func ListingSQL([]int, int) (string, []any) { return "", nil }

// CosmeticsSQL reads the flags of the cosmetics the cache does not answer.
const CosmeticsSQL = `SELECT id, flags FROM "Cosmetic" WHERE id = ANY($1::int[])`

// ImagesSQL reads the ratings of the images under a flagged sticker.
const ImagesSQL = `SELECT id, "nsfwLevel" FROM "Image" WHERE id = ANY($1::int[])`

// Serve is stubbed: the port lands in the next commit.
func Serve(context.Context, *Deps, []int, int) (superjson.Object, error) { return nil, errStub }

// ParseData is stubbed: the port lands in the next commit.
func ParseData(any) jspack.Obj { return nil }

// IsKeptOffImage is stubbed: the port lands in the next commit.
func IsKeptOffImage(int, int) bool { return false }
