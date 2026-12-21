package feed

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"

	"github.com/redis/go-redis/v9"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// GallerySettings is the cached `model:gallery-settings:<modelId>` value (getGallerySettingsByModelId),
// the fields this procedure reads.
type GallerySettings struct {
	Level       *int             `json:"level"`
	SfwHeld     *bool            `json:"sfwHeld"`
	PinnedPosts map[string][]int `json:"pinnedPosts"`
	// HiddenImages are the image ids each version hides from its gallery (the owner's hidden view,
	// Input.Hidden, lists them).
	HiddenImages map[string][]int `json:"hiddenImages"`
	// HiddenPosts are the post ids each version hides from its gallery, kept as posts so the public
	// settings never list an image the viewer may not see.
	HiddenPosts map[string][]int `json:"hiddenPosts"`
}

// GalleryStore reads what the model-gallery gates need.
type GalleryStore struct {
	Cache  redis.UniversalClient // cache cluster: the gallery-settings keys
	Prefix string
	DB     Querier // read replica
}

// Settings returns a model's gallery settings, nil for "none". A key that Node would rebuild (absent,
// or built before the SFW hold) falls back: the rebuild reads the model and the creator's hidden users.
func (g *GalleryStore) Settings(ctx context.Context, modelID int) (*GallerySettings, error) {
	raw, err := g.Cache.Get(ctx, hydrate.GallerySettingsKey(g.Prefix, modelID)).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, fallback.New("gallery-settings-miss")
	}
	if err != nil {
		return nil, fallback.Wrap("gallery-settings-read-failed", err)
	}
	return ParseGallerySettings(raw)
}

// SettingsMany is Settings for several models in one pipelined round trip (getShowcaseHeldLevels'
// mGet). The first model whose key Node would rebuild falls back, as Settings does.
func (g *GalleryStore) SettingsMany(ctx context.Context, modelIDs []int) (map[int]*GallerySettings, error) {
	out, missing, err := g.settingsRead(ctx, modelIDs)
	if err != nil {
		return nil, err
	}
	if len(missing) > 0 {
		return nil, fallback.New("gallery-settings-miss")
	}
	return out, nil
}

// settingsRead is SettingsMany's read, with the models whose key is absent listed in missing (in
// modelIDs' order) rather than falling back; every other key Node would rebuild still falls back.
func (g *GalleryStore) settingsRead(ctx context.Context, modelIDs []int) (map[int]*GallerySettings, []int, error) {
	out := make(map[int]*GallerySettings, len(modelIDs))
	if len(modelIDs) == 0 {
		return out, nil, nil
	}
	cmds := make([]*redis.StringCmd, len(modelIDs))
	_, _ = g.Cache.Pipelined(ctx, func(p redis.Pipeliner) error {
		for i, id := range modelIDs {
			cmds[i] = p.Get(ctx, hydrate.GallerySettingsKey(g.Prefix, id))
		}
		return nil
	})
	var missing []int
	for i, cmd := range cmds {
		raw, err := cmd.Bytes()
		if errors.Is(err, redis.Nil) {
			missing = append(missing, modelIDs[i])
			continue
		}
		if err != nil {
			return nil, nil, fallback.Wrap("gallery-settings-read-failed", err)
		}
		s, err := ParseGallerySettings(raw)
		if err != nil {
			return nil, nil, err
		}
		out[modelIDs[i]] = s
	}
	return out, missing, nil
}

// GalleryHoldSource computes the hold of the models whose gallery-settings key is absent
// (*hydrate.Sources: GalleryHolds).
type GalleryHoldSource interface {
	GalleryHolds(ctx context.Context, modelIDs []int) (map[int]hydrate.GalleryHold, error)
}

// holdComputingGallery is the gallery the hold gates read with a gallery-settings miss served
// (image.getInfinite's InfinitePorts.GallerySettingsMiss, GET /api/v1/images'
// FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS): its SettingsMany answers an absent key from the
// model's own row via GalleryHoldSource (which, with gallery-settings write-back on, also writes the
// whole entry Node would), as getShowcaseHeldLevels' getGallerySettingsByModelId rebuild does,
// keeping only `sfwHeld` and `level`. A model with no row is no settings (nil), as Node's null. Every
// other read is the store's.
type holdComputingGallery struct {
	*GalleryStore
	holds GalleryHoldSource
}

