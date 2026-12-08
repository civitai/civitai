package remixgallery

import (
	"strconv"
	"strings"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
)

// The statements this package sends, built as the Node service builds them (Prisma.sql templates run
// through Kysely: one `$n` per value, in order of appearance). Each fragment names the Node helper it
// follows. The text is held to Node's by testdata/golden/remix-gallery/sql (normalised: `--` comments
// dropped, then every whitespace character), which a Node test checks against the statements the
// real service sends and TestRemixCardsGolden (internal/server) checks against these.

// Values the statements bind, as the Node constants they come from.
const (
	// Surface is REMIX_GALLERY_SURFACE, TargetType REMIX_GALLERY_TARGET_TYPE
	// (src/server/services/remix-gallery-hosts.cache.ts).
	Surface    = "remixGallery"
	TargetType = "image"
	// availabilityPrivate is Availability.Private.
	availabilityPrivate = "Private"
	// nsfwBrowsingLevelsFlag is nsfwBrowsingLevelsFlag (browsingLevel.constants.ts): R | X | XXX |
	// Blocked (browsing.NSFWLevels).
	nsfwBrowsingLevelsFlag = browsing.NSFWLevels
	// minorHostMaxLevel is REMIX_GALLERY_MINOR_HOST_MAX_LEVEL (= MINOR_CONTENT_MAX_LEVEL, PG13);
	// storylineMinorCeiling is STORYLINE_MINOR_CEILING, the same constant.
	minorHostMaxLevel     = 2
	storylineMinorCeiling = 2
	// defaultContentRule is REMIX_GALLERY_DEFAULT_CONTENT_RULE; defaultMode the remixGallery surface's
	// PLACEMENT_SURFACES defaultMode.
	defaultContentRule = "atOrBelow"
	defaultMode        = "review"
	// CardThumbs is REMIX_GALLERY_CARD_THUMBS, sparkStorylinePreviews SPARK_STORYLINE_PREVIEWS.
	CardThumbs             = 4
	sparkStorylinePreviews = 5
	// nsfwLevelBlocked is NsfwLevel.Blocked, inlined (not bound) by the storyline text helpers.
	nsfwLevelBlocked = "32"
)

// builder numbers the values of one statement in order of appearance.
type builder struct {
	args []any
}

func (b *builder) arg(v any) string {
	b.args = append(b.args, v)
	return "$" + strconv.Itoa(len(b.args))
}

// hostsSQL is queryHostsWithEntries (remix-gallery-hosts.cache.ts): the ids among ids with any
// placement of the surface.
func hostsSQL(ids []int) (string, []any) {
	b := &builder{}
	sql := `
      SELECT DISTINCT pl."targetId" AS "hostId"
      FROM "Placement" pl
      WHERE pl.surface = ` + b.arg(Surface) + `
        AND pl."targetType" = ` + b.arg(TargetType) + `
        AND pl."targetId" = ANY(` + b.arg(ids) + `::int[])
    `
	return sql, b.args
}

// hostIsMinor is hostIsMinor(alias) (remix-gallery.service.ts).
func hostIsMinor(alias string) string {
	t := `"` + alias + `"`
	return `((` + t + `.minor OR ` + t + `."acceptableMinor" OR ` + t + `."needsReview" = 'minor') IS TRUE)`
}

// imageNotRestricted is imageNotRestrictedSql() with no viewer (src/server/common/image-visibility.ts).
func (b *builder) imageNotRestricted() string {
	return `((i."nsfwLevel" & ` + b.arg(nsfwBrowsingLevelsFlag) + `) = 0 OR NOT i."modelRestricted")`
}

// hostRef writes the host image's reference into a fragment where Node interpolates `host`: a column
// (the same text at each use) or a bound id (a new parameter at each use, as Prisma.sql binds each
// interpolation of a value).
type hostRef func() string

// column is a hostRef naming a column.
func column(c string) hostRef { return func() string { return c } }

// bound is a hostRef binding id afresh at each use.
func (b *builder) bound(id int) hostRef { return func() string { return b.arg(id) } }

