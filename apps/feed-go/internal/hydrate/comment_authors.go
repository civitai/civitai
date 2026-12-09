package hydrate

import (
	"context"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// ServerOwnedMetadataKeys is the key set stripBlockProvenanceMetadata
// (src/shared/utils/block-provenance-metadata.ts) drops from an image's metadata:
// BLOCK_PROVENANCE_METADATA_KEYS, then OTHER_SERVER_OWNED_IMAGE_METADATA_KEYS (FEEDBACK_CAPTURE_METADATA_KEY,
// JUDGE_RATING_METADATA_KEY, ruleId, ruleReason, GRACE_PRIOR_KEYS, STORED_OBJECT_ETAG_META_KEY,
// STORED_OBJECT_ANIMATED_META_KEY, SONG_CSAM_HOLD_KEY, KEPT_HIDE_MARKER). feed's TestServerOwnedMetadataKeysMatchNode pins it to that source.
var ServerOwnedMetadataKeys = map[string]bool{
	"blockPublishedAppId":                 true,
	"blockUploadedAppId":                  true,
	"blockGenerationSourceAppId":          true,
	"blockSharedUploadAppId":              true,
	"feedbackCapture":                     true,
	"judgeRating":                         true,
	"ruleId":                              true,
	"ruleReason":                          true,
	"accountDeletionPriorIngestion":       true,
	"accountDeletionPriorBlockedFor":      true,
	"accountDeletionPriorNeedsReview":     true,
	"accountDeletionPriorNsfwLevel":       true,
	"accountDeletionPriorNsfwLevelLocked": true,
	"storedEtag":                          true,
	"storedAnimated":                      true,
	"csamHold":                            true,
	"keptHide":                            true,
}

// cosmeticSidebarBackground is CosmeticType.SidebarBackground: getCosmeticsForUsers leaves it out.
const cosmeticSidebarBackground = "SidebarBackground"

// CommentAuthor is what getCosmeticsAndProfilePicturesForUsers (src/server/services/user.service.ts)
// adds to a comment's user, for one user: the commentv3 route's author.
type CommentAuthor struct {
	// picture is profilePictureCache.fetch's record for the user (imageForViewer applied), or nil: one
	// value for all the user's comments, as Node's lookup returns one object per user.
	picture any
	// cosmetics are the user's equipped cosmetics that have a record and are not a sidebar background,
	// in the cached order.
	cosmetics []commentCosmetic
}

type commentCosmetic struct {
	// data is the equipped entry's own `data` (superjson.Undefined when the entry has none); record is
	// the cosmetic's cached record. Both are one value for every comment that carries them, as Node's
	// are one object each.
	data   any
	record superjson.Object
}

// ProfilePicture is `profilePicture`.
func (a CommentAuthor) ProfilePicture() any { return a.picture }

// Cosmetics is `cosmetics`: `[{ data, cosmetic: { id, data, type, source, name } }]`, a new array of new
// entries on every call (the lookup builds them per call), each holding the shared `data` values. A
// key the record lacks is undefined, as Node's `cosmetic.<key>` is.
func (a CommentAuthor) Cosmetics() []any {
	out := make([]any, 0, len(a.cosmetics))
	for _, c := range a.cosmetics {
		cosmetic := make(superjson.Object, 0, 5)
		for _, k := range []string{"id", "data", "type", "source", "name"} {
			v, ok := c.record.Get(k)
			if !ok {
				v = superjson.Undefined{}
			}
			cosmetic = append(cosmetic, superjson.Field{Key: k, Val: v})
		}
		out = append(out, superjson.Object{{Key: "data", Val: c.data}, {Key: "cosmetic", Val: cosmetic}})
	}
	return out
}

// CommentAuthors is getCosmeticsAndProfilePicturesForUsers(ids) for the commentv3 route (the showcase
// hat aside: the route answers it), per user id: the profile picture (profilePictureCache.fetch:
// imageForViewer's metadata strip on the cached record) and the cosmetics (getCosmeticsForUsers:
// each equipped entry with its cosmetic record, those with no record or a sidebar background left
// out). A user with neither is absent from the map.
//
// The reads are the image pages': the profile-pictures and user-cosmetics caches in one pipeline, then
// the cosmetics records they name. A profile picture or cosmetic record the cache does not hold is read
// from the replica (profilePicturesFrom, cosmeticsFrom); a user-cosmetics miss falls back
// (`user-cosmetics-miss`): its lookup reads the primary.
func (s *Sources) CommentAuthors(ctx context.Context, ids []int) (map[int]CommentAuthor, error) {
	ids = Unique(ids)
	stage1 := NewBatch()
	pictures := s.Packed.Queue(stage1, KeyProfilePictures, ids, 0)
	userCosmetics := s.Packed.Queue(stage1, KeyUserCosmetics, ids, 0)
	stage1.Exec(ctx)
	pics, err := s.profilePicturesFrom(ctx, ids, pictures.Entries())
	if err != nil {
		return nil, err
	}
	ucGot := userCosmetics.Entries()
	if miss := Missing(ids, ucGot); len(miss) > 0 {
		return nil, fallback.Safef("user-cosmetics-miss", "%d ids", len(miss))
	}
	type equipped struct {
		cosmeticID int
		data       any
	}
	perUser := map[int][]equipped{}
	var cosmeticIDs []int
	for _, id := range ids {
		e := ucGot[id]
		if e.NotFound {
			continue
		}
		for _, item := range asList(ObjectField(e.Ordered(), "cosmetics")) {
			m, ok := item.(superjson.Object)
			if !ok {
				return nil, fallback.New("user-cosmetics-shape")
			}
			cid, ok := Int(ObjectField(m, "cosmeticId"))
			if !ok {
				return nil, fallback.New("user-cosmetics-shape")
			}
			data, has := m.Get("data")
			if !has {
				data = superjson.Undefined{}
			}
			perUser[id] = append(perUser[id], equipped{cosmeticID: cid, data: shared(data)})
			cosmeticIDs = append(cosmeticIDs, cid)
		}
	}
	records := map[int]superjson.Object{}
	if cosmeticIDs = Unique(cosmeticIDs); len(cosmeticIDs) > 0 {
		stage2 := NewBatch()
		read := s.Packed.Queue(stage2, KeyCosmetics, cosmeticIDs, ttlDay)
		stage2.Exec(ctx)
		if records, err = s.cosmeticsFrom(ctx, cosmeticIDs, read.Entries()); err != nil {
			return nil, err
		}
		// One `data` value per cosmetic, for every user who wears it (cosmeticCache.fetch returns one
		// object per id).
		for id, rec := range records {
			if d, ok := rec.Get("data"); ok {
				records[id] = withField(rec, "data", shared(d))
			}
		}
	}
	out := map[int]CommentAuthor{}
	for _, id := range ids {
		var a CommentAuthor
		has := false
		if p, ok := pics[id]; ok {
			a.picture, has = viewerPicture(p), true
		}
		for _, c := range perUser[id] {
			rec, ok := records[c.cosmeticID]
			if !ok {
				continue
			}
			if t, _ := rec.Get("type"); t == cosmeticSidebarBackground {
				continue
			}
			a.cosmetics = append(a.cosmetics, commentCosmetic{data: c.data, record: rec})
			has = true
		}
		if has {
			out[id] = a
		}
	}
	return out, nil
}

// viewerPicture is imageForViewer(picture, false) on a profile-pictures record: its metadata without
// any server-owned key (a new object, keys in their order), else as cached. The record has no
// needsReview or blockedFor key, so those rewrites never apply.
func viewerPicture(p superjson.Object) superjson.Object {
	md, ok := p.Get("metadata")
	obj, isObj := md.(superjson.Object)
	if !ok || !isObj {
		return p
	}
	strip := false
	for _, f := range obj {
		if ServerOwnedMetadataKeys[f.Key] {
			strip = true
			break
		}
	}
	if !strip {
		return p
	}
	kept := make(superjson.Object, 0, len(obj))
	for _, f := range obj {
		if !ServerOwnedMetadataKeys[f.Key] {
			kept = append(kept, f)
		}
	}
	return withField(p, "metadata", shared(kept))
}

// withField is o with k's value replaced (a copy: a cached record is shared by every caller).
func withField(o superjson.Object, k string, v any) superjson.Object {
	out := make(superjson.Object, len(o))
	copy(out, o)
	for i := range out {
		if out[i].Key == k {
			out[i].Val = v
		}
	}
	return out
}

// shared gives an empty object or array an identity of its own, for a value Node shares between
// several places in one answer: the devalue writer tells instances apart by their backing array
// (internal/devalue), and an empty slice has none, so it would be written as a new value at each place.
func shared(v any) any {
	switch t := v.(type) {
	case superjson.Object:
		if len(t) == 0 {
			return make(superjson.Object, 0, 1)
		}
	case []any:
		if len(t) == 0 {
			return make([]any, 0, 1)
		}
	}
	return v
}
