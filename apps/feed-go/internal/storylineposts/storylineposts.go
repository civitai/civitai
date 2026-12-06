// Package storylineposts answers `storyline.getForPosts` (getStorylinesForPosts,
// src/server/services/storyline.service.ts): for a page of posts, the storyline each is a chapter of,
// for the storyline pill on cards, leaving out a post whose storyline is hidden from the viewer or that
// is outside their browsing level. It reads the replica with Node's own statements (the Kysely reads of
// hot-reads-8, and the participation statement) and the viewer's hidden-preferences hash; it writes
// nothing. DESIGN.md §29.
package storylineposts

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// MaxIDs is STORYLINE_FOR_POSTS_MAX (src/server/schema/storyline.schema.ts): the schema's `.max`.
const MaxIDs = 100

// maxSafeInteger is Number.MAX_SAFE_INTEGER: past it a JSON number is not the integer its digits spell.
const maxSafeInteger = 1<<53 - 1

// maxExcluded is MAX_EXCLUDED_USER_IDS (src/server/utils/excluded-user-ids.ts): getBlockedPairIds keeps
// at most this many distinct blocked ids.
const maxExcluded = 30000

// minorCeiling is STORYLINE_MINOR_CEILING (= MINOR_CONTENT_MAX_LEVEL, PG13): remixgallery's
// storylineMinorCeiling, the same constant.
const minorCeiling = browsing.PG13

// nsfwBlocked is NsfwLevel.Blocked.
const nsfwBlocked = browsing.Blocked

// Hand-back reasons of this package (the route's own are in internal/server/storylineposts.go).
const (
	// ReasonID: a post id past int4. The schema takes any positive safe integer; Node binds it in the
	// chapters statement, which Postgres refuses (a 500), not modelled.
	ReasonID = "storyline-posts-id"
	// ReasonHiddenPrefsMiss: the viewer's hidden or blocked users not cached (Node reads the database
	// and fills the hash; never done here). Read only where the answer depends on them.
	ReasonHiddenPrefsMiss = "storyline-posts-hidden-prefs-miss"
	// ReasonHiddenPrefsFailed: the hash could not be read.
	ReasonHiddenPrefsFailed = "storyline-posts-hidden-prefs-failed"
	// ReasonExcludedCap: more than MAX_EXCLUDED_USER_IDS distinct blocked ids, where Node's cap could
	// drop some.
	ReasonExcludedCap = "storyline-posts-excluded-cap"
	// ReasonValue: a title superjson writes otherwise than the writer here (U+2028, U+2029 or invalid
	// UTF-8).
	ReasonValue = "storyline-posts-value"
)

// Querier runs one statement on the replica (the Kysely read pool's database, and dbRead's).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// HiddenPrefs reads a viewer's hidden users and both block lists (modelfeed.PackedHiddenPrefs.Lists:
// HiddenUsers, BlockedByUsers and BlockedUsers.getCached, each in its cached order), ok false when any
// of the three is not cached.
type HiddenPrefs interface {
	Lists(ctx context.Context, userID int) (hidden, blockedBy, blocked []int, ok bool, err error)
}

// Deps are what Serve reads.
type Deps struct {
	// Replica answers the statements (Kysely's four and the participation statement).
	Replica Querier
	// Hidden reads the viewer's excluded users (nil: every request that needs them is handed back).
	Hidden HiddenPrefs
}

// Input is a parsed getStorylinesForPostsSchema input.
type Input struct {
	// PostIDs are `postIds` as sent (duplicates kept, as Node binds them).
	PostIDs []int
	// Level is `browsingLevel` as sent (nil: absent).
	Level *int
}

// transportKeys are the keys the site's tRPC client adds to a signed-in browser's object input
// (`authed`, authedCacheBypassLink) that getStorylinesForPostsSchema strips, whatever their value.
var transportKeys = map[string]bool{"authed": true}

