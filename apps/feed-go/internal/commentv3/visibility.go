package commentv3

import (
	"context"
	"fmt"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// The section visibility commentSurfaces applies on a read (src/server/services/commentv3/
// surfaces.ts), for a signed-in session that is not a moderator: on such a request
// assertSectionReadable passes `ownerSeesHeld: true` (isSessionOrFullUserKey), and
// ownerOrModeratorViewer(ctx) is the session's user.

// imageVisibleText is the statement assertImageVisibleToViewer (src/server/services/
// image-visibility.service.ts) sends for `{ id, userId, isModerator: false, ownerSeesHeld: true,
// music }`, as Kysely compiles it, without the songs clause and the trailing whitespace: Node's own
// text, written down from the running code (testdata/golden/comment-section-route holds it, the music
// flag on and off, and src/server/__tests__/feed-go-comment-section-route.test.ts recomputes it).
// imageVisibilityConditions' fragments: the report-listed rule, the review hold, the post gates
// (published, the viewer's own, a postless image's article or bounty), Private posts, the poi-model
// rule, the Blocked and unrated levels, acceptable minors, the review hold again (notHeldForReviewSql,
// the owner sees their own held image unless it is held for csam review), the minor-mature rule, blockedFor (the owner keeps a blocked
// row), the base-model restriction and the service-deal copies.
const imageVisibleText = `
    SELECT i.id, i."userId", i."nsfwLevel", i."postId", i.ingestion::text AS ingestion,
      i."blockedFor", NULL::boolean AS "visibleSignedOut"
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = $1 AND (NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id) OR i."userId" = $2) AND (i."needsReview" IS NULL AND (
    "i"."ingestion" = $3::"ImageIngestionStatus"
    OR (
      "i"."nsfwLevelLocked" = TRUE
      AND "i"."ingestion" NOT IN ($4::"ImageIngestionStatus",$5::"ImageIngestionStatus")
      AND NOT (
        "i"."ingestion" = $6::"ImageIngestionStatus"
        AND (
          COALESCE("i"."metadata"->>'nsfwLevelReason', '') = $7
          OR (
  COALESCE("i"."scanJobs"->'error'->>'failureClass', '') = $8
  OR COALESCE("i"."scanJobs"->'lastFailure'->>'failureClass', '') = $9
  OR COALESCE("i"."scanJobs"->'permanentFailure' = 'true'::jsonb, FALSE)
)
        )
      )
    )
  ) OR i."userId" = $10) AND (
      p."publishedAt" < now()
      OR p."userId" = $11
      
      OR (i."postId" IS NULL AND i."userId" = $12)
      OR (i."postId" IS NULL AND EXISTS (
        SELECT 1 FROM "Article" a
        WHERE (a."coverId" = i.id OR a."bannerId" = i.id)
          AND a.status = 'Published'
          AND a."publishedAt" IS NOT NULL
          AND a.ingestion = 'Scanned'
          AND (a.availability != 'Private' OR a."userId" = $13)
      ))
      OR (i."postId" IS NULL AND (
        EXISTS (
          SELECT 1 FROM "ImageConnection" ic
          JOIN "Bounty" b ON b.id = ic."entityId"
          WHERE ic."imageId" = i.id
            AND ic."entityType" = 'Bounty'
            AND (b.availability != 'Private' OR b."userId" = $14)
        )
        OR EXISTS (
          SELECT 1 FROM "ImageConnection" ic
          JOIN "BountyEntry" be ON be.id = ic."entityId"
          JOIN "Bounty" b ON b.id = be."bountyId"
          WHERE ic."imageId" = i.id
            AND ic."entityType" = 'BountyEntry'
            AND (b.availability != 'Private' OR b."userId" = $15)
        )
      ))
      
    ) AND (i."postId" IS NULL OR p."availability" != 'Private' OR p."userId" = $16) AND ("p"."userId" = $17 OR NOT EXISTS (
    SELECT 1 FROM "ModelVersion" pmv
    JOIN "Model" pm ON pm.id = pmv."modelId"
    WHERE pmv.id = "p"."modelVersionId" AND NOT ("pm".poi IS NOT TRUE OR "pm"."userId" = $18)
  )) AND (i."nsfwLevel" != $19 OR i."userId" = $20) AND (i."nsfwLevel" != 0 OR i."userId" = $21) AND (i."acceptableMinor" = FALSE OR i."userId" = $22) AND (i."needsReview" IS NULL OR i."needsReview" NOT IN ($23,$24) OR (i."userId" = $25 AND i."needsReview" IS DISTINCT FROM 'csam')) AND (NOT ((COALESCE(i."minor", FALSE)) AND (i."nsfwLevel" IS NULL OR i."nsfwLevel" = 0 OR i."nsfwLevel" >= $26)) OR i."userId" = $27) AND (i."blockedFor" IS NULL OR i."userId" = $28) AND ((i."nsfwLevel" & $29) = 0 OR NOT i."modelRestricted" OR i."userId" = $30) AND NOT ((EXISTS (SELECT 1 FROM "ServiceDealFileEntry" d WHERE d."imageId" = "i"."id") OR EXISTS (SELECT 1 FROM "ServiceDealFile" d WHERE d."imageId" = "i"."id") OR EXISTS (SELECT 1 FROM "Image" si WHERE si.id = "i"."id" AND (EXISTS (SELECT 1 FROM "ServiceDealFileEntry" d WHERE d."scanKey" = si.url) OR EXISTS (SELECT 1 FROM "ServiceDealFile" d WHERE d."scanKey" = si.url)))) OR EXISTS (SELECT 1 FROM "ServiceDealReviewImage" ri WHERE ri."imageId" = "i"."id"))`

// imageVisibleSignedOutText is the statement assertImageVisibleToViewer sends for `{ id, userId:
// undefined, isModerator: false, ownerSeesHeld: false, music }`, as Kysely compiles it, without the songs
// clause and the trailing whitespace: what getImageGenerationData sends for a viewer who reads with
// neither the owner's nor the moderator's view (ownerOrModeratorViewer(ctx) undefined: an API key that
// is not a full-scope personal key). imageVisibilityConditions takes each viewer fragment's signed-out
// shape (no report-listed, review-hold, acceptable-minor, minor-mature, blockedFor or base-model
// owner exception; the poi rule without a viewer), and every `userId` it still binds is undefined, sent
// as NULL (nil here), as pg sends an undefined parameter. Node's own text: the generation-data golden
// holds it and src/server/services/__tests__/generation-data.feed-go-golden.test.ts recomputes it.
const imageVisibleSignedOutText = `
    SELECT i.id, i."userId", i."nsfwLevel", i."postId", i.ingestion::text AS ingestion,
      i."blockedFor", NULL::boolean AS "visibleSignedOut"
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = $1 AND (NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id)) AND (i."needsReview" IS NULL AND (
    "i"."ingestion" = $2::"ImageIngestionStatus"
    OR (
      "i"."nsfwLevelLocked" = TRUE
      AND "i"."ingestion" NOT IN ($3::"ImageIngestionStatus",$4::"ImageIngestionStatus")
      AND NOT (
        "i"."ingestion" = $5::"ImageIngestionStatus"
        AND (
          COALESCE("i"."metadata"->>'nsfwLevelReason', '') = $6
          OR (
  COALESCE("i"."scanJobs"->'error'->>'failureClass', '') = $7
  OR COALESCE("i"."scanJobs"->'lastFailure'->>'failureClass', '') = $8
  OR COALESCE("i"."scanJobs"->'permanentFailure' = 'true'::jsonb, FALSE)
)
        )
      )
    )
  ) OR i."userId" = $9) AND (
      p."publishedAt" < now()
      OR p."userId" = $10
      
      OR (i."postId" IS NULL AND i."userId" = $11)
      OR (i."postId" IS NULL AND EXISTS (
        SELECT 1 FROM "Article" a
        WHERE (a."coverId" = i.id OR a."bannerId" = i.id)
          AND a.status = 'Published'
          AND a."publishedAt" IS NOT NULL
          AND a.ingestion = 'Scanned'
          AND (a.availability != 'Private' OR a."userId" = $12)
      ))
      OR (i."postId" IS NULL AND (
        EXISTS (
          SELECT 1 FROM "ImageConnection" ic
          JOIN "Bounty" b ON b.id = ic."entityId"
          WHERE ic."imageId" = i.id
            AND ic."entityType" = 'Bounty'
            AND (b.availability != 'Private' OR b."userId" = $13)
        )
        OR EXISTS (
          SELECT 1 FROM "ImageConnection" ic
          JOIN "BountyEntry" be ON be.id = ic."entityId"
          JOIN "Bounty" b ON b.id = be."bountyId"
          WHERE ic."imageId" = i.id
            AND ic."entityType" = 'BountyEntry'
            AND (b.availability != 'Private' OR b."userId" = $14)
        )
      ))
      
    ) AND (i."postId" IS NULL OR p."availability" != 'Private' OR p."userId" = $15) AND NOT EXISTS (
    SELECT 1 FROM "ModelVersion" pmv
    JOIN "Model" pm ON pm.id = pmv."modelId"
    WHERE pmv.id = "p"."modelVersionId" AND NOT ("pm".poi IS NOT TRUE)
  ) AND (i."nsfwLevel" != $16 OR i."userId" = $17) AND (i."nsfwLevel" != 0 OR i."userId" = $18) AND (i."acceptableMinor" = FALSE) AND (i."needsReview" IS NULL OR i."needsReview" NOT IN ($19,$20)) AND (NOT ((COALESCE(i."minor", FALSE)) AND (i."nsfwLevel" IS NULL OR i."nsfwLevel" = 0 OR i."nsfwLevel" >= $21))) AND (i."blockedFor" IS NULL) AND ((i."nsfwLevel" & $22) = 0 OR NOT i."modelRestricted") AND NOT ((EXISTS (SELECT 1 FROM "ServiceDealFileEntry" d WHERE d."imageId" = "i"."id") OR EXISTS (SELECT 1 FROM "ServiceDealFile" d WHERE d."imageId" = "i"."id") OR EXISTS (SELECT 1 FROM "Image" si WHERE si.id = "i"."id" AND (EXISTS (SELECT 1 FROM "ServiceDealFileEntry" d WHERE d."scanKey" = si.url) OR EXISTS (SELECT 1 FROM "ServiceDealFile" d WHERE d."scanKey" = si.url)))) OR EXISTS (SELECT 1 FROM "ServiceDealReviewImage" ri WHERE ri."imageId" = "i"."id"))`

// imageSignedOutSongsClause is songsHiddenSql({ music: false, ownerId: undefined }): appended only when
// the viewer's music flag is off.
const imageSignedOutSongsClause = ` AND i."type" != 'audio'`

// imageVisibleSignedOutStmt is imageVisibleSignedOutText's statement and arguments for the image: every
// `userId` Node binds is nil.
func imageVisibleSignedOutStmt(imageID int, music bool) (string, []any) {
	args := []any{
		imageID,
		"Scanned", "Blocked", "NotFound", "Error", "Knights Vote", "permanent", "permanent",
		nil, nil, nil, nil, nil, nil, nil,
		32, nil, nil,
		"csam", "minor",
		4,
		60,
	}
	if music {
		return imageVisibleSignedOutText + "\n  ", args
	}
	return imageVisibleSignedOutText + imageSignedOutSongsClause + "\n  ", args
}

// imageSongsClause is songsHiddenSql({ music: false, ownerId }): appended (as $31) only when the
// viewer's music flag is off.
const imageSongsClause = ` AND (i."type" != 'audio' OR i."userId" = $31)`

// imageVisibleStmt is the statement and its arguments for the image and the viewer.
func imageVisibleStmt(imageID, viewerID int, music bool) (string, []any) {
	v := viewerID
	args := make([]any, 0, 31)
	args = append(args,
		imageID, v,
		"Scanned", "Blocked", "NotFound", "Error", "Knights Vote", "permanent", "permanent",
		v, v, v, v, v, v, v, v, v,
		32, v, v, v,
		"csam", "minor", v,
		4, v, v,
		60, v,
	)
	if music {
		return imageVisibleText + "\n  ", args
	}
	return imageVisibleText + imageSongsClause + "\n  ", append(args, v)
}

// ModelVisibleSQL is getModelVisibleToViewer's read (`dbRead.model.findUnique({ where: { id },
// select: { status, userId, poi } })`): a Prisma read, so its text is this port's own.
const ModelVisibleSQL = `SELECT status::text AS status, "userId", poi FROM "Model" WHERE id = $1`

// PostVisibleSQL is assertPostCommentsVisible's read (src/server/services/commentv3/surfaces.ts):
// `dbRead.post.findFirst({ where: { id, ...getPostCommentsVisibility(viewer) } })`
// (src/server/services/post-detail-visibility.ts) for a signed-in viewer who is not a moderator, the
// session's user (postDetailReader with a session's credentialViews). A Prisma read, so its text is this
// port's own, written after getPostDetailRow's Kysely twin (packages/civitai-db-queries/src/
// hot-reads-6.db.ts) for getPostDetailVisibility's part: the viewer's own post; else a post not removed
// for a ToS violation and not Private (getPostCommentsVisibility's part) that, unless it is on a version
// of a `poi` model someone else owns, is published before now and rated (nsfwLevel not 0), or is in a
// collection the viewer MANAGEs. Nothing else is read: not the post's unlisted, not the viewer's
// browsing level, not whether its owner blocked the viewer. It also returns the post's userId, the
// owner isViewerContentOwner reads from the same row. $1 the post, $2 the viewer.
const PostVisibleSQL = `SELECT p."userId" FROM "Post" p
WHERE p.id = $1 AND (
  p."userId" = $2
  OR (
    p."tosViolation" = FALSE
    AND p.availability <> 'Private'
    AND NOT EXISTS (
      SELECT 1 FROM "ModelVersion" pmv
      JOIN "Model" pm ON pm.id = pmv."modelId"
      WHERE pmv.id = p."modelVersionId" AND pm.poi = TRUE AND pm."userId" <> $2
    )
    AND (
      (p."publishedAt" < now() AND p."nsfwLevel" <> 0)
      OR (p."collectionId" IS NOT NULL AND EXISTS (
        SELECT 1 FROM "Collection" col
        JOIN "CollectionContributor" cc ON cc."collectionId" = col.id
        WHERE col.id = p."collectionId" AND cc."userId" = $2
          AND cc.permissions::text[] @> ARRAY['MANAGE']::text[]
      ))
    )
  )
)`

// ArticleVisibleSQL is assertArticleCommentsVisible's read (`dbRead.article.findUnique({ where: { id },
// select: { userId, status, availability } })`): a Prisma read, so its text is this port's own.
const ArticleVisibleSQL = `SELECT "userId", status::text AS status, availability::text AS availability FROM "Article" WHERE id = $1`

// ArticleVisibleTo is assertArticleCommentsVisible for a signed-in viewer who is not a moderator, as far
// as it answers without the request: a published article that is not Private (canViewArticle with no
// viewer), or the viewer's own. Every other article is false here, though Node may still answer it: an
// unpublished one opens to a viewer holding its share-link cookie (getArticleByShareToken), so the
// caller hands it back rather than answering NOT_FOUND itself.
func ArticleVisibleTo(status, availability string, ownerID, viewerID int) bool {
	if status == "Published" && availability != "Private" {
		return true
	}
	return viewerID > 0 && viewerID == ownerID
}

// rawStmt is a statement whose text is written whole.
func rawStmt(sql string, args []any) *stmt {
	s := &stmt{args: args}
	s.b.WriteString(sql)
	return s
}

// ImageVisibleOwner runs assertImageVisibleToViewer's statement for `{ id: imageID, userId: viewerID,
// isModerator: false, ownerSeesHeld: true, music }` (imageVisibleStmt) on db: visible false when it
// returns no row (Node then answers NOT_FOUND), else the row's userId, the image's owner. Its owner
// block check is the caller's. Shared by the section read here and tag.getVotableTags
// (internal/votabletags), whose handler passes the same arguments for a session.
func ImageVisibleOwner(ctx context.Context, db Querier, imageID, viewerID int, music bool) (ownerID int, visible bool, err error) {
	sql, args := imageVisibleStmt(imageID, viewerID, music)
	rows, err := queryMaps(ctx, db, rawStmt(sql, args))
	if err != nil {
		return 0, false, err
	}
	if len(rows) == 0 {
		return 0, false, nil
	}
	owner, err := toInt(rows[0]["userId"])
	if err != nil {
		return 0, false, fmt.Errorf("commentv3: image userId: %w", err)
	}
	return owner, true, nil
}

// ImageVisibleRow is the row assertImageVisibleToViewer's statement returns: the image's owner,
// rating, post, scan state and block reason.
type ImageVisibleRow struct {
	UserID     int
	NsfwLevel  int
	PostID     *int
	Ingestion  string
	BlockedFor *string
}

// ImageVisible runs the same statement as ImageVisibleOwner (imageVisibleStmt) and returns its row, or
// nil when it returns none (Node then answers NOT_FOUND). Its owner block check is the caller's. Read by
// image.getGenerationData (internal/generationdata), whose media rule reads the rating, the scan state
// and the block reason.
func ImageVisible(ctx context.Context, db Querier, imageID, viewerID int, music bool) (*ImageVisibleRow, error) {
	sql, args := imageVisibleStmt(imageID, viewerID, music)
	return imageVisibleRow(ctx, db, sql, args)
}

// ImageVisibleSignedOut is ImageVisible for a viewer whose request carries neither the owner's nor the
// moderator's view (`userId: undefined, ownerSeesHeld: false`; imageVisibleSignedOutText): the row, or
// nil when the statement returns none. music is the viewer's own flag (canSeeSongs(ctx.user)), which
// Node still reads for such a viewer. No owner block check follows it in Node (amIBlockedByUser runs
// only with a userId).
func ImageVisibleSignedOut(ctx context.Context, db Querier, imageID int, music bool) (*ImageVisibleRow, error) {
	sql, args := imageVisibleSignedOutStmt(imageID, music)
	return imageVisibleRow(ctx, db, sql, args)
}

// imageVisibleRow runs one of the visibility statements and reads its row (nil: none).
func imageVisibleRow(ctx context.Context, db Querier, sql string, args []any) (*ImageVisibleRow, error) {
	rows, err := queryMaps(ctx, db, rawStmt(sql, args))
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	r := rows[0]
	var out ImageVisibleRow
	if out.UserID, err = toInt(r["userId"]); err != nil {
		return nil, fmt.Errorf("commentv3: image userId: %w", err)
	}
	if out.NsfwLevel, err = toInt(r["nsfwLevel"]); err != nil {
		return nil, fmt.Errorf("commentv3: image nsfwLevel: %w", err)
	}
	if out.PostID, err = toIntPtr(r["postId"]); err != nil {
		return nil, fmt.Errorf("commentv3: image postId: %w", err)
	}
	if out.Ingestion, err = toString(r["ingestion"]); err != nil {
		return nil, fmt.Errorf("commentv3: image ingestion: %w", err)
	}
	if out.BlockedFor, err = toStringPtr(r["blockedFor"]); err != nil {
		return nil, fmt.Errorf("commentv3: image blockedFor: %w", err)
	}
	return &out, nil
}

// assertReadable is assertSectionReadable for the request: nil and the entity's owner when the
// viewer may read the section, else a hand-back (Node answers NOT_FOUND).
//
// Image: the visibility statement; a row is visible, and its userId is the owner. Model: published or
// the viewer's own, and not `poi` unless the viewer's (isModelVisibleTo, with the session's user as
// the poi viewer). Post: PostVisibleSQL returns a row. Article: ArticleVisibleTo (a draft another user
// owns is handed back, as a share link may open it).
func assertReadable(ctx context.Context, db Querier, req Request) (ownerID int, err error) {
	switch req.Input.Entity.Type {
	case "image":
		owner, visible, err := ImageVisibleOwner(ctx, db, req.Input.Entity.ID, req.ViewerID, req.Music)
		if err != nil {
			return 0, err
		}
		if !visible {
			return 0, fallback.New(ReasonImageNotVisible)
		}
		return owner, nil
	case "model":
		rows, err := queryMaps(ctx, db, rawStmt(ModelVisibleSQL, []any{req.Input.Entity.ID}))
		if err != nil {
			return 0, err
		}
		if len(rows) == 0 {
			return 0, fallback.New(ReasonModelNotVisible)
		}
		status, err := toString(rows[0]["status"])
		if err != nil {
			return 0, fmt.Errorf("commentv3: model status: %w", err)
		}
		owner, err := toInt(rows[0]["userId"])
		if err != nil {
			return 0, fmt.Errorf("commentv3: model userId: %w", err)
		}
		poi, err := toBoolPtr(rows[0]["poi"])
		if err != nil {
			return 0, fmt.Errorf("commentv3: model poi: %w", err)
		}
		if !ModelVisibleTo(status, owner, poi != nil && *poi, req.ViewerID) {
			return 0, fallback.New(ReasonModelNotVisible)
		}
		return owner, nil
	case "post":
		rows, err := queryMaps(ctx, db, rawStmt(PostVisibleSQL, []any{req.Input.Entity.ID, req.ViewerID}))
		if err != nil {
			return 0, err
		}
		if len(rows) == 0 {
			return 0, fallback.New(ReasonPostNotVisible)
		}
		owner, err := toInt(rows[0]["userId"])
		if err != nil {
			return 0, fmt.Errorf("commentv3: post userId: %w", err)
		}
		return owner, nil
	case "article":
		rows, err := queryMaps(ctx, db, rawStmt(ArticleVisibleSQL, []any{req.Input.Entity.ID}))
		if err != nil {
			return 0, err
		}
		if len(rows) == 0 {
			return 0, fallback.New(ReasonArticleNotVisible)
		}
		owner, err := toInt(rows[0]["userId"])
		if err != nil {
			return 0, fmt.Errorf("commentv3: article userId: %w", err)
		}
		status, err := toString(rows[0]["status"])
		if err != nil {
			return 0, fmt.Errorf("commentv3: article status: %w", err)
		}
		availability, err := toString(rows[0]["availability"])
		if err != nil {
			return 0, fmt.Errorf("commentv3: article availability: %w", err)
		}
		if !ArticleVisibleTo(status, availability, owner, req.ViewerID) {
			return 0, fallback.New(ReasonArticleNotVisible)
		}
		return owner, nil
	}
	return 0, fallback.New(ReasonEntityOther)
}

// ModelVisibleTo is isModelVisibleTo (src/server/services/model-visibility.service.ts) for a viewer
// who is not a moderator, the viewer also the poi viewer: published or the viewer's own, and not
// `poi` unless the viewer owns it (canViewPoiModel, canViewOwnerOnly).
func ModelVisibleTo(status string, ownerID int, poi bool, viewerID int) bool {
	own := viewerID > 0 && viewerID == ownerID
	return (status == "Published" || own) && (!poi || own)
}
