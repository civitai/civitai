package remixgallery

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