// ParseInput reads the input getStorylinesForPostsSchema accepts (raw is trpc.ParseInput's, numbers
// as json.Number). Handed back:
//
//   - `input-unknown-key`: a key other than `postIds`, `browsingLevel` and `authed` (zod strips it;
//     the client never sends one). `authed`, the key the site's tRPC client adds to a signed-in
//     browser's input (authedCacheBypassLink), is ignored (transportKeys): the schema strips it too;
//   - `input-invalid`: `postIds` absent or not an array of at most MaxIDs positive integers (one past
//     Number.MAX_SAFE_INTEGER included); a `browsingLevel` that is not a JSON number, or not an integer
//     from 0 to 2^31-1 (the middleware turns a numeric string into a number and JS bitwise reads a level
//     past int32 modulo 2^32: neither is modelled);
//   - ReasonID: a post id past int4.
func ParseInput(raw map[string]any) (Input, error) {
	for k := range raw {
		if k != "postIds" && k != "browsingLevel" && !transportKeys[k] {
			return Input{}, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	list, ok := raw["postIds"].([]any)
	if !ok || len(list) > MaxIDs {
		return Input{}, fallback.New("input-invalid")
	}
	in := Input{PostIDs: make([]int, len(list))}
	past := false
	for i, v := range list {
		f, ok := number(v)
		if !ok || f != math.Trunc(f) || f < 1 || f > maxSafeInteger {
			return Input{}, fallback.New("input-invalid")
		}
		if f > math.MaxInt32 {
			past = true
		}
		in.PostIDs[i] = int(f)
	}
	if v, present := raw["browsingLevel"]; present {
		f, ok := number(v)
		if !ok || f != math.Trunc(f) || f < 0 || f > math.MaxInt32 {
			return Input{}, fallback.New("input-invalid")
		}
		l := int(f)
		in.Level = &l
	}
	if past {
		return Input{}, fallback.New(ReasonID)
	}
	return in, nil
}

// number is a JSON number's finite value.
func number(v any) (float64, bool) {
	switch t := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(t), 64)
		return f, err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	case float64:
		return t, !math.IsInf(t, 0) && !math.IsNaN(t)
	}
	return 0, false
}

// ReaderLevel is the level getStorylinesForPosts is called with for a signed-in viewer who is not a
// moderator: applyDomainFeature on the raw input (stripBlockedForNonModerator, then, where the domain
// has a cap, clampToDomainCap: an absent level becomes the cap), then storylineReaderLevel
// (resolveRequestBrowsingLevels: an absent level is the viewer's getRequestBrowsingLevel, saved, held
// to the cap again; then viewerBrowsingLevel, held to SFW on the green domain). domainCap 0 is no cap;
// saved is called only when the level is absent and nothing caps it.
func ReaderLevel(requested *int, domainCap int, green bool, saved func() int) int {
	level, set := 0, requested != nil
	if set {
		level = browsing.OnlySelectable(*requested)
	}
	if domainCap != 0 {
		level, set = browsing.ClampToCap(level, domainCap), true
	}
	if !set {
		level = saved()
	}
	if domainCap != 0 {
		level = browsing.ClampToCap(level, domainCap)
	}
	if green {
		level &= browsing.SFWLevels
	}
	return level
}

// Request is one call.
type Request struct {
	// PostIDs are the input's ids as sent.
	PostIDs []int
	// Level is ReaderLevel for the request.
	Level int
	// ViewerID is the signed-in viewer. A moderator, an API key's user, a banned session and a
	// signed-out caller are the route's to hand back.
	ViewerID int
	// Now is the instant chapter 1's publication is judged at (getStorylineRootHiddenReason's `now`).
	Now time.Time
}

// The Kysely statements (packages/civitai-db-queries/src/hot-reads-8.db.ts) as Kysely compiles them:
// one `$n` per value, in order of appearance, a list as `($1, $2)`.
const (
	chaptersSelect   = `select "StorylineChapter"."id", "StorylineChapter"."postId", "StorylineChapter"."depth", "StorylineChapter"."removedAt", "StorylineChapter"."storylineId" from "StorylineChapter" where "StorylineChapter"."postId" in `
	storylinesSelect = `select "Storyline"."id", "Storyline"."title", "Storyline"."userId", "Storyline"."maxNsfwLevel", "Storyline"."minorByScan", "Storyline"."tosViolation", "Storyline"."nsfwLevel", "Storyline"."moderatorNsfwLevel", "User"."bannedAt" as "ownerBannedAt", "User"."deletedAt" as "ownerDeletedAt" from "Storyline" inner join "User" on "User"."id" = "Storyline"."userId" where "Storyline"."id" in `
	rootsSelect      = `select "StorylineChapter"."id", "StorylineChapter"."postId", "StorylineChapter"."removedAt", "StorylineChapter"."storylineId" from "StorylineChapter" where "StorylineChapter"."depth" = $1 and "StorylineChapter"."storylineId" in `
	postsSelect      = `select "Post"."id", "Post"."nsfwLevel", "Post"."userId", "Post"."tosViolation", "Post"."publishedAt", "User"."bannedAt" as "authorBannedAt", "User"."deletedAt" as "authorDeletedAt" from "Post" inner join "User" on "User"."id" = "Post"."userId" where "Post"."id" in `
)

