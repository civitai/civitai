package remixgallery

import "strings"

// The statements getRemixGalleryVisibility sends, as Node writes them. The Kysely ones
// (packages/civitai-db-queries: placement.db.ts, hot-reads-3.db.ts, hot-reads-5.db.ts) are the text
// Kysely compiles; the Prisma.sql ones (remix-gallery.service.ts, image-visibility.ts) are built with
// the fragments above. Each is compared with Node's, normalised, by the golden test.

// targetSQL is getImagePlacementTarget: the host image's owner, post and type, with the owner's
// username (Node reads it from the primary: resolveImageTarget).
const targetSQL = `select "Image"."id", "Image"."userId", "Image"."postId", "Image"."type", "User"."username" from "Image" left join "User" on "User"."id" = "Image"."userId" where "Image"."id" = $1`

// spaceLevel is one (entityType, entityId) level of the cascade.
type spaceLevel struct {
	entityType string
	entityID   int
}

// spacesSQL is listPlacementSpacesFor over levels (never empty: the user level is always there), on the
// primary.
func spacesSQL(levels []spaceLevel) (string, []any) {
	b := &builder{}
	var sb strings.Builder
	sb.WriteString(`select "entityType", "mode", "price", "freeSlots", "settings" from "PlacementSpace" where "surface" = `)
	sb.WriteString(b.arg(Surface))
	sb.WriteString(` and (`)
	for i, l := range levels {
		if i > 0 {
			sb.WriteString(` or `)
		}
		sb.WriteString(`("entityType" = ` + b.arg(l.entityType) + ` and "entityId" = ` + b.arg(l.entityID) + `)`)
	}
	sb.WriteString(`)`)
	return sb.String(), b.args
}

// configKey is PLACEMENT_CONFIG_KEY.
const configKey = "placement:config"

// configSQL is getKeyValue (the replica).
const configSQL = `select "KeyValue"."key", "KeyValue"."value" from "KeyValue" where "KeyValue"."key" = $1`

// scoreSQL is getUserPlacementScore (the replica).
const scoreSQL = `select floor((meta -> 'scores' ->> 'total')::numeric)::int as "score" from "User" where "id" = $1`

// excludedSubscriptionStatuses is activeSubscriptionStatuses.notIn (subscriptions.service.ts):
// terminalSubscriptionStatuses then recoverableBadSubscriptionStatuses.
var excludedSubscriptionStatuses = []string{"canceled", "incomplete_expired", "past_due", "unpaid"}

// subscriptionsSQL is listUserSubscriptionRows for getCapTierViaKysely (the primary). Its columns, in
// order; only status (1), metadata (9) and productMetadata (14) are read here.
func subscriptionsSQL(userID int) (string, []any) {
	b := &builder{}
	var sb strings.Builder
	sb.WriteString(`select "s"."id", "s"."status", "s"."cancelAtPeriodEnd", "s"."cancelAt", "s"."canceledAt", "s"."currentPeriodStart", "s"."currentPeriodEnd", "s"."createdAt", "s"."endedAt", "s"."metadata", "s"."buzzType", "product"."id" as "productId", "product"."name" as "productName", "product"."description" as "productDescription", "product"."metadata" as "productMetadata", "product"."provider" as "productProvider", "product"."active" as "productActive", "price"."id" as "priceId", "price"."unitAmount" as "priceUnitAmount", "price"."interval" as "priceInterval", "price"."intervalCount" as "priceIntervalCount", "price"."currency" as "priceCurrency", "price"."active" as "priceActive" from "CustomerSubscription" as "s" inner join "Product" as "product" on "product"."id" = "s"."productId" inner join "Price" as "price" on "price"."id" = "s"."priceId" where "s"."userId" = `)
	sb.WriteString(b.arg(userID))
	sb.WriteString(` and "s"."status" not in (`)
	for i, s := range excludedSubscriptionStatuses {
		if i > 0 {
			sb.WriteString(`, `)
		}
		sb.WriteString(b.arg(s))
	}
	sb.WriteString(`)`)
	return sb.String(), b.args
}

// freeSlotHoldingStatuses is FREE_SLOT_HOLDING_STATUSES.
var freeSlotHoldingStatuses = []string{"pending", "approved"}

// reservedSQL is countPlacements over reservedFreeSlotsWhere(target) (the replica), and with waiver set,
// over teamWaivedWhere / eventWaivedWhere of it (the `data` JSON path filter: its key is bound).
func reservedSQL(hostID int, waiver string) (string, []any) {
	b := &builder{}
	sql := `select count(*) as "count" from "Placement" where "surface" = ` + b.arg(Surface) +
		` and "targetType" = ` + b.arg(TargetType) + ` and "targetId" = ` + b.arg(hostID) +
		` and "free" = ` + b.arg(true) + ` and "status" in (` + b.arg(freeSlotHoldingStatuses[0]) + `, ` +
		b.arg(freeSlotHoldingStatuses[1]) + `)`
	if waiver != "" {
		sql += ` and "data"->>` + b.arg("waiver") + ` = ` + b.arg(waiver)
	}
	return sql, b.args
}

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