// minorHostCeiling is minorHostCeiling(host).
func (b *builder) minorHostCeiling(host hostRef) string {
	return `
        AND (
          i."nsfwLevel" <= ` + b.arg(minorHostMaxLevel) + `
          OR NOT EXISTS (
            SELECT 1 FROM "Image" h WHERE h.id = ` + host() + ` AND ` + hostIsMinor("h") + `
          )
        )`
}

// hostContentBand is hostContentBand(host).
func (b *builder) hostContentBand(host hostRef) string {
	return `
        AND (
          COALESCE(
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              WHERE s.surface = ` + b.arg(Surface) + ` AND s."entityType" = 'image'
                AND s."entityId" = ` + host() + `),
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              JOIN "Image" hp ON hp.id = ` + host() + `
              WHERE s.surface = ` + b.arg(Surface) + ` AND s."entityType" = 'post'
                AND s."entityId" = hp."postId"),
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              JOIN "Image" hu ON hu.id = ` + host() + `
              WHERE s.surface = ` + b.arg(Surface) + ` AND s."entityType" = 'user'
                AND s."entityId" = hu."userId"),
            ` + b.arg(defaultContentRule) + `
          ) = 'any'
          OR i."nsfwLevel" <= (SELECT h."nsfwLevel" FROM "Image" h WHERE h.id = ` + host() + `)
        )`
}

// hostGalleryOpen is hostGalleryOpen(host).
func (b *builder) hostGalleryOpen(host hostRef) string {
	return `
        COALESCE(
          (SELECT s.mode FROM "PlacementSpace" s
            WHERE s.surface = ` + b.arg(Surface) + ` AND s."entityType" = 'image'
              AND s."entityId" = ` + host() + `),
          (SELECT s.mode FROM "PlacementSpace" s
            JOIN "Image" hp ON hp.id = ` + host() + `
            WHERE s.surface = ` + b.arg(Surface) + ` AND s."entityType" = 'post'
              AND s."entityId" = hp."postId"),
          (SELECT s.mode FROM "PlacementSpace" s
            JOIN "Image" hu ON hu.id = ` + host() + `
            WHERE s.surface = ` + b.arg(Surface) + ` AND s."entityType" = 'user'
              AND s."entityId" = hu."userId"),
          ` + b.arg(defaultMode) + `
        ) <> 'off'`
}

// postedImageIsVisible is postedImageIsVisible(levels, host). The Availability value is bound as text
// and cast twice (`::text::"Availability"`): the driver here cannot encode a string for an enum
// parameter it has no type for, and Node's single cast binds the same value (NodeText undoes it).
func (b *builder) postedImageIsVisible(levels int, host hostRef) string {
	return `
        AND p."publishedAt" IS NOT NULL
        AND p."publishedAt" < now()
        AND p."availability" != ` + b.arg(availabilityPrivate) + `::text::"Availability"
        AND i.ingestion = 'Scanned'
        AND i."needsReview" IS NULL
        AND NOT i."tosViolation"
        AND NOT i.minor
        AND NOT i."acceptableMinor"
        AND NOT i.poi
        AND (i."nsfwLevel" & ` + b.arg(levels) + `) != 0
        AND i."nsfwLevel" != 0
        AND ` + b.imageNotRestricted() + b.minorHostCeiling(host) + b.hostContentBand(host)
}

// entryIsVisible is entryIsVisible(levels, host).
func (b *builder) entryIsVisible(levels int, host hostRef) string {
	return `
        AND pl.status = 'approved'` + b.postedImageIsVisible(levels, host)
}

