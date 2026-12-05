// Package votabletags answers `tag.getVotableTags` for an image (getVotableTags, src/server/services/
// tag.service.ts, through getVotableTagsHandler): the tags shown under an image with their vote
// counts and the viewer's own vote. It runs the image's visibility statement Node runs
// (assertImageVisibleToViewer, commentv3.ImageVisibleOwner) and the owner block check from the
// viewer's cached blocked-by list, reads the image-tags cache Node reads (imageTagsCache, a
// createCachedObject) and, when that cache does not answer, the replica with Node's own lookup
// statement (listImageTagsForImages), then the viewer's votes (listImageTagVotes). It writes nothing:
// a miss looked up here is not written back. DESIGN.md §31.
package votabletags

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// Key is imageTagsCache's key (REDIS_KEYS.CACHES.IMAGE_TAGS): one entry per image, `${Key}:${id}`,
// idKey `imageId`, `{ imageId, tags: [...], cachedAt }` for an image with tag rows and `{ imageId,
// notFound: true, cachedAt }` for one without. ttl an hour, no stale-while-revalidate, a 15 s per-pod
// L1 in Node (not readable here), no compression.
const Key = hydrate.KeyImageTags

// DefaultTake is getVotableTags' `take = 100`: the cached tags it reads at most.
const DefaultTake = 100

// VoteDuration is constants.tagVoting.voteDuration (src/server/common/constants.ts): the cutoff the
// filter compares `lastUpvote` with is now plus this.
const VoteDuration = 24 * time.Hour

// Hand-back reasons of this package (the route's own are in internal/server/votabletags.go).
const (
	// ReasonModel: `type: 'model'`. The model branch (canViewerOpenModel, modelVotableTagsCache, the
	// viewer's model votes, the unlisted strip) is not ported: the web client asks for images only.
	ReasonModel = "votable-tags-model"
	// ReasonID: an id that is not a positive int4. The schema takes any number; Node answers NOT_FOUND
	// for one past int4 (isPgInt4) and runs the statement for any other, which this port does for
	// positive int4 ids only.
	ReasonID = "votable-tags-id"
	// ReasonTake: a `take` in the input. Node slices the cached tags at it (any number, JS slice
	// semantics); the web client never sends one.
	ReasonTake = "votable-tags-take"
	// ReasonImageNotVisible: the visibility statement returned no row (Node: NOT_FOUND).
	ReasonImageNotVisible = "votable-tags-image-not-visible"
	// ReasonOwnerBlocked: the image's owner blocked the viewer (amIBlockedByUser; Node: NOT_FOUND).
	ReasonOwnerBlocked = "votable-tags-owner-blocked"
	// ReasonPrefsMiss: the viewer's blocked-by list is not cached (Node then reads the database and
	// fills it). Read only when the image is another user's, as amIBlockedByUser reads it.
	ReasonPrefsMiss = "votable-tags-prefs-miss"
	// ReasonPrefsUnread: the blocked-by list could not be read (Node's read throws).
	ReasonPrefsUnread = "votable-tags-prefs-unread"
	// ReasonCacheID: an entry whose `imageId` is not the id it is filed under. Node keys the entries
	// it read by their `imageId`, so such an entry stands for another image (Node looks the id up).
	ReasonCacheID = "votable-tags-cache-id"
	// ReasonCacheValue: an entry or tag record Node would read with a JS coercion or a throw this port
	// does not model: `tags` not a list of objects, a tag without tagId, tagName, tagType or
	// tagNsfwLevel, a rest key the answer's own keys overwrite in place (id, type, nsfwLevel, name,
	// vote), a truthy `lastUpvote` that is not a Date.
	ReasonCacheValue = "votable-tags-cache-value"
	// ReasonValue: an answer value superjson writes otherwise than the writer here (a nested value, a
	// string that is not plain UTF-8, a number that is not finite, a Date past the four-digit years).
	ReasonValue = "votable-tags-value"
)

// Querier runs one statement on the replica (the pool Node's kyselyRead reads).
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// BlockedBy reads the viewer's BlockedByUsers cache (modelfeed.PackedHiddenPrefs.BlockedByUserIDs):
// ok false when it is not cached.
type BlockedBy interface {
	BlockedByUserIDs(ctx context.Context, userID int) (ids []int, ok bool, err error)
}

// Deps are what Serve reads.
type Deps struct {
	// Cache reads the Key entries; never written here.
	Cache *hydrate.PackedReader
	// Replica answers the visibility statement, the lookup for an image the cache does not answer, and
	// the viewer's votes.
	Replica Querier
	// Prefs reads the viewer's blocked-by list.
	Prefs BlockedBy
}

// errNotPorted is every answer of the stubbed port (the red commit): its tests compile and fail on
// their assertions.
var errNotPorted = errors.New("votabletags: not ported yet")

// ParseInput reads the input getVotableTagsSchema accepts and returns the image id (stubbed).
func ParseInput(raw map[string]any) (int, error) { return 0, errNotPorted }

// Request is one call.
type Request struct {
	ImageID  int
	ViewerID int
	Music    bool
	Now      time.Time
}

// vote is one listImageTagVotes row.
type vote struct{ tagID, vote int }

// Serve answers getVotableTags for an image (stubbed).
func Serve(ctx context.Context, d *Deps, req Request) ([]any, error) { return nil, errNotPorted }

func cachedTags(got map[int]hydrate.OrderedEntry, id int) ([]superjson.Object, bool, error) {
	return nil, false, errNotPorted
}

// LookupSQL is listImageTagsForImages' statement (stubbed).
const LookupSQL = ""

func lookup(ctx context.Context, q Querier, id int) ([]superjson.Object, error) {
	return nil, errNotPorted
}

// VotesSQL is listImageTagVotes' statement (stubbed).
const VotesSQL = ""

func readVotes(ctx context.Context, q Querier, imageID, viewerID int) ([]vote, error) {
	return nil, errNotPorted
}

func answer(tags []superjson.Object, votes []vote, now time.Time) ([]any, error) {
	return nil, errNotPorted
}
