package hydrate

import (
	"context"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Hand-back reasons of ViewerProfilePictures.
const (
	// ReasonProfilePictureMiss: an id the profile-pictures cache does not answer (no entry, a debounce
	// marker, an unreadable value, a failed read). Node looks it up and writes the entry back; the app
	// answers it so the entry gets filled. The replica lookup here (profilePicturesFrom) is not used: it
	// reads `metadata` through pgx's map, whose key order is not the jsonb order Node's JSON.parse keeps.
	ReasonProfilePictureMiss = "profile-picture-miss"
	// ReasonProfilePictureID: an entry whose `userId` is not the id it is filed under. Node keys the
	// fetch's answer by that member (createCachedObject's idKey), so the entry stands for another id.
	ReasonProfilePictureID = "profile-picture-cache-id"
	// ReasonProfilePictureShape: an entry carrying a key imageForViewer rewrites (`needsReview`,
	// `blockedFor`), which viewerPicture does not.
	ReasonProfilePictureShape = "profile-picture-shape"
)

// ProfilePictureReasons are every reason ViewerProfilePictures returns.
var ProfilePictureReasons = []string{ReasonProfilePictureMiss, ReasonProfilePictureID, ReasonProfilePictureShape}

// ViewerProfilePictures is getProfilePicturesForUsers(ids) (src/server/services/user.service.ts) when
// the profile-pictures cache answers every id: profilePictureCache.fetch, each record through
// imageForViewer(picture, false) (viewerPicture), keyed by user id. A `{ notFound: true }` marker is a
// user with no servable picture (absent from the answer). The entries are read in one pipeline and never
// written. Zeros and duplicates are dropped (Unique). Handed back: ProfilePictureReasons.
func (s *Sources) ViewerProfilePictures(ctx context.Context, ids []int) (map[int]superjson.Object, error) {
	ids = Unique(ids)
	b := NewBatch()
	read := s.Packed.Queue(b, KeyProfilePictures, ids, 0)
	b.Exec(ctx)
	got := read.Entries()
	if miss := Missing(ids, got); len(miss) > 0 {
		return nil, fallback.Safef(ReasonProfilePictureMiss, "%d ids", len(miss))
	}
	out := make(map[int]superjson.Object, len(ids))
	for _, id := range ids {
		e := got[id]
		if e.NotFound {
			continue
		}
		// The record as the fetch returns it (`cachedAt` stripped), every key in its written order.
		rec := e.Ordered()
		if uid, ok := Int(ObjectField(rec, "userId")); !ok || uid != id {
			return nil, fallback.Newf(ReasonProfilePictureID, "userId %v under %d", ObjectField(rec, "userId"), id)
		}
		// imageForViewer also rewrites `needsReview` and `blockedFor` when a record carries them; the
		// cache's lookup selects neither, so an entry that has one is not of the shape it writes.
		for _, k := range []string{"needsReview", "blockedFor"} {
			if _, has := rec.Get(k); has {
				return nil, fallback.Newf(ReasonProfilePictureShape, "%s under %d", k, id)
			}
		}
		out[id] = viewerPicture(rec)
	}
	return out, nil
}