// HoldComputingGallery is store with an absent gallery-settings key's hold computed by holds
// (holdComputingGallery), for GET /api/v1/images' hold gates with
// FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS on; nil holds is the store itself (the miss falls
// back).
func HoldComputingGallery(store *GalleryStore, holds GalleryHoldSource) V1Gallery {
	if holds == nil {
		return store
	}
	return holdComputingGallery{GalleryStore: store, holds: holds}
}

func (g holdComputingGallery) SettingsMany(ctx context.Context, modelIDs []int) (map[int]*GallerySettings, error) {
	out, missing, err := g.settingsRead(ctx, modelIDs)
	if err != nil || len(missing) == 0 {
		return out, err
	}
	holds, err := g.holds.GalleryHolds(ctx, missing)
	if err != nil {
		return nil, err
	}
	for _, id := range missing {
		h, found := holds[id]
		if !found {
			out[id] = nil
			continue
		}
		held, level := h.Held, h.Level
		s := &GallerySettings{SfwHeld: &held}
		if held {
			s.Level = &level
		}
		out[id] = s
	}
	return out, nil
}

// ParseGallerySettings applies getGallerySettingsByModelId's reading of a cached value.
func ParseGallerySettings(raw []byte) (*GallerySettings, error) {
	if string(raw) == "null" {
		return nil, fallback.New("gallery-settings-stale")
	}
	var probe map[string]json.RawMessage
	if err := json.Unmarshal(raw, &probe); err != nil {
		return nil, fallback.New("gallery-settings-stale")
	}
	if _, ok := probe["none"]; ok {
		return nil, nil
	}
	var s GallerySettings
	if err := json.Unmarshal(raw, &s); err != nil || s.SfwHeld == nil {
		return nil, fallback.New("gallery-settings-stale")
	}
	return &s, nil
}

// HeldLevel is the settings' contribution to getHeldGalleryLevel: their level when the model is held.
func (s *GallerySettings) HeldLevel() (int, bool) {
	if s == nil || s.SfwHeld == nil || !*s.SfwHeld {
		return 0, false
	}
	level := browsing.AllLevels
	if s.Level != nil {
		level = *s.Level
	}
	return level, true
}

// PinnedFor returns the pinned post ids of a version.
func (s *GallerySettings) PinnedFor(versionID int) []int {
	if s == nil || versionID == 0 {
		return nil
	}
	return s.PinnedPosts[strconv.Itoa(versionID)]
}

// HiddenFor returns the image ids a version hides from its gallery (`hiddenImages[modelVersionId] ??
// []`): none without settings or a version.
//
// Here the hidden lists feed the owner's hidden view (posts.go). The same lists are read in Node by
// passesGalleryRules (version-showcase.service.ts, per image), galleryPromotionRefusal
// (shared/utils/promotion.ts, any hidden image refuses the post) and notifyNewlyPinnedPosts
// (model-gallery-pin-notify.service.ts, notifies if any image is visible). A change to what counts as
// hidden likely belongs in each.
func (s *GallerySettings) HiddenFor(versionID int) []int {
	if s == nil || versionID == 0 {
		return nil
	}
	return s.HiddenImages[strconv.Itoa(versionID)]
}

