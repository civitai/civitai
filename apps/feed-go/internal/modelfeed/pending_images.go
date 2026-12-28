package modelfeed

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// PendingTags reads tagIdsForImagesCache for a pending request's images (implemented by
// *hydrate.Sources' ImageTagIDs).
type PendingTags interface {
	ImageTagIDs(ctx context.Context, imageIDs []int) (map[int]any, error)
}

// pendingImagesPerVersion is the pending read's imagesPerVersion (20).
const pendingImagesPerVersion = 20

// ownerHiddenReviews is OWNER_HIDDEN_REVIEWS (packages/civitai-shared/src/owner-hidden-reviews.ts).
var ownerHiddenReviews = []string{"csam", "minor"}

// csamReviewFlag is CSAM_REVIEW_FLAG (packages/civitai-shared/src/image-review-types.ts).
const csamReviewFlag = "csam"

// pendingImageQuery is getImagesForModelVersion (src/server/services/image.service.ts:5000) as
// getModelsWithImagesAndModelVersions calls it for a `pending` request (model.service.ts:2065-2071):
// `{ modelVersionIds, imagesPerVersion: 20, pending: input.pending, browsingLevel:
// input.browsingLevel, user, include: excludedTagIds ? ['tags'] : undefined }`. No excluded tag,
// image or user ids, no poi or minor exclusion, no meta column.
type pendingImageQuery struct {
	VersionIDs []int
	// ViewerID is the session user (0 = signed out), IsModerator their moderator flag.
	ViewerID    int
	IsModerator bool
	// Level is the request's resolved browsingLevel (getModelsInfiniteHandler's input.browsingLevel).
	Level int
	// Held is Config.ServePendingHeld: the read applies the review-hold rule civitai#11443 gave it.
	Held bool
	// OwnerSeesHeld is `ownerSeesHeld: !!heldViewer` (isSessionOrFullUserKey): a viewer on a session or
	// a full-scope key, never a key user. Read only with Held.
	OwnerSeesHeld bool
}

// ReasonPendingHeld is the hand-back of a `pending` page whose image read the review-hold rule
// changes, with Config.HandBackPendingHeld on and Config.ServePendingHeld off.
const ReasonPendingHeld = "model-getall-pending-held"

// The branches of the read's level and review clauses (`if (pending && (isModerator || userId) &&
// browsingLevel)`, then `if (isModerator)`).
const (
	pendingReviewed = iota
	pendingModerator
	pendingViewer
)

// branch is the read's branch, at its selectable level (`if (browsingLevel) browsingLevel =
// onlySelectableLevels(browsingLevel)`; 0 when it has none).
func (q pendingImageQuery) branch() (int, int) {
	level := q.Level
	if level != 0 {
		level = browsing.OnlySelectable(level)
	}
	switch {
	case q.IsModerator && level != 0:
		return pendingModerator, level
	case q.ViewerID != 0 && level != 0:
		return pendingViewer, level
	}
	return pendingReviewed, level
}

// heldDiffers is whether the review-hold rule (Held) changes this read's statement: a moderator's read
// (the rule adds its hold clause, with or without the owner's view), and a signed-in viewer's read
// with the owner's view (the carve-out of notHeldForReviewSql). The reviewed branch and a key user's
// read are the same statement either way.
func (q pendingImageQuery) heldDiffers() bool {
	switch b, _ := q.branch(); b {
	case pendingModerator:
		return true
	case pendingViewer:
		return q.OwnerSeesHeld && q.ViewerID > 0
	}
	return false
}

// notHeldForReviewSQL is notHeldForReviewSql(ownerID, { moderatorHoldsVisible })
// (src/server/common/image-visibility.ts): not under an owner-hidden hold, or (moderatorHoldsVisible)
// under any hold but csam, or uploaded by ownerID (isUploaderId: a positive id only) and not held for
// csam review (ownerSeesOwnHoldSql, the flag inlined), bound in that order.
func notHeldForReviewSQL(ownerID int, moderatorHoldsVisible bool, bind func(any) string) string {
	s := `(i."needsReview" IS NULL OR i."needsReview" NOT IN (` + bind(ownerHiddenReviews[0]) + `,` + bind(ownerHiddenReviews[1]) + `)`
	if moderatorHoldsVisible {
		s += ` OR i."needsReview" <> ` + bind(csamReviewFlag)
	}
	if ownerID > 0 {
		s += ` OR (i."userId" = ` + bind(ownerID) + ` AND i."needsReview" IS DISTINCT FROM '` + csamReviewFlag + `')`
	}
	return s + `)`
}

