package hydrate

import "context"

// ImageTagIDs is tagIdsForImagesCache.fetch(imageIds) (src/server/redis/caches.ts): each found image's
// `tags` (its tag ids, as the wire array), absent for an image the cache holds no record of (its
// not-found marker) or whose record has no `tags`. A miss is computed as the version-images read's
// appendFn computes it (fillTagIDs), else it is the `tag-ids-miss` fallback.
func (s *Sources) ImageTagIDs(ctx context.Context, imageIDs []int) (map[int]any, error) {
	imageIDs = Unique(imageIDs)
	if len(imageIDs) == 0 {
		return map[int]any{}, nil
	}
	b := NewBatch()
	read := s.Packed.Queue(b, KeyTagIDs, imageIDs, tagIDsTTL)
	b.Exec(ctx)
	got, writable := read.read()
	if err := s.fillTagIDs(ctx, imageIDs, got, writable); err != nil {
		return nil, err
	}
	return tagIDsFrom(imageIDs, got)
}
