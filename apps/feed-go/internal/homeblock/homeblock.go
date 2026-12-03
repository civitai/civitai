// Package homeblock is the port of `homeBlock.getHomeBlock`'s shared-cache hit (DESIGN.md §21): the
// HomeBlock row read from the replica, and the block's content read from the shared Redis entry
// getHomeBlockCached fills (src/server/services/home-block-cache.service.ts). It answers only a block
// whose content is the same for every viewer and whose entry is present; everything else is a named
// fallback, handed to the Node app. It never writes the entry.
package homeblock

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Querier reads the replica.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// Getter reads the cache cluster. Only GET: this package never writes the shared entry.
type Getter interface {
	Get(ctx context.Context, key string) *redis.StringCmd
}

// Deps are what Serve reads.
type Deps struct {
	// Replica answers the HomeBlock row read (readHomeBlockViaKysely's statement).
	Replica Querier
	// Cache is the cache cluster holding the shared `packed:home-blocks:*` entries.
	Cache Getter
	// Prefix is prepended to every key (config.CacheKeyPrefix: CACHE_KEY_NAMESPACE outside production).
	Prefix string
}

// Request is one parsed call.
type Request struct {
	// ID is the input's `id`.
	ID int
	// Domain is the board color the request's host resolves to (Domain): "green", "blue", "red", or ""
	// for none (the key's `unscoped` segment).
	Domain string
}

var errUnimplemented = fallback.New("home-block-unimplemented")

// ParseInput reads the input getHomeBlockByIdInputSchema accepts and returns its `id`.
func ParseInput(_ map[string]any) (int, error) {
	return 0, errUnimplemented
}

// Domain is applyRequestBoardDomainColor's input.domain for a request to host.
func Domain(_ string, _ browsing.HostColors, _ map[string]string) (string, error) {
	return "", errUnimplemented
}

// Serve answers the call from the replica row and the shared entry, as the superjson value the
// procedure returns.
func Serve(_ context.Context, _ *Deps, _ Request) (any, error) {
	return nil, errUnimplemented
}
