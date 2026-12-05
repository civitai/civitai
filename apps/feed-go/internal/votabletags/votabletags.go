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
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/commentv3"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/safe"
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
	// Observe, when set, is told how the image-tags cache answered each served call: CacheHit,
	// CacheNotFound or CacheLookup (feed_go_votable_tags_cache_total). Not called for a call handed
	// back before the cache is read, or for an entry handed back as ReasonCacheID or ReasonCacheValue.
	Observe func(outcome string)
}

// The image-tags cache outcomes Deps.Observe is told: an entry with tags (CacheHit), a notFound marker
// (CacheNotFound: no tags, no statement), or a miss looked up on the replica with LookupSQL and not
// written back (CacheLookup: no key, a debounce marker, an unreadable value or a failed read). The
// cache has no stale-while-revalidate, so no entry is served stale. CacheLookup is the replica load
// this route adds that Node's own lookups would otherwise have cached: LookupSQL is Node's text byte
// for byte, so the replica's statement stats cannot tell the two apart.
const (
	CacheHit      = "hit"
	CacheNotFound = "not_found"
	CacheLookup   = "lookup"
)

// CacheOutcomes are the outcomes, in that order (the metric is seeded on each).
var CacheOutcomes = []string{CacheHit, CacheNotFound, CacheLookup}

var errInvalid = fallback.New("input-invalid")

// inputKeys are getVotableTagsSchema's keys; `authed` is the key the web client adds to a signed-in
// browser's input (authedCacheBypassLink), which zod strips.
var inputKeys = map[string]bool{"type": true, "id": true, "take": true, "authed": true}

