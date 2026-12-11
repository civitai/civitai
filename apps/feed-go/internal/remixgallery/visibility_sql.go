package remixgallery

import "github.com/civitai/civitai/apps/feed-go/internal/browsing"

// The statements getRemixGalleryVisibility sends, as Node writes them. The Kysely ones
// (packages/civitai-db-queries: placement.db.ts, hot-reads-3.db.ts, hot-reads-5.db.ts) are the text
// Kysely compiles; the Prisma.sql ones (remix-gallery.service.ts, image-visibility.ts) are built with
// the fragments above. Each is compared with Node's, normalised, by the golden test.

// The space resolution's statements (the target, the space rows, the config, the score, the
// subscriptions and the reserved free-slot counts) are internal/placement's, shared with placement.getSpace.

// maxPendingPerOwner is REMIX_GALLERY_MAX_PENDING_PER_OWNER.
const maxPendingPerOwner = 10

// pendingSQL is listViewerPendingRemixPlacements (the replica): the viewer's pending submissions to
// this host.
func pendingSQL(hostID, viewerID int) (string, []any) {
	b := &builder{}
	return `select "Placement"."id", "Placement"."amount", "Placement"."free", "Placement"."data", "Placement"."createdAt", "Placement"."expiresAt" from "Placement" where "Placement"."surface" = ` +
		b.arg(Surface) + ` and "Placement"."targetType" = ` + b.arg(TargetType) + ` and "Placement"."targetId" = ` +
		b.arg(hostID) + ` and "Placement"."placerId" = ` + b.arg(viewerID) + ` and "Placement"."status" = ` +
		b.arg("pending") + ` order by "Placement"."createdAt" asc limit ` + b.arg(maxPendingPerOwner), b.args
}

// queueImageListable is queueImageIsListable(image) (remix-gallery.service.ts): the image is one the
// owner's queue lists. Its literals are Node's own, not bound.
func queueImageListable(image string) string {
	return `
  EXISTS (
    SELECT 1
    FROM "Image" i
    JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = ` + image + `
      AND p."publishedAt" IS NOT NULL
      AND i.ingestion = 'Scanned'
      AND NOT i."tosViolation"
      AND NOT i.minor
      AND NOT i.poi
  )`
}

// ownerPendingCountSQL is countListablePendingSubmissions (the replica, Prisma.sql): the owner's pending
// submissions to this host whose image and host the queue can list, and whose image the owner may see
// (submissionShownToOwner: imageNotRestrictedSql({ alias: 'si', viewerId: ownerId })).
func ownerPendingCountSQL(hostID, ownerID int) (string, []any) {
	b := &builder{}
	return `
    SELECT count(*)::int AS count
    FROM "Placement" pl
    WHERE pl.surface = ` + b.arg(Surface) + `
      AND pl."targetType" = ` + b.arg(TargetType) + `
      AND pl."targetId" = ` + b.arg(hostID) + `
      AND pl."ownerId" = ` + b.arg(ownerID) + `
      AND pl.status = 'pending'
      AND ` + queueImageListable(`(pl.data ->> 'imageId')::int`) + `
      AND ` + queueImageListable(`pl."targetId"`) + `
      AND
  EXISTS (
    SELECT 1
    FROM "Image" si
    WHERE si.id = (pl.data ->> 'imageId')::int
      AND ((si."nsfwLevel" & ` + b.arg(int(browsing.NSFWLevels)) + `) = 0 OR NOT si."modelRestricted" OR si."userId" = ` + b.arg(ownerID) + `)
  )
  `, b.args
}

// Ingestion states and markers the host predicates bind (ImageIngestionStatus, NsfwLevel.Blocked,
// KNIGHTS_VOTE_NSFW_LEVEL_REASON, ImageScanFailureClass.Permanent).
const (
	ingestionScanned  = "Scanned"
	ingestionBlocked  = "Blocked"
	ingestionNotFound = "NotFound"
	ingestionError    = "Error"
	nsfwBlocked       = 32
	knightsVoteReason = "Knights Vote"
	permanentFailure  = "permanent"
)

// ingestion binds an ImageIngestionStatus value (see postedImageIsVisible for the text cast).
func (b *builder) ingestion(v string) string { return b.arg(v) + `::text::"ImageIngestionStatus"` }

// imageReviewed is imageReviewedSql(alias) (image-visibility.ts), with permanentScanFailureSql.
func (b *builder) imageReviewed(alias string) string {
	t := `"` + alias + `"`
	return `(
    ` + t + `."ingestion" = ` + b.ingestion(ingestionScanned) + `
    OR (
      ` + t + `."nsfwLevelLocked" = TRUE
      AND ` + t + `."ingestion" NOT IN (` + b.ingestion(ingestionBlocked) + `, ` + b.ingestion(ingestionNotFound) + `)
      AND NOT (
        ` + t + `."ingestion" = ` + b.ingestion(ingestionError) + `
        AND (
          COALESCE(` + t + `."metadata"->>'nsfwLevelReason', '') = ` + b.arg(knightsVoteReason) + `
          OR (
  COALESCE(` + t + `."scanJobs"->'error'->>'failureClass', '') = ` + b.arg(permanentFailure) + `
  OR COALESCE(` + t + `."scanJobs"->'lastFailure'->>'failureClass', '') = ` + b.arg(permanentFailure) + `
  OR COALESCE(` + t + `."scanJobs"->'permanentFailure' = 'true'::jsonb, FALSE)
)
        )
      )
    )
  )`
}

