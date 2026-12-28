package checknotifications

import (
	"strconv"
	"strings"
)

// The statements Node sends, as Node writes them. The Kysely ones (HeldCountsSQL, PrizesSQL,
// PlacementsSQL: packages/civitai-db-queries hot-reads-7.db.ts, hot-reads-5.db.ts, placement.db.ts)
// are the text Kysely compiles, byte for byte. ReviewsSQL is getPendingCollectionReviewCounts'
// Prisma.sql (collection.service.ts, collection-review.sql.ts, image-visibility.ts,
// minor-content-gate.sql.ts), compared with Node's under NormalizeSQL after NodeText. The two Prisma
// model reads (BlockedRegionsSQL, DefinitionsSQL) are this port's own text for the same rows; the
// golden holds their arguments. Every statement is checked against Node's by the golden tests.

// The held boxes' bound constants: USER_HOLDER, ITEM_TYPE.box and SHOWN_BOX_STATUSES.
const (
	userHolder = "user"
	boxType    = "box"
)

var shownBoxStatuses = []string{"published", "archived"}

// HeldCountsSQL is countHeldItemsByDefinitionId({ holderType: 'user', holderId: userID, type: 'box',
// statuses: SHOWN_BOX_STATUSES }) (readHeldItemCountsViaKysely, with `kysely-hot-reads-7` on; the
// Prisma groupBy it replaces counts the same rows).
func HeldCountsSQL(userID int) (string, []any) {
	return `select "Item"."itemDefinitionId", count(*)::int as "count" from "Item" inner join "ItemDefinition" on "ItemDefinition"."id" = "Item"."itemDefinitionId" where "Item"."holderType" = $1 and "Item"."holderId" = $2 and "ItemDefinition"."type" = $3 and "ItemDefinition"."status" in ($4, $5) group by "Item"."itemDefinitionId"`,
		[]any{userHolder, userID, boxType, shownBoxStatuses[0], shownBoxStatuses[1]}
}

// DefinitionsSQL reads the held kinds' definitions (Node's itemDefinition.findMany({ where: { id: {
// in: ids } }, select: BOX_DEFINITION_SELECT, orderBy: { id: 'asc' } }); only `params` decides here).
const DefinitionsSQL = `SELECT id, params FROM "ItemDefinition" WHERE id = ANY($1::int[]) ORDER BY id ASC`

// PrizesSQL is countUnclaimedPrizes (hot-reads-5.db.ts).
const PrizesSQL = `select count(*)::int as "count" from "Prize" where "Prize"."userId" = $1 and "Prize"."claimedAt" is null and "Prize"."voidedAt" is null`

// PlacementsSQL is countPendingPlacementsBySurface(ownerID).
func PlacementsSQL(ownerID int) (string, []any) {
	return `select "surface", count(*) as "count" from "Placement" where "ownerId" = $1 and "status" = $2 group by "surface"`,
		[]any{ownerID, "pending"}
}

// The review statement's bound constants (the enums' values, NsfwLevel, the image predicates').
const (
	statusReview      = "REVIEW"
	permissionManage  = "MANAGE"
	modelPublished    = "Published"
	modelArchived     = "Archived"
	modelTakenDown    = "TakenDown"
	articlePublished  = "Published"
	ingestionScanned  = "Scanned"
	ingestionBlocked  = "Blocked"
	ingestionNotFound = "NotFound"
	ingestionError    = "Error"
	knightsVoteReason = "Knights Vote"
	permanentFailure  = "permanent"
	// nsfwLevelsFlag is nsfwBrowsingLevelsFlag (R|X|XXX|Blocked), imageNotRestrictedSql's mask.
	nsfwLevelsFlag = 4 | 8 | 16 | 32
	// minorRestrictedFrom is MINOR_RESTRICTED_FROM_LEVEL (NsfwLevel.R).
	minorRestrictedFrom = 4
)

