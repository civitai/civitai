package hydrate

import (
	"context"
	"fmt"
	"math"

	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// ImageResourceColumns are imageResourcesQuery's columns (src/server/redis/image-resources.sql.ts) in
// its SELECT order: the keys, in order, of each record Node's lookupFn returns and caches
// (ImageResourceCacheItem).
var ImageResourceColumns = []string{"imageId", "modelVersionId", "strength", "detected", "modelId",
	"modelName", "modelType", "versionName", "baseModel", "poi", "minor"}

// ImageResourceLookup answers one image's image-resources miss for `image.getGenerationData`
// (FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP) as imageResourcesCache's lookupFn answers a plain fetch's
// miss: imageResourcesQuery on the replica (sqlImageResources, the public images endpoint's copy), the
// image's rows in row order. It reads the replica only where Node's lookup does, under the gates
// computeImageResources applies:
//
//   - FromReplica reports image-resource-use-write known off (on, or unknown, the lookup reads the
//     primary: dbWrite);
//   - the miss is one Node's fetch would write back (no key, or an undecodable value): a bust's
//     debounce marker or a failed read follows a resource write, the case a replica is most likely
//     not to show yet;
//   - the image carries no `imageResource` lag flag, and the flag read did not fail
//     (getDbWithoutLagBatch reads the primary for a flagged id).
//
// It writes nothing back and keeps nothing in process: the entry stays a miss until Node fills it.
type ImageResourceLookup struct {
	// Sources supplies the replica and the cache client the lag flag is read from.
	Sources *Sources
	// FromReplica is the image-resource-use-write switch's Off (flipt.Switch.Off): true only when the
	// flag is known off. nil is never off.
	FromReplica func() bool
}

// Records looks image id's resources up: each a record with ImageResourceColumns' keys in that order,
// the numbers as int64 (strength nil when NULL), the names as strings; none for an image with no row
// (Node caches a notFound marker). ok is false when a gate above refuses the lookup: the caller hands
// the miss back. A failed query is an error.
func (l *ImageResourceLookup) Records(ctx context.Context, id int, writable bool) (records []superjson.Object, ok bool, err error) {
	if l == nil || l.Sources == nil || l.Sources.Replica == nil || l.FromReplica == nil || !l.FromReplica() || !writable {
		return nil, false, nil
	}
	if flagged, err := l.Sources.lagFlagged(ctx, "imageResource", []int{id}); flagged || err != nil {
		return nil, false, nil
	}
	rows, err := l.Sources.Replica.Query(ctx, sqlImageResources, []int{id})
	if err != nil {
		return nil, true, err
	}
	maps, err := rowsToMaps(rows)
	if err != nil {
		return nil, true, err
	}
	out := make([]superjson.Object, 0, len(maps))
	for _, m := range maps {
		rec := make(superjson.Object, 0, len(ImageResourceColumns))
		for _, c := range ImageResourceColumns {
			v, err := imageResourceValue(m[c])
			if err != nil {
				return nil, true, fmt.Errorf("image resources %d: %s: %w", id, c, err)
			}
			rec = append(rec, superjson.Field{Key: c, Val: v})
		}
		if got, _ := rec.Get("imageId"); got != int64(id) {
			return nil, true, fmt.Errorf("image resources %d: a row for image %v", id, got)
		}
		out = append(out, rec)
	}
	return out, true, nil
}

// imageResourceValue is a replica column's value as a cached record holds it after msgpack decoding: an
// integer as int64, text as a string, a bool, NULL as nil.
func imageResourceValue(v any) (any, error) {
	switch t := v.(type) {
	case nil, string, bool:
		return t, nil
	case int16:
		return int64(t), nil
	case int32:
		return int64(t), nil
	case int64:
		return t, nil
	case int:
		return int64(t), nil
	case float64:
		// A JSON-decoded integer (test rows); a fractional or out-of-range value is not one a column
		// of this query holds.
		if t != math.Trunc(t) || math.Abs(t) > 1<<53 {
			return nil, fmt.Errorf("non-integer %v", t)
		}
		return int64(t), nil
	}
	return nil, fmt.Errorf("unexpected %T", v)
}