// entriesSQL is getRemixEntrySummaries' statement over ids (each one host with any placement, in the
// order Node lists them: `IN (${Prisma.join(ids)})` binds one value per id).
func entriesSQL(ids []int, levels int) (string, []any) {
	b := &builder{}
	var sb strings.Builder
	sb.WriteString(`
    WITH visible AS (
      SELECT
        pl."targetId" AS "hostId",
        i.id AS "imageId",
        i.url,
        i.type,
        i."nsfwLevel",
        u.username,
        row_number() OVER (
          PARTITION BY pl."targetId"
          ORDER BY
            (pl.data ->> 'pinnedAt' IS NOT NULL) DESC,
            COALESCE((pl.data ->> 'position')::int, 2147483647) ASC,
            pl.id DESC
        ) AS rn,
        count(*) OVER (PARTITION BY pl."targetId") AS total
      FROM "Placement" pl
      JOIN "Image" i ON i.id = (pl.data ->> 'imageId')::int
      LEFT JOIN "Post" p ON p.id = i."postId"
      LEFT JOIN "User" u ON u.id = i."userId"
      WHERE pl.surface = `)
	sb.WriteString(b.arg(Surface))
	sb.WriteString(`
        AND pl."targetType" = `)
	sb.WriteString(b.arg(TargetType))
	sb.WriteString(`
        AND pl."targetId" IN (`)
	for i, id := range ids {
		if i > 0 {
			sb.WriteString(",")
		}
		sb.WriteString(b.arg(id))
	}
	sb.WriteString(`)`)
	sb.WriteString(b.entryIsVisible(levels, column(`pl."targetId"`)))
	sb.WriteString(`
    )
    SELECT "hostId", "imageId", url, type, "nsfwLevel", username, total
    FROM visible
    WHERE rn <= `)
	sb.WriteString(b.arg(CardThumbs))
	sb.WriteString(`
    ORDER BY "hostId", rn
  `)
	return sb.String(), b.args
}

// storyLevel is storyLevelSql (storyLevelText over `st` and `rp`, with raiseNsfwLevelText('lv.l',
// 'lv.f') inlined; storyline-visibility.sql.ts, rated-entity-sql.ts).
const storyLevel = `(SELECT (CASE WHEN lv.l = 0 OR lv.f = 0 THEN lv.l WHEN (lv.l & ~(lv.f - 1)) = 0 THEN lv.f ELSE lv.l & ~(lv.f - 1) END)
  FROM (SELECT COALESCE(NULLIF(NULLIF(rp."nsfwLevel", 0), ` + nsfwLevelBlocked + `), st."maxNsfwLevel") AS l,
    COALESCE(st."moderatorNsfwLevel", st."nsfwLevel") AS f) lv)`

// storylineRootVisible is storylineRootVisibleSql (storylineRootVisibleText over rc, rp, ru).
const storylineRootVisible = `(rp.id IS NOT NULL AND rc."removedAt" IS NULL
  AND rp."tosViolation" = false AND ru."bannedAt" IS NULL AND ru."deletedAt" IS NULL
  AND rp."nsfwLevel" NOT IN (0, ` + nsfwLevelBlocked + `) AND rp."publishedAt" < now())`

// storylineCeiling is storylineCeilingSql.
func (b *builder) storylineCeiling() string {
	return `(CASE WHEN st."minorByScan" THEN LEAST(st."maxNsfwLevel", ` + b.arg(storylineMinorCeiling) + `) ELSE st."maxNsfwLevel" END)`
}