type builder struct{ args []any }

func (b *builder) arg(v any) string {
	b.args = append(b.args, v)
	return "$" + strconv.Itoa(len(b.args))
}

// enum binds an enum value as text and casts it twice (`$n::text::"E"`): the driver cannot encode a
// string for an enum parameter it has no type for. Node writes `$n::"E"` (NodeText undoes it) and
// binds the same value.
func (b *builder) enum(v, typ string) string { return b.arg(v) + `::text::"` + typ + `"` }

// ReviewsSQL is getPendingCollectionReviewCounts' statement for userID at levels with ex.
func ReviewsSQL(userID, levels int, ex Exclusions) (string, []any) {
	b := &builder{}
	var sb strings.Builder
	sb.WriteString(`
    SELECT ci."collectionId", count(*)::int AS pending
    FROM "CollectionItem" ci
    WHERE ci."status" = ` + b.enum(statusReview, "CollectionItemStatus") + `
      AND ci."collectionId" IN (
        SELECT c."id" FROM "Collection" c WHERE c."userId" = ` + b.arg(userID) + `
        UNION
        SELECT cc."collectionId" FROM "CollectionContributor" cc
         WHERE cc."userId" = ` + b.arg(userID) + `
           AND ` + b.enum(permissionManage, "CollectionContributorPermission") + `
               = ANY(cc."permissions")
      )
      AND `)
	sb.WriteString(b.visibleTarget(levels, userID, ex))
	sb.WriteString(`
    GROUP BY ci."collectionId"
  `)
	return sb.String(), b.args
}

// visibleTarget is reviewQueueVisibleTargetSql(levels, exclusions) for a viewer who is not a
// moderator, the reviewer's own images exempt (viewerId: the session's user).
func (b *builder) visibleTarget(levels, viewerID int, ex Exclusions) string {
	var sb strings.Builder
	sb.WriteString(`(CASE
  WHEN ci."modelId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "ModelMetric" rv_mm
    WHERE rv_mm."modelId" = ci."modelId"
      AND rv_mm."status" = ` + b.enum(modelPublished, "ModelStatus") + `
      AND (rv_mm."nsfwLevel" & ` + b.arg(levels) + `) != 0
      AND (rv_mm."mode" IS NULL OR rv_mm."mode" NOT IN (
        ` + b.enum(modelArchived, "ModelModifier") + `, ` + b.enum(modelTakenDown, "ModelModifier") + `
      ))
      AND rv_mm."availability" != 'Private'::"Availability"
  )
  WHEN ci."postId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Post" rv_p
    WHERE rv_p.id = ci."postId"
      AND rv_p."publishedAt" <= now()
      AND rv_p."availability" != 'Private'::"Availability"
      AND NOT rv_p."tosViolation"
      AND (rv_p."nsfwLevel" & ` + b.arg(levels) + `) != 0
  )
  WHEN ci."imageId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Image" rv_i
    JOIN "Post" rv_ip ON rv_ip.id = rv_i."postId"
    WHERE rv_i.id = ci."imageId"
      AND ((rv_i."nsfwLevel" & ` + b.arg(levels) + `) != 0 OR rv_i."nsfwLevel" = 0)
      AND ((rv_i."nsfwLevel" & ` + b.arg(nsfwLevelsFlag) + `) = 0 OR NOT rv_i."modelRestricted")
      AND (rv_i."nsfwLevel" = 0 OR ` + b.imageReviewed("rv_i") + `)
      AND rv_i."needsReview" IS NULL
      AND ((rv_i."nsfwLevel" != 0 AND NOT rv_i."acceptableMinor") OR ci."addedById" = rv_i."userId")
      AND rv_i."ingestion" != 'Blocked'::"ImageIngestionStatus"
      AND rv_i."blockedFor" IS NULL
      AND rv_ip."availability" != 'Private'::"Availability"
      AND rv_ip."publishedAt" <= now()
      AND rv_ip."metadata"->>'unpublishedAt' IS NULL
      AND ` + b.imageExclusions(viewerID, ex) + `
  )
  WHEN ci."articleId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Article" rv_a
    WHERE rv_a.id = ci."articleId"
      AND rv_a."status" = ` + b.enum(articlePublished, "ArticleStatus") + `
      AND rv_a."publishedAt" IS NOT NULL
      AND rv_a."ingestion" = 'Scanned'::"ArticleIngestionStatus"
      AND rv_a."availability" != 'Private'::"Availability"
      AND (rv_a."nsfwLevel" & ` + b.arg(levels) + `) != 0
  )
  ELSE false
END)`)
	return sb.String()
}

