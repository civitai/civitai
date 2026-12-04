package modelfeed

import (
	"context"
	"errors"
	"math"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// FeaturedModels reads getFeaturedModels' model ids (`isFeatured`, Ports.IsFeatured).
type FeaturedModels interface {
	ModelIDs(ctx context.Context) ([]int, error)
}

// FeaturedModelsKey is REDIS_KEYS.CACHES.FEATURED_MODELS (packages/civitai-redis/src/client.ts):
// getFeaturedModels' one fetchThroughCache entry, `{data: [{modelId, modelVersionId, position,
// baseModel, type}], cachedAt: <epoch ms>}` (packed).
const FeaturedModelsKey = "packed:featured-models-2"

// FeaturedModelsTTL is getFeaturedModels' fetchThroughCache ttl: no option, so CacheTTL.sm (3 min).
const FeaturedModelsTTL = 3 * time.Minute

// PackedFeaturedModels reads getFeaturedModels' cached entry (src/server/services/model.service.ts),
// read-only. Only a fresh entry is answered: Node refetches a missing or expired one from the
// database (or serves it stale while another caller holds the lock, which this service cannot tell),
// so those fall back (`featured-models-miss`, `featured-models-stale`), as does a read error
// (`featured-models-read-failed`: Node fails open to the database).
type PackedFeaturedModels struct {
	Redis  redis.UniversalClient
	Prefix string
	// Now is the staleness clock (nil = clock.Now).
	Now func() time.Time
}

// ModelIDs is the entry's `modelId`s, in its order, duplicates kept (getModelsRaw joins them as
// they come).
func (f *PackedFeaturedModels) ModelIDs(ctx context.Context) ([]int, error) {
	if f == nil || f.Redis == nil {
		return nil, fallback.New("featured-models-unconfigured")
	}
	raw, err := f.Redis.Get(ctx, f.Prefix+FeaturedModelsKey).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, fallback.New("featured-models-miss")
	}
	if err != nil {
		return nil, fallback.Wrap("featured-models-read-failed", err)
	}
	now := clock.Now
	if f.Now != nil {
		now = f.Now
	}
	return parseFeaturedModels(raw, now())
}

// parseFeaturedModels reads the fetchThroughCache entry. An entry fetchThroughCache treats as a miss
// (undecodable, no `data`, a `cachedAt` that is not a number) is `featured-models-miss`; one older than
// the ttl (`Date.now() - ttl * 1000 > cachedAt`) is `featured-models-stale`; a `data` that is not a
// list of records with an int4 integer `modelId` (no writer produces one) is `featured-models-stale`
// too, rather than guessing how Node would bind it.
func parseFeaturedModels(raw []byte, now time.Time) ([]int, error) {
	v, err := hydrate.Unpack(raw)
	if err != nil {
		return nil, fallback.New("featured-models-miss")
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, fallback.New("featured-models-miss")
	}
	data, has := m["data"]
	if !has {
		return nil, fallback.New("featured-models-miss")
	}
	at, ok := hydrate.Float(m["cachedAt"])
	if !ok {
		return nil, fallback.New("featured-models-miss")
	}
	if float64(now.UnixMilli())-float64(FeaturedModelsTTL/time.Millisecond) > at {
		return nil, fallback.New("featured-models-stale")
	}
	list, ok := data.([]any)
	if !ok {
		return nil, fallback.New("featured-models-stale")
	}
	out := make([]int, 0, len(list))
	for _, e := range list {
		rec, ok := e.(map[string]any)
		if !ok {
			return nil, fallback.New("featured-models-stale")
		}
		f, ok := hydrate.Float(rec["modelId"])
		if !ok || f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return nil, fallback.New("featured-models-stale")
		}
		out = append(out, int(f))
	}
	return out, nil
}

// featuredRead is a request's read of the featured list: getModelsRaw calls getFeaturedModels on
// every page of getModelsFeed's loop, so every page reads the same fresh entry; it is read once, on
// the first page that reaches the read, and kept. An empty list is Node's error (getModelsRaw's
// `Prisma.join([])` throws, the handler's 500), never answered here (`featured-models-empty`).
type featuredRead struct {
	done bool
	ids  []int
}

func (r *featuredRead) modelIDs(ctx context.Context, d *Deps) ([]int, error) {
	if r.done {
		return r.ids, nil
	}
	if d.Featured == nil {
		return nil, fallback.New("featured-models-unconfigured")
	}
	ids, err := d.Featured.ModelIDs(ctx)
	if err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, fallback.New("featured-models-empty")
	}
	r.done, r.ids = true, ids
	return ids, nil
}