// HiddenImagesFromRow is a gallery-settings miss's hidden images for one version, read off the model
// row on the replica as getGallerySettingsByModelId's rebuild carries them (`hiddenImages` as stored):
// none for an absent model or settings. A failed read, or a stored value that is not a list of
// integers, is `gallery-settings-miss-failed`.
func (g *GalleryStore) HiddenImagesFromRow(ctx context.Context, modelID, versionID int) ([]int, error) {
	rows, err := g.DB.Query(ctx, `SELECT "gallerySettings"->'hiddenImages'->($2::text) FROM "Model" WHERE id = $1`,
		modelID, strconv.Itoa(versionID))
	if err != nil {
		return nil, fallback.Wrap("gallery-settings-miss-failed", err)
	}
	defer rows.Close()
	var raw []byte
	if rows.Next() {
		if err := rows.Scan(&raw); err != nil {
			return nil, fallback.Wrap("gallery-settings-miss-failed", err)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fallback.Wrap("gallery-settings-miss-failed", err)
	}
	var ids []int
	if raw != nil {
		if err := json.Unmarshal(raw, &ids); err != nil {
			return nil, fallback.Wrap("gallery-settings-miss-failed", err)
		}
	}
	return ids, nil
}

// HiddenPostsFor returns the post ids a version hides from its gallery: none without settings or a
// version.
func (s *GallerySettings) HiddenPostsFor(versionID int) []int {
	if s == nil || versionID == 0 {
		return nil
	}
	return s.HiddenPosts[strconv.Itoa(versionID)]
}

// PostImageIDs returns the ids of every image in postIDs, whatever their state: the page query that
// takes them applies the viewer's own visibility.
func (g *GalleryStore) PostImageIDs(ctx context.Context, postIDs []int) ([]int, error) {
	if len(postIDs) == 0 {
		return nil, nil
	}
	rows, err := g.DB.Query(ctx, `SELECT id FROM "Image" WHERE "postId" = ANY($1)`, postIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []int
	for rows.Next() {
		var id int
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// ModelOwner returns a model's owner (`dbRead.model.findUnique({ where: { id }, select: { userId } })`
// on the replica); found is false when no model has the id.
func (g *GalleryStore) ModelOwner(ctx context.Context, modelID int) (owner int, found bool, err error) {
	rows, err := g.DB.Query(ctx, `SELECT "userId" FROM "Model" WHERE id = $1`, modelID)
	if err != nil {
		return 0, false, err
	}
	defer rows.Close()
	if rows.Next() {
		if err := rows.Scan(&owner); err != nil {
			return 0, false, err
		}
		found = true
	}
	return owner, found, rows.Err()
}

// VersionModel returns a version's model id, or 0 when the version does not exist.
func (g *GalleryStore) VersionModel(ctx context.Context, versionID int) (int, error) {
	rows, err := g.DB.Query(ctx, `SELECT "modelId" FROM "ModelVersion" WHERE id = $1`, versionID)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	modelID := 0
	if rows.Next() {
		if err := rows.Scan(&modelID); err != nil {
			return 0, err
		}
	}
	return modelID, rows.Err()
}

// WithheldPosts is getWithheldPostIds: of the named posts, those on a taken-down model the viewer does
// not own, or on an owner-only model the viewer neither owns nor wrote the post for
// (canViewPostOnModel). A post the replica does not have yet is withheld too. A viewerID <= 0 owns
// nothing.
func (g *GalleryStore) WithheldPosts(ctx context.Context, postIDs []int, viewerID int) (map[int]bool, error) {
	withheld := make(map[int]bool, len(postIDs))
	for _, id := range hydrate.Unique(postIDs) {
		withheld[id] = true
	}
	if len(withheld) == 0 {
		return withheld, nil
	}
	rows, err := g.DB.Query(ctx, `SELECT p.id, p."userId", m."userId", m.mode::text, m.poi
		FROM "Post" p
		LEFT JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
		LEFT JOIN "Model" m ON m.id = mv."modelId"
		WHERE p.id = ANY($1::int[])`, postIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	signedIn := viewerID > 0
	for rows.Next() {
		var postID, authorID int
		var ownerID *int
		var mode *string
		var poi *bool
		if err := rows.Scan(&postID, &authorID, &ownerID, &mode, &poi); err != nil {
			return nil, err
		}
		takenDown := ownerID != nil && mode != nil && *mode == "TakenDown" && *ownerID != viewerID
		hidden := ownerID != nil && poi != nil && *poi && (!signedIn || (*ownerID != viewerID && authorID != viewerID))
		if !takenDown && !hidden {
			delete(withheld, postID)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return withheld, nil
}

// Withheld is isModelGalleryWithheld for resolved model ids: a taken-down or owner-only model
// (canViewPoiModel) the viewer does not own. A viewerID <= 0 owns nothing.
func (g *GalleryStore) Withheld(ctx context.Context, modelIDs []int, viewerID int) (bool, error) {
	if len(modelIDs) == 0 {
		return false, nil
	}
	rows, err := g.DB.Query(ctx, `SELECT "userId", mode::text, poi FROM "Model" WHERE id = ANY($1::int[])`, modelIDs)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var userID int
		var mode *string
		var poi bool
		if err := rows.Scan(&userID, &mode, &poi); err != nil {
			return false, err
		}
		if mode != nil && *mode == "TakenDown" && userID != viewerID {
			return true, nil
		}
		if poi && (viewerID <= 0 || userID != viewerID) {
			return true, nil
		}
	}
	return false, rows.Err()
}

// ModelOwners is getHeldLevelsByPost's owner read (`dbRead.model.findMany({ where: { id: { in } },
// select: { id, userId } })`): each existing model's owner.
func (g *GalleryStore) ModelOwners(ctx context.Context, modelIDs []int) (map[int]int, error) {
	out := make(map[int]int, len(modelIDs))
	if len(modelIDs) == 0 {
		return out, nil
	}
	rows, err := g.DB.Query(ctx, `SELECT id, "userId" FROM "Model" WHERE id = ANY($1::int[])`, modelIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, userID int
		if err := rows.Scan(&id, &userID); err != nil {
			return nil, err
		}
		out[id] = userID
	}
	return out, rows.Err()
}

// SystemUserPostOnVersion is getAllImages' hasSystemPosts read (`dbRead.post.findFirst({ where: {
// userId: -1, modelVersionId }, select: { id } })`): whether the system user has a post on the version.
func (g *GalleryStore) SystemUserPostOnVersion(ctx context.Context, versionID int) (bool, error) {
	rows, err := g.DB.Query(ctx, `SELECT id FROM "Post" WHERE "userId" = -1 AND "modelVersionId" = $1 LIMIT 1`, versionID)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	found := rows.Next()
	return found, rows.Err()
}

// Reviews is the handler's resourceReview.findMany: the post creators' visible reviews of this model
// (or version), best rating first. Returned per user id: the FIRST row in that order, as `find` picks.
func (g *GalleryStore) Reviews(ctx context.Context, userIDs []int, modelID, versionID, viewerID int) (map[int]Review, error) {
	out := map[int]Review{}
	if len(userIDs) == 0 {
		return out, nil
	}
	args := []any{userIDs}
	where := `rr."userId" = ANY($1::int[])`
	if modelID != 0 {
		args = append(args, modelID)
		where += ` AND rr."modelId" = $` + strconv.Itoa(len(args))
	}
	if versionID != 0 {
		args = append(args, versionID)
		where += ` AND rr."modelVersionId" = $` + strconv.Itoa(len(args))
	}
	// visibleReviewWhere: no post, or a published post, or the viewer's own.
	vis := `rr."postId" IS NULL OR EXISTS (SELECT 1 FROM "Post" p WHERE p.id = rr."postId" AND p."publishedAt" <= now())`
	if viewerID != 0 {
		args = append(args, viewerID)
		vis += ` OR rr."userId" = $` + strconv.Itoa(len(args))
	}
	rows, err := g.DB.Query(ctx, `SELECT rr."userId", rr.rating, rr.details, rr.id, rr.recommended
		FROM "ResourceReview" rr WHERE `+where+` AND (`+vis+`) ORDER BY rr.rating DESC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var r Review
		var userID int
		if err := rows.Scan(&userID, &r.Rating, &r.Details, &r.ID, &r.Recommended); err != nil {
			return nil, err
		}
		if _, seen := out[userID]; !seen {
			out[userID] = r
		}
	}
	return out, rows.Err()
}

// Review is the wire review `{rating, details, recommended, id}`.
type Review struct {
	Rating      int
	Details     *string
	Recommended bool
	ID          int
}