// build is the statement: Node's imageWhere clauses in the order it pushes them, then
// imageNotRestrictedSql; values bound as Node binds them (the version list as one int[] where Node
// binds ARRAY[$1, …]), the constants inlined; the json columns read as text.
func (q pendingImageQuery) build() (string, []any) {
	args := []any{q.VersionIDs}
	bind := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	and := []string{`p."publishedAt" IS NOT NULL`, `i."tosViolation" = FALSE`}
	// blockedMediaListConditions({ userId, isModerator }).
	and = append(and, hydrate.BlockedMediaListSQL(q.ViewerID, q.IsModerator, bind)...)
	// The owner whose own held images the rule lifts the hold for (`ownerSeesHeld ? userId :
	// undefined`): nobody without Held, as before civitai#11443.
	heldOwner := 0
	if q.Held && q.OwnerSeesHeld {
		heldOwner = q.ViewerID
	}
	// `if (pending && (isModerator || userId) && browsingLevel)`: a moderator, else a signed-in viewer.
	branch, level := q.branch()
	switch branch {
	case pendingModerator:
		and = append(and, `((i."nsfwLevel" & `+bind(level)+`) != 0 OR i."nsfwLevel" = 0)`)
		if q.Held {
			// notHeldForReviewSql(ownerSeesHeld ? userId : undefined, { moderatorHoldsVisible:
			// asModerator }), asModerator being `!!heldViewer && !!user?.isModerator`.
			and = append(and, notHeldForReviewSQL(heldOwner, q.OwnerSeesHeld, bind))
		}
	case pendingViewer:
		// pendingOthersImageConditions(userId, { ownerSeesHeld }) (src/server/common/
		// image-visibility.ts): each interpolation of userId is its own bound value, as Prisma binds
		// them.
		own := func() string { return `i."userId" = ` + bind(q.ViewerID) }
		and = append(and,
			`(i."needsReview" IS NULL OR `+own()+`)`,
			`(i."acceptableMinor" = FALSE OR `+own()+`)`,
			`(`+own()+` OR i."nsfwLevel" = 0 OR `+hydrate.ImageReviewedSQL("i")+`)`,
			notHeldForReviewSQL(heldOwner, false, bind),
		)
		// pendingLevelImageSql(userId, browsingLevel) (image-visibility.ts:471).
		lv := bind(level)
		and = append(and, `((i."nsfwLevel" & `+lv+`) != 0 OR (i."nsfwLevel" = 0 AND `+own()+`))`)
	default:
		// reviewedGalleryImageConditions(browsingLevel || allBrowsingLevelsFlag)
		// (src/server/services/image-visibility.service.ts:34).
		if level == 0 {
			level = browsing.AllLevels
		}
		and = append(and, `i."needsReview" IS NULL AND i."acceptableMinor" = FALSE`,
			`(i."nsfwLevel" & `+bind(level)+`) != 0`,
			hydrate.ImageReviewedSQL("i"))
	}
	// minorMatureImageVisibleSql({ userId, isModerator }).
	and = append(and, hydrate.MinorMatureImageVisibleSQL("i", q.ViewerID, q.IsModerator, bind))
	// getImagesForModelVersion with no user holds no song.
	if q.ViewerID == 0 {
		and = append(and, `i."type" != 'audio'`)
	}
	// imageNotRestrictedSql({ viewerId: userId }): the uploader carve-out for a positive id only.
	notRestricted := `((i."nsfwLevel" & ` + strconv.Itoa(browsing.NSFWLevels) + `) = 0 OR NOT i."modelRestricted"`
	if q.ViewerID > 0 {
		notRestricted += ` OR i."userId" = ` + bind(q.ViewerID)
	}
	notRestricted += `)`
	sql := `WITH targets AS (
  SELECT i.id, full_mv.id::int AS "modelVersionId"
  FROM unnest($1::int[]) AS full_mv(id)
  CROSS JOIN LATERAL (
    SELECT i.id
    FROM "Image" i
    JOIN "Post" p ON p.id = i."postId"
    JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE (p."userId" = m."userId" OR m."userId" = -1)
      AND p."modelVersionId" = full_mv.id
      AND ` + strings.Join(and, "\n      AND ") + `
      AND ` + notRestricted + `
    ORDER BY i."postId", i.index, i.id
    LIMIT ` + bind(pendingImagesPerVersion) + `
  ) i
)
SELECT
  i.id,
  i."userId",
  i.name,
  i.url,
  i."nsfwLevel",
  i.width,
  i.height,
  i.hash,
  i.type::text AS type,
  i.metadata::text AS metadata,
  i.minor,
  i.poi,
  t."modelVersionId",
  p."availability"::text AS availability,
  (
    CASE
      WHEN i.meta IS NULL OR jsonb_typeof(i.meta) = 'null' OR i."hideMeta" THEN FALSE
      ELSE TRUE
    END
  ) AS "hasMeta",
  (
    CASE
      WHEN i.meta IS NOT NULL AND jsonb_typeof(i.meta) != 'null' AND NOT i."hideMeta"
        AND i.meta->>'prompt' IS NOT NULL
      THEN TRUE
      ELSE FALSE
    END
  ) AS "hasPositivePrompt",
  ` + hydrate.ImageOnSiteSQL + ` AS "onSite",
  (i."meta"->'extra'->'remixOfId')::text AS "remixOfId"
FROM targets t
JOIN "Image" i ON i.id = t.id
JOIN "Post" p ON p.id = i."postId"
ORDER BY i."postId", i."index", i.id`
	return sql, args
}