// inList is Kysely's `in` list over ids, its placeholders numbered from first, and the ids as args.
func inList(ids []int, first int, args []any) (string, []any) {
	var sb strings.Builder
	sb.WriteByte('(')
	for i, id := range ids {
		if i > 0 {
			sb.WriteString(", ")
		}
		sb.WriteString("$" + strconv.Itoa(first+i))
		args = append(args, id)
	}
	sb.WriteByte(')')
	return sb.String(), args
}

// ChaptersSQL is listStorylineChaptersByPostIds.
func ChaptersSQL(postIDs []int) (string, []any) {
	list, args := inList(postIDs, 1, nil)
	return chaptersSelect + list, args
}

// StorylinesSQL is listStorylinesWithOwner.
func StorylinesSQL(ids []int) (string, []any) {
	list, args := inList(ids, 1, nil)
	return storylinesSelect + list, args
}

// RootsSQL is listStorylineRootChapters: depth 0 is bound first.
func RootsSQL(ids []int) (string, []any) {
	list, args := inList(ids, 2, []any{0})
	return rootsSelect + list, args
}

// PostsSQL is listStorylinePostsWithAuthor.
func PostsSQL(ids []int) (string, []any) {
	list, args := inList(ids, 1, nil)
	return postsSelect + list, args
}

// participatingSQL is getParticipatingStorylineIds' statement as Prisma.sql builds it (the viewer's id
// bound at each of its two uses, the ids as one int[] value).
const participatingSQL = `
    SELECT t.id AS "storylineId" FROM unnest($1::int[]) AS t(id)
    WHERE (EXISTS (
    SELECT 1 FROM "StorylineCollaborator" psc
    WHERE psc."storylineId" = t.id AND psc."userId" = $2
      AND psc."acceptedAt" IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM "StorylineChapter" psch
    WHERE psch."storylineId" = t.id AND psch."userId" = $3
      AND psch."removedAt" IS NULL AND EXISTS (
    SELECT 1 FROM "Post" pp WHERE pp.id = psch."postId" AND pp."tosViolation" = false
  )
  ))
  `

// ParticipatingSQL is getParticipatingStorylineIds' statement over ids for viewerID.
func ParticipatingSQL(ids []int, viewerID int) (string, []any) {
	arr := make([]int32, len(ids))
	for i, id := range ids {
		arr[i] = int32(id) //nolint:gosec // G115: storyline ids are int4 column values
	}
	return participatingSQL, []any{arr, viewerID, viewerID}
}

// post is a post as the chapter read joins it (with its author's ban and deletion).
type post struct {
	id           int
	nsfwLevel    int
	userID       int
	tosViolation bool
	publishedAt  *time.Time
	banned       bool
	deleted      bool
}

// root is a storyline's chapter 1.
type root struct {
	postID  *int
	removed bool
	post    *post
}

// storyline is a chapter's storyline with its owner's ban and deletion and its chapter 1.
type storyline struct {
	id                 int
	title              string
	userID             int
	maxNsfwLevel       int
	minorByScan        bool
	tosViolation       bool
	nsfwLevel          int
	moderatorNsfwLevel *int
	ownerBanned        bool
	ownerDeleted       bool
	root               *root
}

// chapter is one row readStorylineChaptersForPostsViaKysely returns.
type chapter struct {
	id        int
	postID    *int
	depth     int
	removed   bool
	storyline *storyline
	post      *post
}

type chapterRow struct {
	id, depth, storylineID int
	postID                 *int
	removed                bool
}

type rootRow struct {
	postID      *int
	removed     bool
	storylineID int
}