// imageReviewed is imageReviewedSql(alias), with permanentScanFailureSql.
func (b *builder) imageReviewed(alias string) string {
	t := `"` + alias + `"`
	return `(
    ` + t + `."ingestion" = ` + b.enum(ingestionScanned, "ImageIngestionStatus") + `
    OR (
      ` + t + `."nsfwLevelLocked" = TRUE
      AND ` + t + `."ingestion" NOT IN (` + b.enum(ingestionBlocked, "ImageIngestionStatus") + `,` + b.enum(ingestionNotFound, "ImageIngestionStatus") + `)
      AND NOT (
        ` + t + `."ingestion" = ` + b.enum(ingestionError, "ImageIngestionStatus") + `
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

// imageExclusions is reviewImageExclusionsSql({ viewerId, isModerator: false, ...ex }): the minor
// rule, then disableMinor, disablePoi and the excluded tags, each exempting the viewer's own image,
// joined with AND.
func (b *builder) imageExclusions(viewerID int, ex Exclusions) string {
	own := func(owner string) string { return ` OR ` + owner + ` = ` + b.arg(viewerID) }
	clauses := []string{`(NOT ((COALESCE(rv_i."minor", FALSE)) AND (rv_i."nsfwLevel" IS NULL OR rv_i."nsfwLevel" = 0 OR rv_i."nsfwLevel" >= ` +
		b.arg(minorRestrictedFrom) + `))` + own(`rv_i."userId"`) + `)`}
	if ex.DisableMinor {
		clauses = append(clauses, `(rv_i."minor" != TRUE`+own(`rv_i."userId"`)+`)`)
	}
	if ex.DisablePoi {
		clauses = append(clauses, `(rv_i."poi" != TRUE`+own(`rv_ip."userId"`)+`)`)
	}
	if len(ex.ExcludedTagIDs) > 0 {
		marks := make([]string, len(ex.ExcludedTagIDs))
		for i, id := range ex.ExcludedTagIDs {
			marks[i] = b.arg(id)
		}
		clauses = append(clauses, `(NOT EXISTS (
      SELECT 1 FROM "TagsOnImageDetails" rv_toi
      WHERE rv_toi."imageId" = rv_i.id
        AND rv_toi."tagId" IN (`+strings.Join(marks, ",")+`)
        AND rv_toi."disabled" = FALSE
    )`+own(`rv_i."userId"`)+`)`)
	}
	return strings.Join(clauses, " AND ")
}

// NodeText is a statement of this package as Node writes it: an enum value's text cast (`$n::text::"E"`,
// where Node writes `$n::"E"`) is the one place the text differs.
func NodeText(sql string) string {
	return strings.ReplaceAll(sql, `::text::"`, `::"`)
}

// NormalizeSQL is the form two Prisma.sql statements are compared in: every space, tab and carriage
// return dropped, and the lines joined (remixgallery.NormalizeSQL's form, which the app's golden test
// applies too).
func NormalizeSQL(sql string) string {
	var out strings.Builder
	for _, r := range sql {
		if r == ' ' || r == '\t' || r == '\r' || r == '\n' {
			continue
		}
		out.WriteRune(r)
	}
	return out.String()
}
