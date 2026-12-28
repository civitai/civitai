package commentv3

import (
	"strconv"
	"strings"
)

// The statements below are read.service.ts's, fragment for fragment and in the same order, so they
// number their parameters as Kysely does ($1, $2, … in order of appearance). The goldens
// (testdata/golden/comment-section) record the text Kysely compiled; the unit test compares each with
// this builder's, whitespace aside (normalizeSQL).

// stmt is one statement under construction: its text and its parameters.
type stmt struct {
	b    strings.Builder
	args []any
}

func (s *stmt) w(parts ...string) {
	for _, p := range parts {
		s.b.WriteString(p)
	}
}

// p appends a parameter and writes its placeholder.
func (s *stmt) p(v any) {
	s.args = append(s.args, v)
	s.b.WriteString("$")
	s.b.WriteString(strconv.Itoa(len(s.args)))
}

func (s *stmt) sql() string { return s.b.String() }

// intArray is `intArray`: the ids travel as one comma-joined string.
func (s *stmt) intArray(ids []int) {
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = strconv.Itoa(id)
	}
	s.w("string_to_array(")
	s.p(strings.Join(parts, ","))
	s.w(", ',')::int[]")
}

// pinnedAt is PINNED_AT: a tombstone is never pinned.
const pinnedAt = `(CASE WHEN c."deletedAt" IS NULL THEN c."pinnedAt" END)`

const timestampSec = `(c.metadata->>'timestampSec')::float8`