// storylinesSQL is getSparkStorylineSummaries' statement: ids are the request's int4 ids (deduplicated,
// in order), excluded the viewer's excluded user ids (getViewerExcludedIds, in Set order).
func storylinesSQL(ids []int, levels int, excluded []int) (string, []any) {
	b := &builder{}
	var sb strings.Builder
	sb.WriteString(`
    WITH listed AS (
      SELECT st.id AS "storylineId", st.title, st."sparkImageId" AS "hostId", u.username,
        row_number() OVER (PARTITION BY st."sparkImageId" ORDER BY st.id DESC) AS rn,
        count(*) OVER (PARTITION BY st."sparkImageId") AS total
      FROM "Storyline" st
      JOIN "Image" h ON h.id = st."sparkImageId"
      JOIN "User" u ON u.id = st."userId"
      JOIN "StorylineChapter" rc ON rc."storylineId" = st.id AND rc.depth = 0
      LEFT JOIN "Post" rp ON rp.id = rc."postId"
      LEFT JOIN "User" ru ON ru.id = rp."userId"
      WHERE st."sparkImageId" = ANY(`)
	sb.WriteString(b.arg(ids))
	sb.WriteString(`::int[])
        AND st."tosViolation" = false
        AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL
        AND `)
	sb.WriteString(storylineRootVisible)
	sb.WriteString(`
        AND (`)
	sb.WriteString(storyLevel)
	sb.WriteString(` & `)
	sb.WriteString(b.arg(levels))
	sb.WriteString(`::int) <> 0
        AND st."userId" <> ALL(`)
	sb.WriteString(b.arg(excluded))
	sb.WriteString(`::int[])
        AND NOT EXISTS (
          SELECT 1 FROM "UserEngagement" blk
          WHERE blk.type = 'Block'
            AND ((blk."userId" = h."userId" AND blk."targetUserId" = st."userId")
              OR (blk."userId" = st."userId" AND blk."targetUserId" = h."userId"))
        )
        AND `)
	sb.WriteString(b.hostGalleryOpen(column(`st."sparkImageId"`)))
	sb.WriteString(`
    )
    SELECT l."storylineId", l.title, l."hostId", l.username, l.total, pv.previews
    FROM listed l
    JOIN "Storyline" st ON st.id = l."storylineId"
    CROSS JOIN LATERAL (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object('url', f.url, 'type', f.type, 'nsfwLevel', f."nsfwLevel")
        ORDER BY f.depth, f."chapterId"), '[]'::jsonb) AS previews
      FROM (
        SELECT * FROM (
          SELECT DISTINCT ON (c.id) c.id AS "chapterId", c.depth, i.url, i.type, i."nsfwLevel"
          FROM "StorylineChapter" c
          JOIN "Post" p ON p.id = c."postId"
          JOIN "User" cu ON cu.id = p."userId"
          JOIN "Image" i ON i."postId" = p.id
          WHERE c."storylineId" = st.id
            AND c."removedAt" IS NULL
            AND p."tosViolation" = false
            AND cu."bannedAt" IS NULL AND cu."deletedAt" IS NULL
            AND p."userId" <> ALL(`)
	sb.WriteString(b.arg(excluded))
	sb.WriteString(`::int[])
            AND (p."nsfwLevel" & ~(`)
	sb.WriteString(b.storylineCeiling())
	sb.WriteString(` * 2 - 1)) = 0
            AND (i."nsfwLevel" & ~(`)
	sb.WriteString(b.storylineCeiling())
	sb.WriteString(` * 2 - 1)) = 0`)
	sb.WriteString(b.postedImageIsVisible(levels, column(`l."hostId"`)))
	sb.WriteString(`
          ORDER BY c.id, i.index NULLS LAST, i.id
        ) firsts
        ORDER BY depth, "chapterId"
        LIMIT `)
	sb.WriteString(b.arg(sparkStorylinePreviews))
	sb.WriteString(`
      ) f
    ) pv
    WHERE l.rn <= `)
	sb.WriteString(b.arg(CardThumbs))
	sb.WriteString(`
    ORDER BY l."hostId", l.rn
  `)
	return sb.String(), b.args
}

// NormalizeSQL is the form two statements are compared in: `--` comments dropped (to the end of their
// line), then every whitespace character. Used on both sides of the SQL golden.
func NormalizeSQL(sql string) string {
	var out strings.Builder
	for _, line := range strings.Split(sql, "\n") {
		if i := strings.Index(line, "--"); i >= 0 {
			line = line[:i]
		}
		for _, r := range line {
			if r == ' ' || r == '\t' || r == '\r' {
				continue
			}
			out.WriteRune(r)
		}
	}
	return out.String()
}

// NodeText is a statement of this package as Node writes it: an enum value's text cast (`$n::text::"E"`,
// where Node writes `$n::"E"`: postedImageIsVisible's Availability, hostIsShowable's ingestion states) is
// the one place the text differs.
func NodeText(sql string) string {
	return strings.ReplaceAll(sql, `::text::"`, `::"`)
}