// ParseInput reads the input getVotableTagsSchema accepts (raw is trpc.ParseInput's, numbers as
// json.Number) and returns the image id. Handed back, the schema's refusals first:
//
//   - `input-unknown-key`: a key other than type, id, take and authed (zod strips it);
//   - `input-invalid`: `type` not 'model' or 'image', `id` not a number, `take` present and not a
//     number (the schema's 400);
//   - ReasonModel, ReasonID, ReasonTake (see each).
func ParseInput(raw map[string]any) (int, error) {
	for k := range raw {
		if !inputKeys[k] {
			return 0, fallback.Newf("input-unknown-key", "%s", k)
		}
	}
	typ, ok := raw["type"].(string)
	if !ok || (typ != "image" && typ != "model") {
		return 0, errInvalid
	}
	id, ok := number(raw["id"])
	if !ok {
		return 0, errInvalid
	}
	take, hasTake := raw["take"]
	if hasTake {
		if _, ok := number(take); !ok {
			return 0, errInvalid
		}
	}
	switch {
	case typ == "model":
		return 0, fallback.New(ReasonModel)
	case id != math.Trunc(id) || id < 1 || id > math.MaxInt32:
		return 0, fallback.New(ReasonID)
	case hasTake:
		return 0, fallback.New(ReasonTake)
	}
	return int(id), nil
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

// Request is one call.
type Request struct {
	ImageID int
	// ViewerID is the signed-in session's user: never a moderator, an API key's user or a banned
	// session (the server hands those back), so ownerOrModeratorViewer(ctx) is this user and
	// ownerSeesHeld is true.
	ViewerID int
	// Music is the viewer's `music` flag (ctx.features.music).
	Music bool
	// Now is the instant the vote cutoff is computed at (clock.Now).
	Now time.Time
}

// vote is one listImageTagVotes row.
type vote struct{ tagID, vote int }

// Serve answers getVotableTags for an image: the visibility statement, the viewer's blocked-by list,
// the cache entry and the viewer's votes, read together; then the owner block check, the lookup when
// the cache does not answer, and the answer. Handed back: ReasonImageNotVisible, ReasonOwnerBlocked,
// ReasonPrefsMiss, ReasonPrefsUnread, ReasonCacheID, ReasonCacheValue, ReasonValue. A failed
// statement is an error.
func Serve(ctx context.Context, d *Deps, req Request) ([]any, error) {
	var (
		ownerID   int
		visible   bool
		blockedBy []int
		prefsOK   bool
		prefsErr  error
		votes     []vote
		b         = hydrate.NewBatch()
		entry     = d.Cache.QueueOrdered(b, Key, []int{req.ImageID}, 0)
		g, gctx   = errgroup.WithContext(ctx)
	)
	g.Go(safe.Go(func() (err error) {
		ownerID, visible, err = commentv3.ImageVisibleOwner(gctx, d.Replica, req.ImageID, req.ViewerID, req.Music)
		return err
	}))
	g.Go(safe.Go(func() error {
		blockedBy, prefsOK, prefsErr = d.Prefs.BlockedByUserIDs(gctx, req.ViewerID)
		return nil
	}))
	g.Go(safe.Go(func() error { b.Exec(gctx); return nil }))
	g.Go(safe.Go(func() (err error) {
		votes, err = readVotes(gctx, d.Replica, req.ImageID, req.ViewerID)
		return err
	}))
	if err := g.Wait(); err != nil {
		return nil, err
	}
	if !visible {
		return nil, fallback.New(ReasonImageNotVisible)
	}
	// amIBlockedByUser: no owner, or the viewer's own image, is never blocked, and its cache is not read.
	if ownerID != 0 && ownerID != req.ViewerID {
		switch {
		case prefsErr != nil:
			return nil, fallback.Wrap(ReasonPrefsUnread, prefsErr)
		case !prefsOK:
			return nil, fallback.New(ReasonPrefsMiss)
		case slices.Contains(blockedBy, ownerID):
			return nil, fallback.New(ReasonOwnerBlocked)
		}
	}
	got := entry.Entries()
	tags, hit, err := cachedTags(got, req.ImageID)
	if err != nil {
		return nil, err
	}
	if d.Observe != nil {
		switch {
		case !hit:
			d.Observe(CacheLookup)
		case got[req.ImageID].NotFound:
			d.Observe(CacheNotFound)
		default:
			d.Observe(CacheHit)
		}
	}
	if !hit {
		if tags, err = lookup(ctx, d.Replica, req.ImageID); err != nil {
			return nil, err
		}
	}
	return answer(tags, votes, req.Now)
}

// cachedTags is imageTagsCache.fetch(id)'s cached answer: hit false for a miss (no key, a debounce
// marker, an unreadable value, a failed read: Node's degraded fetch looks those up too); a notFound
// marker is a hit with no tags. ReasonCacheID for an entry filed under another id, ReasonCacheValue for
// `tags` that is not a list of objects.
func cachedTags(got map[int]hydrate.OrderedEntry, id int) ([]superjson.Object, bool, error) {
	e, ok := got[id]
	if !ok {
		return nil, false, nil
	}
	if v, _ := e.Value.Get("imageId"); !sameNumber(v, id) {
		return nil, false, fallback.Newf(ReasonCacheID, "%v under %d", v, id)
	}
	if e.NotFound {
		return nil, true, nil
	}
	v, _ := e.Value.Get("tags")
	list, ok := v.([]any)
	if !ok {
		return nil, false, fallback.Newf(ReasonCacheValue, "tags is a %T", v)
	}
	out := make([]superjson.Object, len(list))
	for i, t := range list {
		o, ok := t.(superjson.Object)
		if !ok {
			return nil, false, fallback.Newf(ReasonCacheValue, "a tag is a %T", t)
		}
		out[i] = o
	}
	return out, true, nil
}

// sameNumber reports whether a decoded `imageId` is the number id.
func sameNumber(v any, id int) bool {
	f, ok := num(v)
	return ok && f == float64(id)
}

// num is a decoded number as the float64 JS holds (int64, uint64 or float64).
func num(v any) (float64, bool) {
	switch t := v.(type) {
	case int64:
		return float64(t), true
	case uint64:
		return float64(t), true
	case float64:
		return t, true
	}
	return 0, false
}

// LookupSQL is listImageTagsForImages' statement (packages/civitai-db-queries/src/hot-reads.db.ts) for
// one image as Kysely compiles it: imageTagsCache's lookupFn over the miss. Its text is Node's, byte for
// byte (the golden test holds it).
const LookupSQL = `select "ImageTag"."imageId", "ImageTag"."tagId", "ImageTag"."tagName", "ImageTag"."tagType", "ImageTag"."score", "ImageTag"."upVotes", "ImageTag"."downVotes", "ImageTag"."tagNsfwLevel", "ImageTag"."automated", "ImageTag"."needsReview", "ImageTag"."concrete", "ImageTag"."lastUpvote", "ImageTag"."source" from "ImageTag" where "ImageTag"."imageId" in ($1) order by "ImageTag"."score" desc, "ImageTag"."tagId" asc`

// lookup is the lookupFn's record list for the image: each row in order, as @civitai/db/kysely parses
// it (numeric and int8 as numbers, the timestamp a Date, enums as strings), `imageId` dropped, the
// select's key order. An image with no row has none.
func lookup(ctx context.Context, q Querier, id int) ([]superjson.Object, error) {
	rows, err := q.Query(ctx, LookupSQL, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []superjson.Object
	for rows.Next() {
		var (
			imageID, tagID, nsfwLevel        int
			tagName, tagType, source         string
			score                            float64
			upVotes, downVotes               int64
			automated, needsReview, concrete *bool
			lastUpvote                       *time.Time
		)
		if err := rows.Scan(&imageID, &tagID, &tagName, &tagType, &score, &upVotes, &downVotes, &nsfwLevel,
			&automated, &needsReview, &concrete, &lastUpvote, &source); err != nil {
			return nil, err
		}
		var last any
		if lastUpvote != nil {
			last = lastUpvote.UTC()
		}
		out = append(out, superjson.Object{
			{Key: "tagId", Val: int64(tagID)},
			{Key: "tagName", Val: tagName},
			{Key: "tagType", Val: tagType},
			{Key: "score", Val: score},
			{Key: "upVotes", Val: float64(upVotes)},
			{Key: "downVotes", Val: float64(downVotes)},
			{Key: "tagNsfwLevel", Val: int64(nsfwLevel)},
			{Key: "automated", Val: boolOrNull(automated)},
			{Key: "needsReview", Val: boolOrNull(needsReview)},
			{Key: "concrete", Val: boolOrNull(concrete)},
			{Key: "lastUpvote", Val: last},
			{Key: "source", Val: source},
		})
	}
	return out, rows.Err()
}

func boolOrNull(b *bool) any {
	if b == nil {
		return nil
	}
	return *b
}

// VotesSQL is listImageTagVotes' statement (packages/civitai-db-queries/src/tag.db.ts) as Kysely
// compiles it: the viewer's votes on the image, unordered (one row per tag at most: the primary key).
const VotesSQL = `select "tagId", "vote" from "TagsOnImageVote" where "imageId" = $1 and "userId" = $2`

// readVotes reads the viewer's votes on the image (getVotableTags reads them for a signed-in viewer).
func readVotes(ctx context.Context, q Querier, imageID, viewerID int) ([]vote, error) {
	rows, err := q.Query(ctx, VotesSQL, imageID, viewerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []vote
	for rows.Next() {
		var v vote
		if err := rows.Scan(&v.tagID, &v.vote); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// destructured are the record keys getVotableTags takes out of each tag (`{ tagId, tagName, tagType,
// tagNsfwLevel, source, ...tag }`); renamed the four it adds back under the answer's names.
var (
	destructured = map[string]bool{"tagId": true, "tagName": true, "tagType": true, "tagNsfwLevel": true, "source": true}
	// overwritten are the answer's own keys: a rest key of one of these names would keep its place
	// with the assigned value (ReasonCacheValue).
	overwritten = map[string]bool{"id": true, "type": true, "nsfwLevel": true, "name": true, "vote": true}
)

// answer is getVotableTags' image branch over the cached tags: the first DefaultTake; a Rekognition
// tag on an image WD14 also tagged kept only when it is a Moderation tag or one of alwaysIncludeTags;
// each `{ ...rest, id: tagId, type: tagType, nsfwLevel: tagNsfwLevel, name: tagName }`, plus `vote`
// (1 for a vote above 0, else -1) when the viewer voted on it (the first vote row with its tagId);
// then only the concrete ones, those upvoted after now + VoteDuration, and those the viewer upvoted.
// (`needsReview && isModerator` never holds: moderators are handed back.)
func answer(tags []superjson.Object, votes []vote, now time.Time) ([]any, error) {
	if len(tags) > DefaultTake {
		tags = tags[:DefaultTake]
	}
	hasWD := slices.ContainsFunc(tags, func(t superjson.Object) bool { v, _ := t.Get("source"); return v == "WD14" })
	cutoff := now.Add(VoteDuration)
	out := []any{}
	for _, t := range tags {
		source, _ := t.Get("source")
		if source == "Rekognition" && hasWD {
			typ, _ := t.Get("tagType")
			name, _ := t.Get("tagName")
			s, isString := name.(string)
			if typ != "Moderation" && (!isString || !hydrate.AlwaysIncludeTag(s)) {
				continue
			}
		}
		obj, voted, err := tagWire(t, votes)
		if err != nil {
			return nil, err
		}
		concrete, _ := t.Get("concrete")
		last, _ := t.Get("lastUpvote")
		upvoted := false
		if truthy(last) {
			at, ok := last.(time.Time)
			if !ok {
				return nil, fallback.Newf(ReasonCacheValue, "lastUpvote is a %T", last)
			}
			upvoted = at.After(cutoff)
		}
		if truthy(concrete) || upvoted || voted > 0 {
			out = append(out, obj)
		}
	}
	return out, nil
}

// tagWire is one answer tag with the viewer's vote merged (0 when none), its values checked against the
// writer here.
func tagWire(t superjson.Object, votes []vote) (superjson.Object, int, error) {
	obj := make(superjson.Object, 0, len(t)+1)
	for _, f := range t {
		if destructured[f.Key] {
			continue
		}
		if overwritten[f.Key] {
			return nil, 0, fallback.Newf(ReasonCacheValue, "a rest key %s", f.Key)
		}
		obj = append(obj, f)
	}
	for _, k := range [][2]string{{"id", "tagId"}, {"type", "tagType"}, {"nsfwLevel", "tagNsfwLevel"}, {"name", "tagName"}} {
		v, ok := t.Get(k[1])
		if !ok {
			return nil, 0, fallback.Newf(ReasonCacheValue, "no %s", k[1])
		}
		obj = append(obj, superjson.Field{Key: k[0], Val: v})
	}
	voted := 0
	id, _ := t.Get("tagId")
	if f, ok := num(id); ok {
		if at := slices.IndexFunc(votes, func(v vote) bool { return float64(v.tagID) == f }); at >= 0 {
			voted = -1
			if votes[at].vote > 0 {
				voted = 1
			}
			obj = append(obj, superjson.Field{Key: "vote", Val: int64(voted)})
		}
	}
	for _, f := range obj {
		if err := checkValue(f.Val); err != nil {
			return nil, 0, err
		}
	}
	return obj, voted, nil
}

// checkValue refuses an answer value the superjson and devalue writers here would not write as Node's
// do (ReasonValue).
func checkValue(v any) error {
	switch t := v.(type) {
	case nil, bool:
		return nil
	case int64:
		// msgpackr decodes an integer past 2^53 as a BigInt, which superjson writes otherwise.
		if t > maxSafeInteger || t < -maxSafeInteger {
			return fallback.Newf(ReasonValue, "%d", t)
		}
		return nil
	case uint64:
		// UnpackOrdered's unsigned integers (msgpack uint8 and up, so a tag id past 127).
		if t > maxSafeInteger {
			return fallback.Newf(ReasonValue, "%d", t)
		}
		return nil
	case string:
		if !utf8.ValidString(t) || strings.ContainsAny(t, "  ") {
			return fallback.New(ReasonValue)
		}
		return nil
	case float64:
		if math.IsNaN(t) || math.IsInf(t, 0) || (t == 0 && math.Signbit(t)) {
			return fallback.Newf(ReasonValue, "%v", t)
		}
		return nil
	case time.Time:
		if t.Nanosecond()%int(time.Millisecond) != 0 || t.Year() < 0 || t.Year() > 9999 {
			return fallback.New(ReasonValue)
		}
		return nil
	}
	return fallback.Newf(ReasonValue, "a %T", v)
}

// maxSafeInteger is Number.MAX_SAFE_INTEGER.
const maxSafeInteger = 1<<53 - 1

// truthy is JS truthiness for a decoded value.
func truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case int64:
		return t != 0
	case uint64:
		return t != 0
	case float64:
		return t != 0 && !math.IsNaN(t)
	}
	return true
}
