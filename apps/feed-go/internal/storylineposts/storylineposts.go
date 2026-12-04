// Package storylineposts answers `storyline.getForPosts` (getStorylinesForPosts,
// src/server/services/storyline.service.ts): for a page of posts, the storyline each is a chapter of,
// for the storyline pill on cards, leaving out a post whose storyline is hidden from the viewer or that
// is outside their browsing level. It reads the replica with Node's own statements (the Kysely reads of
// hot-reads-8, and the participation statement) and the viewer's hidden-preferences hash; it writes
// nothing. DESIGN.md §28.
package storylineposts

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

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
	// Kysely reports whether the Node app's `kysely-hot-reads-8` flag is known to be on, so Node reads
	// the chapters with the Kysely statements this package sends (flipt.Switch.On; nil: never). The
	// route hands the request back otherwise.
	Kysely func() bool
}

// Input is a parsed getStorylinesForPostsSchema input.
type Input struct {
	// PostIDs are `postIds` as sent (duplicates kept, as Node binds them).
	PostIDs []int
	// Level is `browsingLevel` as sent (nil: absent).
	Level *int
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

// errStub is the red commit's answer: the port lands in the next commit.
var errStub = fallback.New("storyline-posts-unported")

// ParseInput is a stub (red commit).
func ParseInput(map[string]any) (Input, error) { return Input{}, errStub }

// ReaderLevel is a stub (red commit).
func ReaderLevel(*int, int, bool, func() int) int { return 0 }

// ChaptersSQL is a stub (red commit).
func ChaptersSQL([]int) (string, []any) { return "", nil }

// StorylinesSQL is a stub (red commit).
func StorylinesSQL([]int) (string, []any) { return "", nil }

// RootsSQL is a stub (red commit).
func RootsSQL([]int) (string, []any) { return "", nil }

// PostsSQL is a stub (red commit).
func PostsSQL([]int) (string, []any) { return "", nil }

// ParticipatingSQL is a stub (red commit).
func ParticipatingSQL([]int, int) (string, []any) { return "", nil }

// readChapters is a stub (red commit).
func readChapters(context.Context, Querier, []int) ([]chapter, error) { return nil, errStub }

// rootHidden is a stub (red commit).
func rootHidden(*root, time.Time) bool { return false }

// raiseLevel is a stub (red commit).
func raiseLevel(int, int) int { return 0 }

// storyOutsideLevel is a stub (red commit).
func storyOutsideLevel(*storyline, int) bool { return false }

// levelAllowed is a stub (red commit).
func levelAllowed(int, int) bool { return false }

// Serve is a stub (red commit).
func Serve(context.Context, *Deps, Request) (superjson.Object, error) { return nil, errStub }

// Keep the stub's types and imports in use until the port lands.
var (
	_ = browsing.PG
	_ pgx.Rows
	_ = maxSafeInteger
	_ = maxExcluded
	_ = minorCeiling
	_ = nsfwBlocked
)