// readChapters is readStorylineChaptersForPostsViaKysely: the chapters of postIDs, then the storylines
// (with their owners) and their first chapters together, then every post those chapters name. Each
// chapter keeps the row order of the first statement; one whose storyline is gone is left out.
func readChapters(ctx context.Context, q Querier, postIDs []int) ([]chapter, error) {
	if len(postIDs) == 0 {
		return nil, nil
	}
	var rows []chapterRow
	sql, args := ChaptersSQL(postIDs)
	err := query(ctx, q, sql, args, func(r pgx.Rows) error {
		var c chapterRow
		var removedAt *time.Time
		if err := r.Scan(&c.id, &c.postID, &c.depth, &removedAt, &c.storylineID); err != nil {
			return err
		}
		c.removed = removedAt != nil
		rows = append(rows, c)
		return nil
	})
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	ids := make([]int, len(rows))
	for i, c := range rows {
		ids[i] = c.storylineID
	}
	ids = unique(ids)
	storylines := map[int]*storyline{}
	var roots []rootRow
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		sql, args := StorylinesSQL(ids)
		return query(gctx, q, sql, args, func(r pgx.Rows) error {
			var (
				s                   storyline
				bannedAt, deletedAt *time.Time
			)
			if err := r.Scan(&s.id, &s.title, &s.userID, &s.maxNsfwLevel, &s.minorByScan, &s.tosViolation,
				&s.nsfwLevel, &s.moderatorNsfwLevel, &bannedAt, &deletedAt); err != nil {
				return err
			}
			s.ownerBanned, s.ownerDeleted = bannedAt != nil, deletedAt != nil
			storylines[s.id] = &s
			return nil
		})
	})
	g.Go(func() error {
		sql, args := RootsSQL(ids)
		return query(gctx, q, sql, args, func(r pgx.Rows) error {
			var (
				rr        rootRow
				id        int
				removedAt *time.Time
			)
			if err := r.Scan(&id, &rr.postID, &removedAt, &rr.storylineID); err != nil {
				return err
			}
			rr.removed = removedAt != nil
			roots = append(roots, rr)
			return nil
		})
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	var readPosts []int
	for _, c := range rows {
		if c.postID != nil {
			readPosts = append(readPosts, *c.postID)
		}
	}
	for _, r := range roots {
		if r.postID != nil {
			readPosts = append(readPosts, *r.postID)
		}
	}
	readPosts = unique(readPosts)
	posts := map[int]*post{}
	if len(readPosts) > 0 {
		sql, args := PostsSQL(readPosts)
		err := query(ctx, q, sql, args, func(r pgx.Rows) error {
			var (
				p                   post
				bannedAt, deletedAt *time.Time
			)
			if err := r.Scan(&p.id, &p.nsfwLevel, &p.userID, &p.tosViolation, &p.publishedAt, &bannedAt, &deletedAt); err != nil {
				return err
			}
			p.banned, p.deleted = bannedAt != nil, deletedAt != nil
			posts[p.id] = &p
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	// new Map(roots.map(...)): a storyline's last root row wins.
	rootOf := map[int]rootRow{}
	for _, r := range roots {
		rootOf[r.storylineID] = r
	}
	// Each storyline's root is read once; every chapter shares the storyline (Node gives each its own
	// objects, which nothing here mutates).
	for id, s := range storylines {
		if r, ok := rootOf[id]; ok {
			rt := &root{postID: r.postID, removed: r.removed}
			if r.postID != nil {
				rt.post = posts[*r.postID]
			}
			s.root = rt
		}
	}
	out := make([]chapter, 0, len(rows))
	for _, c := range rows {
		s, ok := storylines[c.storylineID]
		if !ok {
			continue
		}
		ch := chapter{id: c.id, postID: c.postID, depth: c.depth, removed: c.removed, storyline: s}
		if c.postID != nil {
			ch.post = posts[*c.postID]
		}
		out = append(out, ch)
	}
	return out, nil
}

// query runs sql and hands each row to scan.
func query(ctx context.Context, q Querier, sql string, args []any, scan func(pgx.Rows) error) error {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := scan(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

// unique is `[...new Set(ids)]` (lodash uniq): each id once, first occurrence first.
func unique(ids []int) []int {
	seen := make(map[int]bool, len(ids))
	out := make([]int, 0, len(ids))
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

// chapterRemoved is isStorylineChapterRemoved: removed itself, or its post taken down or its author
// banned or gone.
func chapterRemoved(p *post, removed bool) bool {
	return removed || p.tosViolation || p.banned || p.deleted
}

// rootHidden is `rootHiddenReason(storyline.chapters[0]) != null` (getStorylineRootHiddenReason) at
// now: no chapter 1 is not hidden by it; a chapter 1 without its post, removed, or Blocked is
// 'removed'; one not published before now 'unpublished'; one unrated 'pendingRating'.
func rootHidden(r *root, now time.Time) bool {
	if r == nil {
		return false
	}
	p := r.post
	if p == nil || chapterRemoved(p, r.removed) || p.nsfwLevel == nsfwBlocked {
		return true
	}
	if p.publishedAt == nil || !p.publishedAt.Before(now) {
		return true
	}
	return p.nsfwLevel == 0
}

// outsideLevel is outsideBrowsingLevel: a rated level with nothing in common with the reader's.
func outsideLevel(nsfwLevel, level int) bool {
	return nsfwLevel != 0 && nsfwLevel&level == 0
}

// raiseLevel is raiseNsfwLevel: the flags of level at or above floor, or floor when it has none.
func raiseLevel(level, floor int) int {
	if level == 0 || floor == 0 {
		return level
	}
	if v := level &^ (floor - 1); v != 0 {
		return v
	}
	return floor
}

// storyOutsideLevel is isStorylineOutsideLevel for a viewer who is not its owner (nor a moderator):
// chapter 1's level (0 for a Blocked or missing one), else the ceiling, raised to the title's rating.
func storyOutsideLevel(s *storyline, level int) bool {
	rootLevel := 0
	if s.root != nil && s.root.post != nil && s.root.post.nsfwLevel != nsfwBlocked {
		rootLevel = s.root.post.nsfwLevel
	}
	if rootLevel == 0 {
		rootLevel = s.maxNsfwLevel
	}
	floor := s.nsfwLevel
	if s.moderatorNsfwLevel != nil {
		floor = *s.moderatorNsfwLevel
	}
	return outsideLevel(raiseLevel(rootLevel, floor), level)
}

// ceiling is storylineCeiling.
func ceiling(s *storyline) int {
	if s.minorByScan {
		return min(s.maxNsfwLevel, minorCeiling)
	}
	return s.maxNsfwLevel
}

// severity is browsingLevelBitsBySeverity: the most severe first.
var severity = []int{browsing.Blocked, browsing.XXX, browsing.X, browsing.R, browsing.PG13, browsing.PG}

// levelAllowed is storylineLevelAllowed: a rated post whose most severe level is not Blocked and is at
// most the ceiling.
func levelAllowed(postLevel, maxNsfwLevel int) bool {
	if postLevel == 0 {
		return false
	}
	highest := 0
	for _, bit := range severity {
		if postLevel&bit != 0 {
			highest = bit
			break
		}
	}
	if highest == 0 || highest == nsfwBlocked {
		return false
	}
	return highest <= maxNsfwLevel
}

// excluded is getViewerExcludedIds as a set: the hidden users, and the blocked-by and blocked users
// as getBlockedPairIds bounds them. More than maxExcluded distinct blocked ids is ReasonExcludedCap.
func excluded(ctx context.Context, d *Deps, viewerID int) (map[int]bool, error) {
	if d.Hidden == nil {
		return nil, fallback.New(ReasonHiddenPrefsMiss)
	}
	hidden, blockedBy, blocked, ok, err := d.Hidden.Lists(ctx, viewerID)
	if err != nil {
		return nil, fallback.Wrap(ReasonHiddenPrefsFailed, err)
	}
	if !ok {
		return nil, fallback.New(ReasonHiddenPrefsMiss)
	}
	out := make(map[int]bool, len(hidden)+len(blockedBy)+len(blocked))
	pairs := 0
	for _, list := range [][]int{blockedBy, blocked} {
		for _, id := range list {
			if !out[id] {
				out[id] = true
				pairs++
			}
		}
	}
	if pairs > maxExcluded {
		return nil, fallback.New(ReasonExcludedCap)
	}
	for _, id := range hidden {
		out[id] = true
	}
	return out, nil
}

// participating is getParticipatingStorylineIds for a viewer who is not a moderator: of the chapters'
// storylines not owned by the viewer whose chapter 1 hides them, the ones the viewer participates in.
// No statement when there are none.
func participating(ctx context.Context, q Querier, chapters []chapter, viewerID int, now time.Time) (map[int]bool, error) {
	var ids []int
	for _, c := range chapters {
		if c.storyline.userID != viewerID && rootHidden(c.storyline.root, now) {
			ids = append(ids, c.storyline.id)
		}
	}
	out := map[int]bool{}
	ids = unique(ids)
	if len(ids) == 0 {
		return out, nil
	}
	sql, args := ParticipatingSQL(ids, viewerID)
	err := query(ctx, q, sql, args, func(r pgx.Rows) error {
		var id int
		if err := r.Scan(&id); err != nil {
			return err
		}
		out[id] = true
		return nil
	})
	return out, err
}

// pill is one post's answer.
type pill struct {
	chapterID, depth, storylineID int
	title                         string
}

// Serve answers the call as getStorylinesForPosts does for a signed-in viewer who is not a moderator:
// `{ [postId]: { chapterId, depth, storylineId, title } }`, post ids ascending (JS integer-key order).
// No ids is `{}` before anything is read. The chapters are read with the Kysely statements; the
// viewer's excluded users only when a chapter's answer depends on them (a chapter with its post, not
// removed, in a storyline the viewer does not own), and the participation statement only for the
// storylines it can change. Handed back: ReasonHiddenPrefsMiss, ReasonHiddenPrefsFailed,
// ReasonExcludedCap, ReasonValue. A failed statement is an error.
func Serve(ctx context.Context, d *Deps, req Request) (superjson.Object, error) {
	if len(req.PostIDs) == 0 {
		return superjson.Object{}, nil
	}
	chapters, err := readChapters(ctx, d.Replica, req.PostIDs)
	if err != nil {
		return nil, err
	}
	var blocked map[int]bool
	for _, c := range chapters {
		if c.post != nil && !chapterRemoved(c.post, c.removed) && c.storyline.userID != req.ViewerID {
			if blocked, err = excluded(ctx, d, req.ViewerID); err != nil {
				return nil, err
			}
			break
		}
	}
	joined, err := participating(ctx, d.Replica, chapters, req.ViewerID, req.Now)
	if err != nil {
		return nil, err
	}
	byPost := map[int]pill{}
	for _, c := range chapters {
		if c.postID == nil || c.post == nil {
			continue
		}
		if chapterRemoved(c.post, c.removed) {
			continue
		}
		s := c.storyline
		if s.userID != req.ViewerID {
			// isStorylineHidden.
			if s.root == nil || s.tosViolation || s.ownerBanned || s.ownerDeleted || blocked[s.userID] ||
				(rootHidden(s.root, req.Now) && !joined[s.id]) {
				continue
			}
			// isStorylineOutsideLevel.
			if storyOutsideLevel(s, req.Level) {
				continue
			}
		}
		// The post's own author is told it is a chapter whatever their level.
		if c.post.userID != req.ViewerID &&
			(c.post.nsfwLevel == 0 || outsideLevel(c.post.nsfwLevel, req.Level) || !levelAllowed(c.post.nsfwLevel, ceiling(s))) {
			continue
		}
		byPost[*c.postID] = pill{chapterID: c.id, depth: c.depth, storylineID: s.id, title: s.title}
	}
	return value(byPost)
}

// value is the answer: one member per post, ids ascending.
func value(byPost map[int]pill) (superjson.Object, error) {
	ids := make([]int, 0, len(byPost))
	for id := range byPost {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	out := make(superjson.Object, 0, len(ids))
	for _, id := range ids {
		p := byPost[id]
		if !utf8.ValidString(p.title) || strings.ContainsAny(p.title, "  ") {
			return nil, fallback.Newf(ReasonValue, "storyline %d title", p.storylineID)
		}
		out = append(out, superjson.Field{Key: strconv.Itoa(id), Val: superjson.Object{
			{Key: "chapterId", Val: p.chapterID},
			{Key: "depth", Val: p.depth},
			{Key: "storylineId", Val: p.storylineID},
			{Key: "title", Val: p.title},
		}})
	}
	return out, nil
}