// pendingImages is the pending read: each version's images, in the query's order (post, index, id),
// each a record holding the columns in SELECT order (the member order Node's row objects have, the
// same as the version-images cache's records), its values as the Node row holds them (integers as
// numbers, the json columns decoded, SQL NULL as null). With tags (Node's `include: ['tags']`, read
// when the resolved excludedTagIds is set), each image then gets `tags` last: its tag ids from
// tagIdsForImagesCache, or undefined for an image the cache holds none for (`image.tags =
// tagIdsVar?.[image.id]?.tags`).
func pendingImages(ctx context.Context, d *Deps, q pendingImageQuery, tags bool) (map[int][]superjson.Object, error) {
	out := map[int][]superjson.Object{}
	if len(q.VersionIDs) == 0 {
		return out, nil
	}
	sql, args := q.build()
	rows, err := d.DB.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var imageIDs []int
	var all []superjson.Object
	for rows.Next() {
		var (
			id, userID, nsfwLevel, versionID         int
			width, height                            *int
			name, hash, metadata, remixOf            *string
			url, typ, availability                   string
			minor, poi, hasMeta, hasPositive, onSite bool
		)
		if err := rows.Scan(&id, &userID, &name, &url, &nsfwLevel, &width, &height, &hash, &typ, &metadata,
			&minor, &poi, &versionID, &availability, &hasMeta, &hasPositive, &onSite, &remixOf); err != nil {
			return nil, err
		}
		meta, err := jsonValue(metadata)
		if err != nil {
			return nil, fmt.Errorf("pending images: metadata: %w", err)
		}
		remix, err := jsonValue(remixOf)
		if err != nil {
			return nil, fmt.Errorf("pending images: remixOfId: %w", err)
		}
		rec := jspack.O("id", int64(id), "userId", int64(userID), "name", strOrNil(name), "url", url,
			"nsfwLevel", int64(nsfwLevel), "width", intOrNil(width), "height", intOrNil(height), "hash", strOrNil(hash),
			"type", typ, "metadata", meta, "minor", minor, "poi", poi, "modelVersionId", int64(versionID),
			"availability", availability, "hasMeta", hasMeta, "hasPositivePrompt", hasPositive, "onSite", onSite,
			"remixOfId", remix)
		// Through the cache codec, so the record is the one a cached read of the same row holds.
		v, err := hydrate.UnpackOrdered(jspack.Pack(rec))
		if err != nil {
			return nil, fmt.Errorf("pending images: %w", err)
		}
		img, ok := v.(superjson.Object)
		if !ok {
			return nil, fmt.Errorf("pending images: record %T", v)
		}
		all = append(all, img)
		imageIDs = append(imageIDs, id)
		out[versionID] = append(out[versionID], img)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if !tags || len(all) == 0 {
		return out, nil
	}
	if d.PendingTags == nil {
		return nil, fallback.New("pending-tags-unconfigured")
	}
	tagIDs, err := d.PendingTags.ImageTagIDs(ctx, imageIDs)
	if err != nil {
		return nil, err
	}
	for vid, list := range out {
		for i, img := range list {
			iid, _ := hydrate.Int(recField(img, "id"))
			if t, ok := tagIDs[iid]; ok {
				img.Set("tags", t)
			} else {
				img.Set("tags", superjson.Undefined{})
			}
			list[i] = img
		}
		out[vid] = list
	}
	return out, nil
}

// jsonValue is a json column read as text, decoded (JSON.parse of Prisma's value); SQL NULL is null.
func jsonValue(p *string) (any, error) {
	if p == nil {
		return nil, nil
	}
	return jspack.FromJSON(*p)
}

func strOrNil(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}

func intOrNil(p *int) any {
	if p == nil {
		return nil
	}
	return int64(*p)
}