const createdAtKey = `to_char(c."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

// fallbackUserImageColumn is src/server/services/profile-picture-fallback.sql.ts's
// `fallbackUserImageColumn` (User aliased u): null when User.image names one of the user's own
// images under a review hold or a block marker. Held to Node by the goldens' statement text.
const fallbackUserImageColumn = `CASE WHEN (EXISTS (
    SELECT 1 FROM "Image" held
    WHERE held.id = u."profilePictureId"
      AND (held."needsReview" IS NOT NULL OR (held.ingestion::text = 'Blocked' OR held."nsfwLevel" = 32 OR held."blockedFor" IS NOT NULL))
      AND (length(held.url) > 0 AND strpos(replace(lower(u.image), '%2d', '-'), lower(held.url)) > 0)
  ) OR EXISTS (
    SELECT 1 FROM "Image" held
    WHERE (held."userId" = u.id AND held.url IN ((regexp_match(replace(lower(u.image), '%2d', '-'), '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'))[1], upper((regexp_match(replace(lower(u.image), '%2d', '-'), '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'))[1])))
      AND (held."needsReview" IS NOT NULL OR (held.ingestion::text = 'Blocked' OR held."nsfwLevel" = 32 OR held."blockedFor" IS NOT NULL))
  )) THEN NULL ELSE u.image END`

// columnsText is COLUMNS.
const columnsText = `c.id, c."parentId", c."replyToId", c.depth, c.content, c."createdAt", c."updatedAt",
  ` + createdAtKey + ` AS "createdAtKey",
  ` + pinnedAt + ` AS "pinnedAt", c.hidden, c."tosViolation", c.locked, c."reactionCount", c."deletedAt", c."userId",
  u.username, u."deletedAt" AS "userDeletedAt", ` + fallbackUserImageColumn + ` AS "userImage", ` +
	timestampSec + ` AS "timestampSec"`

// allowedTo is `allowedTo(v, alias)`: whether a row's ToS state and author let this viewer see it.
func (s *stmt) allowedTo(v Viewer, alias string) {
	s.w("(true\n    ")
	if !v.IsModerator {
		s.w("AND NOT ", alias, `."tosViolation"`)
		s.w("\n    AND NOT (", alias, `."hidden" AND EXISTS (
      SELECT 1 FROM "User" au WHERE au.id = `, alias, `."userId" AND au.muted))`)
	}
	s.w("\n    ")
	if len(v.ExcludedUserIDs) > 0 {
		s.w("AND ", alias, `."userId" <> ALL(`)
		s.intArray(v.ExcludedUserIDs)
		s.w(")")
	}
	s.w(")")
}

// liveTo is `liveTo(v, alias)`.
func (s *stmt) liveTo(v Viewer, alias string) {
	s.w(alias, `."deletedAt" IS NULL AND `)
	s.allowedTo(v, alias)
}

// visibleTo is `visibleTo(v)` (alias c, the only one these reads use): a live comment allowed on its
// own merits, or a deleted one still holding a live descendant reachable through comments the
// viewer may see.
func (s *stmt) visibleTo(v Viewer) {
	const alias = "c"
	col := func(name string) string { return alias + `."` + name + `"` }
	s.w("(")
	s.allowedTo(v, alias)
	s.w(" AND (", col("deletedAt"), ` IS NULL OR EXISTS (
    SELECT 1 FROM "CommentV3" d
     WHERE d."rootId" = `, col("rootId"), ` AND d.depth > `, col("depth"), ` AND d.path <@ `, col("path"), `
       AND `)
	s.liveTo(v, "d")
	s.w(`
       AND NOT EXISTS (
         SELECT 1 FROM "CommentV3" m
          WHERE m."rootId" = `, col("rootId"), ` AND m.depth > `, col("depth"), ` AND m.depth < d.depth
            AND m.path @> d.path AND NOT `)
	s.allowedTo(v, "m")
	s.w("))))")
}

// order is the sort's ORDER BY.
func (k Sort) order() string {
	switch k {
	case SortOldest:
		return `c."createdAt" ASC, c.id ASC`
	case SortNewest:
		return `c."createdAt" DESC, c.id DESC`
	default:
		return `c."reactionCount" DESC, c.id DESC`
	}
}

// after writes the keyset condition for rows after a parsed cursor (`afterCursor`).
func (s *stmt) after(k Sort, c cursor) {
	if c.start {
		s.w("true")
		return
	}
	switch k {
	case SortMostReactions:
		s.w(`(c."reactionCount", c.id) < (`)
		s.p(c.count)
		s.w("::int, ")
		s.p(c.id)
		s.w("::int)")
	default:
		op := ">"
		if k == SortNewest {
			op = "<"
		}
		createdAt := `c."createdAt"`
		if c.legacy {
			createdAt = `date_trunc('milliseconds', c."createdAt")`
		}
		s.w("(", createdAt, ", c.id) ", op, " (")
		s.p(c.key)
		s.w("::timestamptz, ")
		s.p(c.id)
		s.w("::int)")
	}
}

// topLevel is getCommentSection's `topLevel` condition.
func (s *stmt) topLevel(e Entity, v Viewer, hidden Hidden) {
	s.w(`c."entityType" = `)
	s.p(e.Type)
	s.w(`::"CommentEntityType" AND c."entityId" = `)
	s.p(e.ID)
	s.w("\n    AND c.\"parentId\" IS NULL AND ")
	s.visibleTo(v)
	s.w("\n    ")
	switch hidden {
	case HiddenExclude:
		s.w("AND NOT c.hidden")
	case HiddenOnly:
		s.w("AND c.hidden")
	}
}

const fromCommentsAndUsers = `FROM "CommentV3" c JOIN "User" u ON u.id = c."userId"`

// maxPinned is MAX_PINNED.
const maxPinned = 20

func pinnedStmt(e Entity, v Viewer, o SectionOptions) *stmt {
	s := &stmt{}
	s.w("SELECT ", columnsText, " ", fromCommentsAndUsers, "\n           WHERE ")
	s.topLevel(e, v, o.Hidden)
	s.w(` AND c."pinnedAt" IS NOT NULL AND c."deletedAt" IS NULL
           ORDER BY c."pinnedAt" DESC, c.id DESC LIMIT `)
	s.p(maxPinned)
	return s
}

func candidatesStmt(e Entity, v Viewer, o SectionOptions, c *cursor) *stmt {
	s := &stmt{}
	s.w("SELECT ", columnsText, " ", fromCommentsAndUsers, "\n       WHERE ")
	s.topLevel(e, v, o.Hidden)
	s.w(" AND ", pinnedAt, " IS NULL\n         ")
	if c != nil {
		s.w("AND ")
		s.after(o.Sort, *c)
	}
	s.w("\n       ORDER BY ", o.Sort.order(), " LIMIT ")
	s.p(o.Budget + 1)
	return s
}

func repliesStmt(rootIDs []int, v Viewer, o SectionOptions) *stmt {
	s := &stmt{}
	s.w("SELECT * FROM (\n        SELECT ", columnsText, `, c."rootId",
               row_number() OVER (PARTITION BY c."parentId" ORDER BY `, pinnedAt, " DESC NULLS LAST, ",
		o.Sort.order(), `) AS rn
          `, fromCommentsAndUsers, `
         WHERE c."rootId" = ANY(`)
	s.intArray(rootIDs)
	s.w(") AND c.depth BETWEEN 1 AND ")
	s.p(o.ReplyDepth)
	s.w("\n           AND ")
	s.visibleTo(v)
	s.w("\n      ) r WHERE r.rn <= ")
	s.p(o.RepliesPerParent)
	s.w("\n      ORDER BY r.depth, r.\"parentId\", r.rn")
	return s
}

func replyCountsStmt(ids []int, v Viewer) *stmt {
	s := &stmt{}
	s.w(`SELECT c."parentId", count(*)::int AS n FROM "CommentV3" c
       WHERE c."parentId" = ANY(`)
	s.intArray(ids)
	s.w(") AND ")
	s.visibleTo(v)
	s.w("\n       GROUP BY c.\"parentId\"")
	return s
}

func reactionCountsStmt(ids []int) *stmt {
	s := &stmt{}
	s.w(`SELECT x."commentId", x.reaction, count(*)::int AS n FROM "CommentV3Reaction" x
       WHERE x."commentId" = ANY(`)
	s.intArray(ids)
	s.w(") GROUP BY 1, 2")
	return s
}

func myReactionsStmt(ids []int, userID int) *stmt {
	s := &stmt{}
	s.w(`SELECT x."commentId", x.reaction FROM "CommentV3Reaction" x
           WHERE x."commentId" = ANY(`)
	s.intArray(ids)
	s.w(`) AND x."userId" = `)
	s.p(userID)
	return s
}

func countStmt(e Entity, v Viewer) *stmt {
	s := &stmt{}
	s.w(`SELECT count(*) FILTER (WHERE NOT c.hidden)::int AS visible,
           count(*) FILTER (WHERE c.hidden)::int AS hidden
      FROM "CommentV3" c
     WHERE c."entityType" = `)
	s.p(e.Type)
	s.w(`::"CommentEntityType" AND c."entityId" = `)
	s.p(e.ID)
	s.w("\n       AND c.\"parentId\" IS NULL AND ")
	s.visibleTo(v)
	return s
}

func lockStmt(e Entity) *stmt {
	s := &stmt{}
	s.w(`SELECT (SELECT ct.locked FROM "CommentTopic" ct
             WHERE ct."entityType" = `)
	s.p(e.Type)
	s.w(`::"CommentEntityType" AND ct."entityId" = `)
	s.p(e.ID)
	s.w(`) AS topic,
           false AS comment`)
	return s
}

// NormalizeSQL is normalizeSQL, for a test holding a statement this package sends to Node's text.
func NormalizeSQL(sql string) string { return normalizeSQL(sql) }

// normalizeSQL folds the whitespace a template's line breaks and empty fragments leave, so two texts
// that differ only there compare equal: runs of whitespace become one space, none after "(" or
// before ")", none at either end.
func normalizeSQL(sql string) string {
	var b strings.Builder
	space := false
	var last rune
	for _, r := range sql {
		switch r {
		case ' ', '\n', '\t', '\r':
			space = true
			continue
		}
		if space && b.Len() > 0 && r != ')' && last != '(' {
			b.WriteByte(' ')
		}
		space = false
		b.WriteRune(r)
		last = r
	}
	return b.String()
}