// hasBlockMarker is hasBlockMarkerSql(alias).
func (b *builder) hasBlockMarker(alias string) string {
	t := `"` + alias + `"`
	return `(
    ` + t + `."ingestion" = ` + b.ingestion(ingestionBlocked) + `
    OR ` + t + `."nsfwLevel" = ` + b.arg(nsfwBlocked) + `
    OR ` + t + `."blockedFor" IS NOT NULL
  )`
}

// hostIsShowable is hostIsShowable('i') (remix-gallery.service.ts). Its imageNotRestrictedSql is
// written with the alias unquoted, as Node's Prisma.raw(alias) writes it.
func (b *builder) hostIsShowable() string {
	return `((
    "i"."needsReview" IS NULL
    AND ` + b.imageReviewed("i") + `
    AND NOT ` + b.hasBlockMarker("i") + `
    AND NOT "i"."tosViolation"
    AND "i"."nsfwLevel" != ` + b.arg(nsfwBlocked) + `
    AND ` + b.imageNotRestricted() + `
  ) IS TRUE)`
}

// hostImageSQL is readHostImage's statement (the replica).
func hostImageSQL(hostID int) (string, []any) {
	b := &builder{}
	sql := `
    SELECT i."nsfwLevel", ` + hostIsMinor("i") + ` AS minor, ` + b.hostIsShowable() + ` AS showable
    FROM "Image" i WHERE i.id = ` + b.arg(hostID) + `
  `
	return sql, b.args
}

// The constants hostVisibleSQL binds (NsfwLevel.Blocked is nsfwBlocked; OWNER_HIDDEN_REVIEWS; the
// minor-mature floor, NsfwLevel.R).
const (
	reviewCsam      = "csam"
	reviewMinor     = "minor"
	minorMatureFrom = 4
)

// hostVisibleSQL is the statement the router's host check sends before the service (assertImageMediaVisible
// → assertImageVisibleToViewer, image-visibility.service.ts, through Kysely on the replica) for a viewer
// who is not a moderator, with the songs clause of a viewer whose `music` flag is off: `{ id: hostID,
// userId: viewerID, isModerator: false, music: false, ownerKeepsBlockedRow: true }`. imageVisibilityConditions'
// fragments: the report-listed rule, the review hold, the post gates (published, the viewer's own, a
// postless image's article or bounty), Private posts, the poi-model rule, the Blocked and unrated
// levels, acceptable minors, the review hold again (notHeldForReviewSql), the minor-mature rule,
// blockedFor (the owner keeps a blocked row), the base-model restriction, the service-deal copies and
// songs.
//
// Signed out (viewerID 0) `userId` is undefined: the viewer clauses take their signed-out shape, and every
// `userId` value Node still binds is sent as NULL (nil here), as pg sends an undefined parameter.
//
// The songs clause is always the music-off one, whatever the viewer's flag: a song the flag would show is
// refused here, and the call handed back to Node, which answers it. So any row this returns is one Node's
// own statement returns too.
func hostVisibleSQL(hostID, viewerID int) (string, []any) {
	b := &builder{}
	signedIn := viewerID != 0
	var v any
	if signedIn {
		v = viewerID
	}
	you := func() string { return b.arg(v) }
	// pick is one of a clause's two shapes, the signed-in one only when signed in: each shape binds its
	// own values, so only the one sent is built.
	pick := func(in, out func() string) string {
		if signedIn {
			return in()
		}
		return out()
	}
	sql := `
    SELECT i.id, i."userId", i."nsfwLevel", i."postId", i.ingestion::text AS ingestion,
      i."blockedFor", NULL::boolean AS "visibleSignedOut"
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = ` + b.arg(hostID) + ` AND (NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id)) AND (i."needsReview" IS NULL AND ` + b.imageReviewed("i") + ` OR i."userId" = ` + you() + `) AND (
      p."publishedAt" < now()
      OR p."userId" = ` + you() + `
      OR (i."postId" IS NULL AND i."userId" = ` + you() + `)
      OR (i."postId" IS NULL AND EXISTS (
        SELECT 1 FROM "Article" a
        WHERE (a."coverId" = i.id OR a."bannerId" = i.id)
          AND a.status = 'Published'
          AND a."publishedAt" IS NOT NULL
          AND a.ingestion = 'Scanned'
          AND (a.availability != 'Private' OR a."userId" = ` + you() + `)
      ))
      OR (i."postId" IS NULL AND (
        EXISTS (
          SELECT 1 FROM "ImageConnection" ic
          JOIN "Bounty" b ON b.id = ic."entityId"
          WHERE ic."imageId" = i.id
            AND ic."entityType" = 'Bounty'
            AND (b.availability != 'Private' OR b."userId" = ` + you() + `)
        )
        OR EXISTS (
          SELECT 1 FROM "ImageConnection" ic
          JOIN "BountyEntry" be ON be.id = ic."entityId"
          JOIN "Bounty" b ON b.id = be."bountyId"
          WHERE ic."imageId" = i.id
            AND ic."entityType" = 'BountyEntry'
            AND (b.availability != 'Private' OR b."userId" = ` + you() + `)
        )
      ))
    ) AND (i."postId" IS NULL OR p."availability" != 'Private' OR p."userId" = ` + you() + `) AND ` +
		pick(func() string {
			return `("p"."userId" = ` + you() + ` OR NOT EXISTS (
    SELECT 1 FROM "ModelVersion" pmv
    JOIN "Model" pm ON pm.id = pmv."modelId"
    WHERE pmv.id = "p"."modelVersionId" AND NOT ("pm".poi IS NOT TRUE OR "pm"."userId" = ` + you() + `)
  ))`
		}, func() string {
			return `NOT EXISTS (
    SELECT 1 FROM "ModelVersion" pmv
    JOIN "Model" pm ON pm.id = pmv."modelId"
    WHERE pmv.id = "p"."modelVersionId" AND NOT ("pm".poi IS NOT TRUE)
  )`
		}) +
		` AND (i."nsfwLevel" != ` + b.arg(nsfwBlocked) + ` OR i."userId" = ` + you() + `) AND (i."nsfwLevel" != 0 OR i."userId" = ` + you() + `) AND ` +
		pick(func() string { return `(i."acceptableMinor" = FALSE OR i."userId" = ` + you() + `)` },
			func() string { return `(i."acceptableMinor" = FALSE)` }) +
		` AND (i."needsReview" IS NULL OR i."needsReview" NOT IN (` + b.arg(reviewCsam) + `,` + b.arg(reviewMinor) + `)) AND ` +
		pick(func() string {
			return `(NOT ((COALESCE(i."minor", FALSE)) AND (i."nsfwLevel" IS NULL OR i."nsfwLevel" = 0 OR i."nsfwLevel" >= ` + b.arg(minorMatureFrom) + `)) OR i."userId" = ` + you() + `)`
		}, func() string {
			return `(NOT ((COALESCE(i."minor", FALSE)) AND (i."nsfwLevel" IS NULL OR i."nsfwLevel" = 0 OR i."nsfwLevel" >= ` + b.arg(minorMatureFrom) + `)))`
		}) + ` AND ` +
		pick(func() string { return `(i."blockedFor" IS NULL OR i."userId" = ` + you() + `)` },
			func() string { return `(i."blockedFor" IS NULL)` }) + ` AND ` +
		pick(func() string {
			return `((i."nsfwLevel" & ` + b.arg(nsfwBrowsingLevelsFlag) + `) = 0 OR NOT i."modelRestricted" OR i."userId" = ` + you() + `)`
		}, b.imageNotRestricted) +
		` AND NOT ((EXISTS (SELECT 1 FROM "ServiceDealFileEntry" d WHERE d."imageId" = "i"."id") OR EXISTS (SELECT 1 FROM "ServiceDealFile" d WHERE d."imageId" = "i"."id") OR EXISTS (SELECT 1 FROM "Image" si WHERE si.id = "i"."id" AND (EXISTS (SELECT 1 FROM "ServiceDealFileEntry" d WHERE d."scanKey" = si.url) OR EXISTS (SELECT 1 FROM "ServiceDealFile" d WHERE d."scanKey" = si.url)))) OR EXISTS (SELECT 1 FROM "ServiceDealReviewImage" ri WHERE ri."imageId" = "i"."id")) AND ` +
		pick(func() string { return `(i."type" != 'audio' OR i."userId" = ` + you() + `)` },
			func() string { return `i."type" != 'audio'` }) + `
  `
	return sql, b.args
}

// hasEntriesSQL is galleryHasEntries' statement (the replica): the host id is bound at each use.
func hasEntriesSQL(hostID, levels int) (string, []any) {
	b := &builder{}
	sql := `
    SELECT EXISTS (
      SELECT 1
      FROM "Placement" pl
      JOIN "Image" i ON i.id = (pl.data ->> 'imageId')::int
      LEFT JOIN "Post" p ON p.id = i."postId"
      WHERE pl.surface = ` + b.arg(Surface) + `
        AND pl."targetType" = ` + b.arg(TargetType) + `
        AND pl."targetId" = ` + b.arg(hostID) + b.entryIsVisible(levels, b.bound(hostID)) + `
    ) AS "exists"
  `
	return sql, b.args
}
