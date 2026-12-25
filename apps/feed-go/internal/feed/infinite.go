package feed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/singleflight"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/tracing"
)

// The port of `image.getInfinite` (image.router.ts: heavyProcedure → getInfiniteImagesHandler in
// src/server/controllers/image.controller.ts → getAllImagesIndex / getAllImages in
// src/server/services/image.service.ts, then withSharedFeedUsers), for the request shapes it
// supports. It answers one page of images (the flat shape), not posts.

// InfiniteInput is getInfiniteImagesSchema as image.getInfinite reads it: the gallery input plus the
// creator, post and tag scopes.
type InfiniteInput struct {
	Input
	// MetaSelect is `include` holding 'metaSelect' (InfinitePorts.MetaSelect): each image's meta read.
	MetaSelect bool
	// UserID is the creator scope (`userId`); 0 = none.
	UserID int
	// Username is the creator scope by name (`username`, usernameSchema); resolved to an id when
	// UserID is 0.
	Username string
	// PostID is a post's own media (`postId`): always the Postgres path (requiresImageDbPath).
	PostID int
	// PrioritizedUserIDs is `prioritizedUserIds`, as sent (the model page's showcase carousel sends
	// the model owner's id alone). Non-empty with a model scope it routes the request to Postgres
	// (requiresImageDbPath), where getAllImages keeps only those creators' images, drops the model
	// join for `p."modelVersionId"`, and orders oldest post first; on the feed path the query mapper
	// refuses it (an empty page).
	PrioritizedUserIDs []int
	// Pending is `pending`: getAllImages drops its published-before-now clause and, for a moderator or
	// a signed-in viewer, applies the pending visibility instead of the reviewed one. The feed path's
	// mapper refuses it (an empty page).
	Pending bool
	// BaseModels is `baseModels`, as sent (order, repeats and empty names kept); matched as text,
	// never against a list.
	BaseModels []string
	// Followed is `followed: true`: for a signed-in viewer, only the creators they follow
	// (getUserFollows). Signed out it changes nothing (both Node paths read it only with a user).
	Followed bool
	// CollectionID is `collectionId` (a positive int4; 0 = none): always the Postgres path
	// (requiresImageDbPath), only the collection's items, and only when the viewer may read it.
	CollectionID int
	// CollectionTagID is `collectionTagId` (an int4; 0 = none, as Node's truthiness check reads it),
	// only beside a CollectionID.
	CollectionTagID int
	// IDs is `ids` (z.array(z.number()).max(200)), as sent: non-empty, always the Postgres path
	// (requiresImageDbPath), only those images (`i."id" = ANY(<ids>::int[])`), and each answered
	// image held by its own post's model (withoutHeldFromViewer).
	IDs []int
	// Reactions is `reactions` (ReviewReactions values), as sent: non-empty, always the Postgres path;
	// for a signed-in viewer only the images they reacted to with one of them (signed out, no clause).
	Reactions []string
	// NewCreators is `newCreators: true`: only the creators on the "new & upcoming" board of the
	// request's board color (getNewCreatorUserIds), and the addons resolved under the `newCreators`
	// scope.
	NewCreators bool
	// PublishedOnly is `publishedOnly: true` (read only with InfinitePorts.PublishedOnly; otherwise a
	// truthy value falls back as `input-publishedOnly`). The handler withdraws it unless `userId` is
	// the viewer's own (ServeInfinite); kept, it routes the request to Postgres beside a `userId`
	// (requiresImageDbPath) and is the feed mapper's empty page without one (`flag:publishedOnly`).
	PublishedOnly bool
	// PostIDs is `postIds` (z.number().array()), as sent (read only with InfinitePorts.PostIDs;
	// otherwise a non-empty list falls back as `input-postIds`). Non-empty, it routes to Postgres,
	// filters the page to those posts (ImagesQuery.PostIDs) and adds their models to the gallery gates.
	PostIDs []int
	// HubID is `hubId` (z.number().optional(); read only with InfinitePorts.HubID, otherwise a present
	// value falls back as `input-hubId`): an int4 integer, 0 = none (Node's falsy checks). Non-zero, the
	// request is always the feed path (`useIndex = !!input.hubId || …`), filtered by the hub's resolved
	// sources (hub.go).
	HubID int
	// Hat is a truthy Hat Turf sort or Show filter (hatSort, hatTurfMine, hatTurfExpired, hideTurfHats,
	// hideWornHats; read only with InfinitePorts.HatTurfIgnored, otherwise one falls back as
	// `infinite-hat-turf`). The handler strips them all (and `hatTeams`) from the input; they act only
	// for a signed-in viewer's unscoped feed while a turf event runs (ServeInfinite falls back there),
	// and make the answer viewer-scoped (never edge-cached).
	Hat bool
	// HubExcludedSources is `hubExcludedSources` (read only with InfinitePorts.HubID): the sources the
	// viewer switched off for the session, a subtraction from what HubID resolves to. Entries whose
	// targetId is past int4 are dropped: no source row can carry one, so they subtract nothing.
	HubExcludedSources []HubSourceRef
	// NotPublished and Scheduled are `notPublished` / `scheduled` (z.coerce.boolean: any JS-truthy
	// value is true; read only with InfinitePorts.NotPublished / .Scheduled, otherwise a truthy value
	// falls back as `input-<key>`): the unpublished view (`p."publishedAt" IS NULL`, for a moderator or
	// the creator's own scope) or the viewer's own scheduled posts beside the published feed, and on the
	// feed path the mapper's `visibility`. Either makes the answer viewer-scoped.
	NotPublished bool
	Scheduled    bool
	// JumpTo is `jumpTo` (jumpToMonthSchema, a `YYYY-MM` month; read only with InfinitePorts.JumpTo,
	// otherwise a non-empty value falls back as `input-jumpTo`): with a creator and a chronological sort,
	// where the feed starts (resolveJumpTo).
	JumpTo string
	// IncludeBaseModel is `includeBaseModel: true` (z.boolean(); read only with
	// InfinitePorts.IncludeBaseModel): each image's `modelVersionIds`, `modelVersionIdsManual` and
	// `baseModel` read from imageResourcesCache.
	IncludeBaseModel bool
	// Hidden is `hidden: true` (z.boolean(); read only with InfinitePorts.Hidden): only the images the
	// signed-in viewer hid (their Hide engagements), always the Postgres path (requiresImageDbPath).
	Hidden bool
	// ImageID is `imageId` (z.number(), an int4 integer; 0 = none, Node's falsy check; read only with
	// InfinitePorts.ImageID): one image by id, always the Postgres path, held by its own post's model.
	ImageID int
}

// InfinitePorts are image.getInfinite's input shapes and fallback reasons ported behind their own
// serve switch, each off by default: off, the request falls back exactly as before the port.
type InfinitePorts struct {
	// PublishedOnly is FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY: compute a request with
	// `publishedOnly`.
	PublishedOnly bool
	// PostIDs is FEED_GO_INFINITE_SERVE_INPUT_POST_IDS: compute a request with `postIds`.
	PostIDs bool
	// SortRandom is FEED_GO_INFINITE_SERVE_SORT_RANDOM: compute a collection's `sort: 'Random'`
	// (random.go). Off, it is the `input-sort` fallback.
	SortRandom bool
	// GallerySettingsMiss is FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS: a model gallery-settings
	// key absent from the cache (`gallery-settings-miss`) on the hold gates is answered from the
	// model's row (InfiniteDeps.GalleryHolds), as Node's rebuild decides the hold.
	GallerySettingsMiss bool
	// HubID is FEED_GO_INFINITE_SERVE_INPUT_HUB_ID: compute a request with `hubId` (and read
	// `hubExcludedSources`), a user-composed hub (hub.go). Off, either key present is the
	// `input-hubId` / `input-hubExcludedSources` fallback.
	HubID bool
	// JudgeScore is FEED_GO_INFINITE_SERVE_JUDGE_SCORE: a collection item whose note holds a judge's
	// score is answered with it (`judgeScore`, parseJudgeScore of the note). Off, such a page is the
	// `collection-judge-score` fallback, as before the port.
	JudgeScore bool
	// HatTurfIgnored is FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED: a request carrying a Hat Turf sort or
	// Show filter is answered where Node ignores them without reading anything (no session user, or a
	// scoped feed: getHatTurfFeedEvent is never asked), as the feed without them. Off, and for a
	// signed-in viewer's unscoped feed, it is the `infinite-hat-turf` fallback.
	HatTurfIgnored bool
	// HatTurf is FEED_GO_INFINITE_SERVE_HAT_TURF: with HatTurfIgnored on (without it the keys fall back
	// at parse), a Hat Turf sort or Show filter on a signed-in viewer's main feed is answered as the
	// feed without them while no turf event can be running (turfEventMayRun), when no viewer plays and
	// Node strips them too. While one can, and off, it is the `infinite-hat-turf` fallback.
	HatTurf bool
	// ShowcaseMiss is FEED_GO_INFINITE_SERVE_SHOWCASE_MISS: a carousel version's showcase miss that
	// Node's fetch looks up (a bust's debounce marker, or a lag-flagged version, on the primary) is
	// decided as Node decides it (hydrate.Sources.VersionShowcaseReadThrough). Off, it is the
	// `prioritized-showcase-miss` fallback, as before the port.
	ShowcaseMiss bool
	// CollectionContributor is FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR: a collection page whose
	// read is granted only by the viewer's contributor row holding VIEW is answered with the page any
	// reader gets (collectionReadable). Off, it is the `collection-contributor` fallback.
	CollectionContributor bool
	// MetaSelect is FEED_GO_INFINITE_SERVE_INCLUDE_META_SELECT: an `include` holding 'metaSelect' is
	// answered with each image's `meta` as getAllImagesUncaptured sets it (imageMetaCache.fetch's
	// value, `imageMetas[id] ?? null`). Off, it is the `input-include` fallback.
	MetaSelect bool
	// NotPublished is FEED_GO_INFINITE_SERVE_INPUT_NOT_PUBLISHED: compute a request with a truthy
	// `notPublished`. Off, it is the `input-notPublished` fallback.
	NotPublished bool
	// Scheduled is FEED_GO_INFINITE_SERVE_INPUT_SCHEDULED: compute a request with a truthy `scheduled`.
	// Off, it is the `input-scheduled` fallback.
	Scheduled bool
	// JumpTo is FEED_GO_INFINITE_SERVE_INPUT_JUMP_TO: compute a request with `jumpTo`. Off, it is the
	// `input-jumpTo` fallback.
	JumpTo bool
	// IncludeBaseModel is FEED_GO_INFINITE_SERVE_INPUT_INCLUDE_BASE_MODEL: compute a request with
	// `includeBaseModel: true`. Off, it is the `input-includeBaseModel` fallback.
	IncludeBaseModel bool
	// Hidden is FEED_GO_INFINITE_SERVE_INPUT_HIDDEN: compute a request with `hidden: true` for a
	// signed-in viewer. Off, it is the `input-hidden` fallback.
	Hidden bool
	// ImageID is FEED_GO_INFINITE_SERVE_INPUT_IMAGE_ID: compute a request with `imageId`. Off, it is
	// the `input-imageId` fallback.
	ImageID bool
	// UnknownKey is FEED_GO_INFINITE_SERVE_INPUT_UNKNOWN_KEY: the keys outside getInfiniteImagesSchema
	// production sends (strippedUnknownKeys) are read as absent, as zod strips them. Off, and for any
	// other key outside the schema, it is the `input-unknown-key` fallback.
	UnknownKey bool
	// NextCursor is FEED_GO_INFINITE_SERVE_INPUT_NEXT_CURSOR: a `nextCursor` key (outside
	// getInfiniteImagesSchema; a client echoing the previous page's field) is read as absent, as zod
	// strips it, whatever its value. Off, it is the `input-unknown-key` fallback, as before the port.
	NextCursor bool
	// WithTags is FEED_GO_INFINITE_SERVE_INPUT_WITH_TAGS: compute a request with `withTags`
	// (z.boolean().optional(); the schema's transform adds 'tags' to `include` when it is true). Off,
	// a truthy one is the `input-withTags` fallback, as before the port.
	WithTags bool
	// ClientKeys is FEED_GO_INFINITE_SERVE_INPUT_CLIENT_KEYS: the keys outside getInfiniteImagesSchema
	// in strippedClientKeys (`accept_types`, `deletedUser`; sent by a client outside this repo) are read
	// as absent, as zod strips them, whatever their value. Off, it is the `input-unknown-key` fallback,
	// as before the port.
	ClientKeys bool
	// OwnMediaTab is FEED_GO_INFINITE_SERVE_OWN_MEDIA_TAB: compute the session viewer's own media tab
	// in Newest or Oldest order (ownMediaTab, Node's isOwnMediaTabRead) on the Postgres path, as Node
	// reads it with `ownerSeesHeld` (ImagesQuery.OwnTab). Off, and for the sub-shapes not ported
	// (ownTabServed), it is the `infinite-own-media-tab` fallback, as before the port.
	OwnMediaTab bool
}

// maxInputIDs is the `ids` schema's `.max(200)`: a longer list is Node's BAD_REQUEST.
const maxInputIDs = 200

// infiniteUnsupported are the input keys this port falls back on when present: the gallery's list
// without the inputs image.getInfinite answers here (userId, username, postId, tags,
// prioritizedUserIds, pending, baseModels, followed, collectionId, collectionTagId, ids, reactions,
// newCreators).
var infiniteUnsupported = func() []string {
	ported := map[string]bool{
		"userId": true, "username": true, "postId": true, "tags": true, "prioritizedUserIds": true, "pending": true,
		"baseModels": true, "followed": true, "collectionId": true, "collectionTagId": true,
		"ids": true, "reactions": true, "newCreators": true,
	}
	out := make([]string, 0, len(unsupportedKeys))
	for _, k := range unsupportedKeys {
		if !ported[k] {
			out = append(out, k)
		}
	}
	return out
}()

// InfiniteUnsupportedInputKeys are the keys ParseInfinite falls back on as `input-<key>` (a copy).
func InfiniteUnsupportedInputKeys() []string { return append([]string(nil), infiniteUnsupported...) }

// strippedURLKeys are keys of imagesQueryParamSchema (src/components/Image/image-query-params.ts,
// the images feeds' URL query) that getInfiniteImagesSchema lacks. The site passes that query into
// image.getInfinite's input (useImageFilters → ImagesInfinite → useQueryImages): `view` from an
// /images?view=… link, `section` from a profile's media tabs, `query` and `similarTo` from the image
// detail's feed context (ImagesInfinite removes those two from its own filters only). Zod strips all
// four, so Node answers as if they were absent, and so does ParseInfinite. Only image.getInfinite:
// Parse (the posts gallery) still falls back on them. TestStrippedURLKeysAreStrippedByZod fails when
// getInfiniteImagesSchema gains one (it must then be read, not ignored). This is a deliberate
// exception to the unknown-key fallback, with a deploy-gap risk: see DESIGN.md §5.1.
var strippedURLKeys = []string{"query", "section", "similarTo", "view"}

// strippedLegacyKeys are keys outside getInfiniteImagesSchema that legacy clients still send to
// image.getInfinite. zod strips them and nothing downstream reads them, so Node answers as if they
// were absent. Same deploy-gap exception as strippedURLKeys (DESIGN.md §5.1);
// TestStrippedLegacyKeysAreStrippedByZod fails when the schema gains one.
var strippedLegacyKeys = []string{"search", "useIndex"}

// infiniteAbsentKeys are the keys outside getInfiniteImagesSchema that ParseInfinite reads as absent:
// the tRPC client's own, strippedURLKeys and strippedLegacyKeys.
var infiniteAbsentKeys = func() map[string]bool {
	out := make(map[string]bool, len(trpcTransportKeys)+len(strippedURLKeys)+len(strippedLegacyKeys))
	for k := range trpcTransportKeys {
		out[k] = true
	}
	for _, k := range strippedURLKeys {
		out[k] = true
	}
	for _, k := range strippedLegacyKeys {
		out[k] = true
	}
	return out
}()

// hatKeys are the Hat Turf sorts and Show filters. Node acts on them only when its hat-turf flags
// are on and getHatTurfFeedEvent finds a live event (read from the event engine, per viewer), then
// pages from the turf rank or drops images by turfHiddenIds; none of that is read here. A request
// carrying one falls back whatever the flags say, unless InfinitePorts.HatTurfIgnored serves the cases
// where Node never asks (ServeInfinite), and InfinitePorts.HatTurf those where no turf event can be
// running (hat_turf.go). `hatTeams` only narrows a hat sort, so it is ignored alone.
var hatKeys = []string{"hatSort", "hatTurfMine", "hatTurfExpired", "hideTurfHats", "hideWornHats"}

// hatSorts is HAT_SORTS (src/shared/constants/hat-turf-feed.constants.ts).
var hatSorts = map[string]bool{"most": true, "fewest": true}

// parseHat validates the Hat Turf keys as getInfiniteImagesSchema does (`hatSort:
// z.enum(HAT_SORTS)`, `hatTeams: z.string().max(32).array().max(8)`, the four Show filters
// `z.boolean()`, each optional: absent is fine, null is not), a rejected value being the BAD_REQUEST
// (`input-invalid`), and reports whether one of hatKeys is truthy.
func parseHat(m map[string]any) (truthy bool, err error) {
	if v, ok := m["hatSort"]; ok {
		s, isStr := v.(string)
		if !isStr || !hatSorts[s] {
			return false, fallback.NewfSafe("input-invalid", "hatSort", "hatSort: %v", v)
		}
		truthy = true
	}
	for _, k := range hatKeys[1:] {
		if v, ok := m[k]; ok {
			b, isBool := v.(bool)
			if !isBool {
				return false, fallback.NewfSafe("input-invalid", k, "%s: %T", k, v)
			}
			truthy = truthy || b
		}
	}
	if v, ok := m["hatTeams"]; ok {
		list, isList := v.([]any)
		if !isList || len(list) > 8 {
			return false, fallback.NewfSafe("input-invalid", "hatTeams", "hatTeams: %T", v)
		}
		for _, e := range list {
			// zod's max(32) counts UTF-16 code units.
			s, isStr := e.(string)
			if !isStr || len(utf16.Encode([]rune(s))) > 32 {
				return false, fallback.NewfSafe("input-invalid", "hatTeams", "hatTeams entry: %T", e)
			}
		}
	}
	return truthy, nil
}

// ParseInfinite is ParseInfiniteWith with every port's switch off.
func ParseInfinite(m map[string]any) (*InfiniteInput, error) {
	return ParseInfiniteWith(m, InfinitePorts{})
}

// ParseInfiniteWith validates image.getInfinite's decoded input. A shape outside the supported subset
// is a fallback, and so is a value the schema rejects (Node answers it with its own BAD_REQUEST). A
// shape in ports is read rather than refused only when its switch is on.
func ParseInfiniteWith(m map[string]any, ports InfinitePorts) (*InfiniteInput, error) {
	if !ports.HatTurfIgnored {
		for _, k := range hatKeys {
			if v, ok := m[k]; ok && !isEmpty(v) {
				return nil, fallback.New("infinite-hat-turf")
			}
		}
	}
	hat, err := parseHat(m)
	if err != nil {
		return nil, err
	}
	// Recently Added and Random order on the collection's items: answered beside a collectionId only
	// (without one, Node's BAD_REQUEST: the input-sort fallback parseInput raises for it). Random only
	// with its port on. Most Played is read here rather than in parseInput's sorts because the posts
	// gallery, which shares them, has no play order.
	ownSort := ""
	switch {
	case m["sort"] == SortMostPlayed:
		ownSort = SortMostPlayed
	case isEmpty(m["collectionId"]):
	case m["sort"] == SortRecentlyAdded:
		ownSort = SortRecentlyAdded
	case m["sort"] == SortRandom && ports.SortRandom:
		ownSort = SortRandom
	}
	parsed := withoutUnreadIncludes(m)
	metaSelect := false
	if ports.MetaSelect {
		parsed, metaSelect = withoutInclude(parsed, "metaSelect")
	}
	if ownSort != "" {
		parsed = without(parsed, "sort")
	}
	unsupported := infiniteUnsupported
	if ports.PublishedOnly {
		unsupported = withoutKey(unsupported, "publishedOnly")
	}
	if ports.PostIDs {
		unsupported = withoutKey(unsupported, "postIds")
	}
	if ports.HubID {
		unsupported = withoutKey(withoutKey(unsupported, "hubId"), "hubExcludedSources")
	}
	for _, p := range []struct {
		key string
		on  bool
	}{
		{"notPublished", ports.NotPublished}, {"scheduled", ports.Scheduled}, {"jumpTo", ports.JumpTo},
		{"includeBaseModel", ports.IncludeBaseModel}, {"hidden", ports.Hidden}, {"imageId", ports.ImageID},
		{"withTags", ports.WithTags},
	} {
		if p.on {
			unsupported = withoutKey(unsupported, p.key)
		}
	}
	absent := infiniteAbsentKeys
	if ports.UnknownKey {
		// zod strips every key outside the schema (z.object's default); only the ones production sends
		// are read as absent here (strippedUnknownKeys).
		absent = withStrippedUnknownKeys(absent)
	}
	if ports.NextCursor {
		// zod strips it too, whatever its value; it alone is lifted (strippedNextCursor).
		absent = withAbsentKeys(absent, strippedNextCursor)
	}
	if ports.ClientKeys {
		// zod strips them too, whatever their value; only they are lifted (strippedClientKeys).
		absent = withAbsentKeys(absent, strippedClientKeys...)
	}
	base, err := parseInput(parsed, unsupported, absent, true)
	if err != nil {
		return nil, err
	}
	in := &InfiniteInput{Input: *base, Hat: hat, MetaSelect: metaSelect}
	if ownSort != "" {
		in.Sort = ownSort
	}
	if v, ok := m["userId"]; ok && v != nil {
		n, err := intIn(v, 0, math.MaxInt32)
		if err != nil {
			return nil, fallback.NewfSafe("input-invalid", "userId", "userId: %v", err)
		}
		if n == 0 {
			// `input.userId ?? …` keeps a 0 (the feed then has no creator) while the hydrate reads it
			// as absent and looks a `username` up: the two disagree, so a 0 is not answered here.
			return nil, fallback.New("infinite-user-zero")
		}
		in.UserID = n
	}
	if v, ok := m["username"]; ok && v != nil {
		s, isStr := v.(string)
		if !isStr || !usernameRE.MatchString(s) { // usernameSchema's pattern (v1query.go)
			return nil, fallback.New("input-invalid")
		}
		in.Username = s
	}
	if v, ok := m["postId"]; ok && v != nil {
		if in.PostID, err = intIn(v, 0, math.MaxInt32); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "postId", "postId: %v", err)
		}
	}
	// z.array(z.number()): any length, negatives included (-1 is the system user).
	if in.PrioritizedUserIDs, err = ints(m["prioritizedUserIds"]); err != nil {
		return nil, err
	}
	if v, ok := m["pending"]; ok && v != nil {
		b, isBool := v.(bool) // z.boolean(), not coerced: anything else is Node's BAD_REQUEST
		if !isBool {
			return nil, fallback.NewfSafe("input-invalid", "pending", "pending: %v", v)
		}
		in.Pending = b
	}
	if v, ok := m["baseModels"]; ok {
		if in.BaseModels, err = baseModelNames(v); err != nil {
			return nil, err
		}
	}
	if v, ok := m["followed"]; ok && v != nil {
		b, isBool := v.(bool) // z.boolean(), not coerced: anything else is Node's BAD_REQUEST
		if !isBool {
			return nil, fallback.NewfSafe("input-invalid", "followed", "followed: %v", v)
		}
		in.Followed = b
	}
	if err := in.parseCollection(m); err != nil {
		return nil, err
	}
	if v, ok := m["ids"]; ok {
		if in.IDs, err = inputIDs(v); err != nil {
			return nil, err
		}
	}
	if v, ok := m["reactions"]; ok {
		if in.Reactions, err = reactionList(v); err != nil {
			return nil, err
		}
	}
	if v, ok := m["newCreators"]; ok {
		b, isBool := v.(bool) // z.boolean().optional(): a null or anything else is Node's BAD_REQUEST
		if !isBool {
			return nil, fallback.NewfSafe("input-invalid", "newCreators", "newCreators: %T", v)
		}
		in.NewCreators = b
	}
	if v, ok := m["publishedOnly"]; ok && ports.PublishedOnly {
		b, isBool := v.(bool) // z.boolean().optional(): a null or anything else is Node's BAD_REQUEST
		if !isBool {
			return nil, fallback.NewfSafe("input-invalid", "publishedOnly", "publishedOnly: %T", v)
		}
		in.PublishedOnly = b
	}
	if v, ok := m["postIds"]; ok && ports.PostIDs {
		// `.optional()`, not `.nullish()`: a null is the schema's BAD_REQUEST.
		if v == nil {
			return nil, fallback.NewfSafe("input-invalid", "postIds", "postIds: null")
		}
		if in.PostIDs, err = int4IDs(v, "postIds"); err != nil {
			return nil, err
		}
	}
	if err := in.parseInputPorts(m, ports); err != nil {
		return nil, err
	}
	if ports.HubID {
		if err := in.parseHub(m); err != nil {
			return nil, err
		}
	}
	// A collection's Random sort beside a `postId`: getAllImages orders it by the seeded sort key (its
	// Random branch replaces the post scope's `i."index"`, then appends `, i."id"`) and builds the
	// `seed:sortKey:id` cursor, where this service's post scope (ImagesQuery.IndexOrder, a `postId`
	// without a `modelId`) would order by the index and page on it. Every Random request with a
	// `postId` is left to Node, decided by the input alone.
	if in.Sort == SortRandom && in.PostID != 0 {
		return nil, fallback.New("collection-random-post-id")
	}
	return in, nil
}

// parseHub reads `hubId` and `hubExcludedSources` (InfinitePorts.HubID), then the schema's
// superRefine: a truthy `hubId` beside an input requiresImageDbPath routes to Postgres is the
// schema's BAD_REQUEST (input-invalid), read on the input as sent (before the handler withdraws
// `publishedOnly`).
//
// `hubId` is z.number().optional(): not a number (null included) is the BAD_REQUEST; a number that is
// not an int4 integer falls back (`input-hubId`, detail not-int4): Prisma refuses it in the hub read
// (a 500 this service does not reproduce). `hubExcludedSources` is
// z.array(hubSourceExclusionSchema).max(50).optional(): not a list (null included), more than 50
// entries, or an entry that is not an object with a UserHubSourceType `type` and a positive integer
// `targetId` is the BAD_REQUEST; other keys of an entry are stripped. Without a hub it is validated and
// read by nothing.
func (in *InfiniteInput) parseHub(m map[string]any) error {
	if v, ok := m["hubId"]; ok {
		f, err := number(v)
		if err != nil {
			return fallback.NewfSafe("input-invalid", "hubId", "hubId: %T", v)
		}
		if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return fallback.NewfSafe("input-hubId", "not-int4", "hubId: %v", v)
		}
		in.HubID = int(f)
	}
	if v, ok := m["hubExcludedSources"]; ok {
		list, isList := v.([]any)
		if !isList || len(list) > maxHubExcludedSources {
			return fallback.NewfSafe("input-invalid", "hubExcludedSources", "hubExcludedSources: %T", v)
		}
		for _, e := range list {
			entry, isObj := e.(map[string]any)
			if !isObj {
				return fallback.NewfSafe("input-invalid", "hubExcludedSources", "hubExcludedSources entry: %T", e)
			}
			typ, isStr := entry["type"].(string)
			f, err := number(entry["targetId"])
			if !isStr || !hubSourceTypes[typ] || err != nil || f != math.Trunc(f) || f <= 0 {
				return fallback.NewfSafe("input-invalid", "hubExcludedSources", "hubExcludedSources entry: %v", e)
			}
			if f <= math.MaxInt32 {
				in.HubExcludedSources = append(in.HubExcludedSources, HubSourceRef{Type: typ, TargetID: int(f)})
			}
		}
	}
	if in.HubID != 0 && in.dbPath() {
		// The schema's superRefine reads requiresImageDbPath on the input as sent (before the
		// handler withdraws a foreign `publishedOnly`).
		return fallback.NewfSafe("input-invalid", "hubId", "hubId beside a Postgres-path input")
	}
	return nil
}

// parseInputPorts reads the inputs InfinitePorts lifts from the unsupported list (each only with its
// switch on; off, a present value has already fallen back in parseInput), before the hub's superRefine
// reads requiresImageDbPath. A value the schema rejects is its BAD_REQUEST (`input-invalid`):
//   - `notPublished`, `scheduled`: z.coerce.boolean().optional(), so absent is none and any present
//     value is Boolean(value) (jsTruthy);
//   - `jumpTo`: jumpToMonthSchema.optional(), a string matching `^\d{4}-(0[1-9]|1[0-2])$` (a null is
//     rejected too);
//   - `includeBaseModel`, `hidden`: z.boolean().optional() (a null is rejected too);
//   - `imageId`: z.number().optional() (a null is rejected too); a number that is not an int4 integer
//     falls back (`input-imageId`, detail not-int4): Node binds it against the integer id column.
func (in *InfiniteInput) parseInputPorts(m map[string]any, ports InfinitePorts) error {
	if v, ok := m["notPublished"]; ok && ports.NotPublished {
		in.NotPublished = jsTruthy(v)
	}
	if v, ok := m["scheduled"]; ok && ports.Scheduled {
		in.Scheduled = jsTruthy(v)
	}
	if v, ok := m["jumpTo"]; ok && ports.JumpTo {
		s, isStr := v.(string)
		if !isStr || !feedsvc.ValidJumpTo(s) {
			return fallback.NewfSafe("input-invalid", "jumpTo", "jumpTo: %T", v)
		}
		in.JumpTo = s
	}
	var err error
	if ports.IncludeBaseModel {
		if in.IncludeBaseModel, err = optionalBool(m, "includeBaseModel"); err != nil {
			return err
		}
	}
	if ports.Hidden {
		if in.Hidden, err = optionalBool(m, "hidden"); err != nil {
			return err
		}
	}
	if ports.WithTags {
		// The schema's transform: a true `withTags` adds 'tags' to `include` (after its default), so the
		// page is the one an `include` holding 'tags' gets; false adds nothing.
		withTags, err := optionalBool(m, "withTags")
		if err != nil {
			return err
		}
		if withTags {
			in.IncludeTags = true
		}
	}
	if v, ok := m["imageId"]; ok && ports.ImageID {
		f, err := number(v)
		if err != nil {
			return fallback.NewfSafe("input-invalid", "imageId", "imageId: %T", v)
		}
		if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return fallback.NewfSafe("input-imageId", "not-int4", "imageId: %v", v)
		}
		in.ImageID = int(f)
	}
	return nil
}

// optionalBool reads a z.boolean().optional() key: absent is false; a present value that is not a
// boolean (a null included) is the schema's BAD_REQUEST (`input-invalid`).
func optionalBool(m map[string]any, key string) (bool, error) {
	v, ok := m[key]
	if !ok {
		return false, nil
	}
	b, isBool := v.(bool)
	if !isBool {
		return false, fallback.NewfSafe("input-invalid", key, "%s: %T", key, v)
	}
	return b, nil
}

// strippedUnknownKeys are the keys outside getInfiniteImagesSchema that production's image.getInfinite
// requests carry (2026-11-29: `deleted`, `id`, `imageIds`, `includeMeta`, `nsfw`), which zod strips and
// InfinitePorts.UnknownKey reads as absent. Only these, by the owner's decision: any other unknown key
// stays the `input-unknown-key` hand-back, so a key the app adds to the schema before this service
// knows it is never answered as though it were absent (DESIGN.md §5.1's deploy-gap guard). Matched
// case-sensitively, as zod matches keys. TestStrippedUnknownKeysAreStrippedByZod fails when the schema
// gains one.
var strippedUnknownKeys = []string{"deleted", "id", "imageIds", "includeMeta", "nsfw"}

// strippedNextCursor is the key InfinitePorts.NextCursor reads as absent: outside
// getInfiniteImagesSchema, so zod strips it, and nothing ahead of the schema reads it
// (applyDomainFeature reads the levels, noEdgeCacheWhen the viewer-scoped keys). Production's
// image.getInfinite requests carry it (2026-12-02: every `input-unknown-key` hand-back over 6h was
// this key). TestStrippedNextCursorIsStrippedByZod fails when the schema gains it.
const strippedNextCursor = "nextCursor"

// strippedClientKeys are the keys InfinitePorts.ClientKeys reads as absent: outside
// getInfiniteImagesSchema, so zod strips them, and nothing in the app reads either one, ahead of the
// schema or anywhere else (no source in this repository sends or names them: a client outside it
// does). Production's image.getInfinite requests carry them in bursts (2026-12-02: after the
// nextCursor port, nearly every `input-unknown-key` hand-back named one of the two). Matched
// case-sensitively, as zod matches keys. TestStrippedClientKeysAreStrippedByZod fails when the schema
// gains one.
var strippedClientKeys = []string{"accept_types", "deletedUser"}

// withStrippedUnknownKeys is absent plus strippedUnknownKeys (a copy).
func withStrippedUnknownKeys(absent map[string]bool) map[string]bool {
	return withAbsentKeys(absent, strippedUnknownKeys...)
}

// withAbsentKeys is absent plus keys (a copy).
func withAbsentKeys(absent map[string]bool, keys ...string) map[string]bool {
	out := make(map[string]bool, len(absent)+len(keys))
	for k := range absent {
		out[k] = true
	}
	for _, k := range keys {
		out[k] = true
	}
	return out
}

// withoutKey is list without key (a copy).
func withoutKey(list []string, key string) []string {
	out := make([]string, 0, len(list))
	for _, k := range list {
		if k != key {
			out = append(out, k)
		}
	}
	return out
}

// inputIDs reads `ids` (z.array(z.number()).max(200).optional()), kept as sent. A present value that
// is not a list (null included), an entry that is not a number, or more than 200 entries is the
// schema's BAD_REQUEST (input-invalid). A number the schema accepts but that is not an int4 integer
// falls back (`ids-not-int4`): Node binds the list as `::int[]`, and Postgres refuses it (a 500 this
// service does not reproduce).
func inputIDs(v any) ([]int, error) {
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.NewfSafe("input-invalid", "ids", "ids: %T", v)
	}
	if len(list) > maxInputIDs {
		return nil, fallback.NewfSafe("input-invalid", "ids", "ids: %d entries", len(list))
	}
	out := make([]int, 0, len(list))
	for _, e := range list {
		f, err := number(e)
		if err != nil {
			return nil, fallback.NewfSafe("input-invalid", "ids", "ids entry: %T", e)
		}
		if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return nil, fallback.Newf("ids-not-int4", "%v", e)
		}
		out = append(out, int(f))
	}
	return out, nil
}

// reactionList reads `reactions` (z.array(z.enum(ReviewReactions)).optional()), kept as sent (order
// and repeats: Node binds the whole list into `IN (…)`). Not a list (null included), or an entry that
// is not a ReviewReactions value, is the schema's BAD_REQUEST (input-invalid).
func reactionList(v any) ([]string, error) {
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.NewfSafe("input-invalid", "reactions", "reactions: %T", v)
	}
	out := make([]string, 0, len(list))
	for _, e := range list {
		s, ok := e.(string)
		if !ok || !reviewReactions[s] {
			return nil, fallback.NewfSafe("input-invalid", "reactions", "reactions entry: %v", e)
		}
		out = append(out, s)
	}
	return out, nil
}

// parseCollection reads `collectionId` and `collectionTagId` (both z.number().optional()). Not a
// number is the schema's BAD_REQUEST (input-invalid). A collectionId that is not a positive int4
// integer falls back (`collection-id`: 0 is no collection in Node, which then routes the request
// elsewhere; any other such value is bound and matches no collection there). A non-zero
// collectionTagId that is not an int4 integer falls back (`collection-tag-id`: Node inlines it into
// the SQL text), and one without a collection is Node's BAD_REQUEST (`input-collectionTagId`).
func (in *InfiniteInput) parseCollection(m map[string]any) error {
	if v, ok := m["collectionId"]; ok && v != nil {
		f, err := number(v)
		if err != nil {
			return fallback.NewfSafe("input-invalid", "collectionId", "collectionId: %v", v)
		}
		if f != math.Trunc(f) || f < 1 || f > math.MaxInt32 {
			return fallback.Newf("collection-id", "%v", v)
		}
		in.CollectionID = int(f)
	}
	if v, ok := m["collectionTagId"]; ok && v != nil {
		f, err := number(v)
		if err != nil {
			return fallback.NewfSafe("input-invalid", "collectionTagId", "collectionTagId: %v", v)
		}
		if f == 0 {
			return nil // falsy: no tag filter, and no BAD_REQUEST without a collection
		}
		if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return fallback.Newf("collection-tag-id", "%v", v)
		}
		if in.CollectionID == 0 {
			return fallback.Newf("input-collectionTagId", "%v", v)
		}
		in.CollectionTagID = int(f)
	}
	return nil
}

// without is a copy of m without key.
func without(m map[string]any, key string) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		if k != key {
			out[k] = v
		}
	}
	return out
}

// baseModelNames reads `baseModels` (z.string().array()): a list of strings, kept as sent (order,
// repeats and empty strings included: getAllImages binds the whole list, the feed query drops the
// empty ones). A present value that is not a list (a literal null included: the field is
// `.optional()`, not `.nullish()`), or an entry that is not a string, is the schema's BAD_REQUEST
// (input-invalid). The caller skips an absent key, which is no filter.
func baseModelNames(v any) ([]string, error) {
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.NewfSafe("input-invalid", "baseModels", "baseModels: %T", v)
	}
	out := make([]string, 0, len(list))
	for _, e := range list {
		s, ok := e.(string)
		if !ok {
			return nil, fallback.NewfSafe("input-invalid", "baseModels", "baseModels entry: %T", e)
		}
		out = append(out, s)
	}
	return out, nil
}

// unreadIncludes are imageInclude values getAllImagesUncaptured never reads: an `include` holding them
// is answered as the same list without them (with no 'cosmetics' left, as the list without cosmetics
// is). Only image.getInfinite: the posts gallery still falls back on them.
var unreadIncludes = map[string]bool{"count": true, "report": true}

// withoutUnreadIncludes is m with unreadIncludes removed from its `include` list (a copy; m itself when
// there is none). Any other value, a non-string entry included, is left for parseInput to judge.
func withoutUnreadIncludes(m map[string]any) map[string]any {
	list, ok := m["include"].([]any)
	if !ok {
		return m
	}
	kept := make([]any, 0, len(list))
	for _, e := range list {
		if s, isStr := e.(string); !isStr || !unreadIncludes[s] {
			kept = append(kept, e)
		}
	}
	if len(kept) == len(list) {
		return m
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	out["include"] = kept
	return out
}

// withoutInclude is m with every `include` entry equal to name removed (a copy), and whether it held
// one; m itself when it holds none. A non-list `include` is left for parseInput to judge.
func withoutInclude(m map[string]any, name string) (map[string]any, bool) {
	list, ok := m["include"].([]any)
	if !ok {
		return m, false
	}
	kept := make([]any, 0, len(list))
	for _, e := range list {
		if e != name {
			kept = append(kept, e)
		}
	}
	if len(kept) == len(list) {
		return m, false
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	out["include"] = kept
	return out, true
}

// hydration is what the include list hydrates: 'profilePictures', 'cosmetics', 'tags' and
// 'metaSelect'.
func (in *InfiniteInput) hydration() includes {
	return includes{profilePictures: in.IncludeProfilePictures, cosmetics: in.IncludeCosmetics, tags: in.IncludeTags,
		metaSelect: in.MetaSelect, baseModel: in.IncludeBaseModel}
}

// prioritized is getAllImages' prioritizeUser: a non-empty prioritizedUserIds.
func (in *InfiniteInput) prioritized() bool {
	return len(in.PrioritizedUserIDs) > 0
}

// prioritizedSystemUser is getAllImages' prioritizseIsSystemUser: exactly the system user (-1).
func (in *InfiniteInput) prioritizedSystemUser() bool {
	return len(in.PrioritizedUserIDs) == 1 && in.PrioritizedUserIDs[0] == -1
}

// ViewerScoped is isViewerScopedInfiniteFeed (src/server/schema/image.schema.ts) for the inputs this
// port answers; the rest of that list falls back to the app. The answer depends on the viewer, so it
// is not edge-cached.
func (in *InfiniteInput) ViewerScoped() bool {
	return len(in.Reactions) > 0 || in.Followed || in.Hidden || in.Pending || in.NotPublished || in.Scheduled || in.Hat
}

// scopedFeed is the handler's isScopedImageFeed (a model, hub, creator, collection or picked images,
// not the main feed) for the inputs this port reads (`imageId` with InfinitePorts.ImageID); `reviewId`
// falls back in parsing.
func (in *InfiniteInput) scopedFeed() bool {
	return in.ModelID != 0 || in.ModelVersionID != 0 || in.Model3DID != 0 || in.HubID != 0 || in.CollectionID != 0 ||
		in.PostID != 0 || len(in.PostIDs) > 0 || in.UserID != 0 || in.Username != "" || len(in.IDs) > 0 || in.ImageID != 0 || in.HasRemixOfID
}

// ownScoped is applyAddonExclusions' isOwnScoped for this input (see ownScope).
func (in *InfiniteInput) ownScoped(viewerID int, viewerUsername string) bool {
	return ownScope(viewerID, viewerUsername, in.UserID, in.Username)
}

// ownScope is applyAddonExclusions' isOwnScoped, read on the creator the feed filters by: the
// `userId` whenever present (equal to the viewer's id, whatever `username` says), otherwise the
// `username` (the viewer's, case-insensitively). 0 / "" is no identifier (Node's falsy checks).
func ownScope(viewerID int, viewerUsername string, userID int, username string) bool {
	if userID != 0 {
		return viewerID != 0 && userID == viewerID
	}
	return username != "" && viewerUsername != "" && strings.EqualFold(username, viewerUsername)
}

// dbPath is requiresImageDbPath for the supported inputs: `requiringMeta` beside a `userId` (the feed
// has no filter for metadata-blocked images), a post's media, several posts' media (`postIds`), a
// collection, reactions, ids, a model without a version (the feed has no model dimension),
// prioritizedUserIds with a model or version scope, or `publishedOnly` beside a `userId` (the
// own-content submit pickers; the handler reads it after its withdrawal, withPublishedOnlyScoped, the
// schema's hub check before it), `hidden` (InfinitePorts.Hidden) or `imageId` (InfinitePorts.ImageID).
func (in *InfiniteInput) dbPath() bool {
	return in.Hidden || (in.RequiringMeta && in.UserID != 0) ||
		in.PostID != 0 || len(in.PostIDs) > 0 || in.CollectionID != 0 || len(in.Reactions) > 0 || in.ImageID != 0 ||
		len(in.IDs) > 0 ||
		(in.ModelID != 0 && in.ModelVersionID == 0) ||
		(in.prioritized() && (in.ModelID != 0 || in.ModelVersionID != 0)) ||
		(in.PublishedOnly && in.UserID != 0)
}

// ReasonOwnMediaTab is the hand-back for the viewer's own media tab (ownMediaTab) where it is not
// computed (InfinitePorts.OwnMediaTab off, or a sub-shape outside ownTabServed or parseOwnTabCursor):
// the session's viewer decides it, not the request alone.
const ReasonOwnMediaTab = "infinite-own-media-tab"

// ownMediaTab is isOwnMediaTabRead (src/server/schema/image.schema.ts): the viewer's own media tab in
// Newest or Oldest order, which Node reads from Postgres with the owner's held and still-scanning
// images (ImagesQuery.OwnTab, behind InfinitePorts.OwnMediaTab; off, the shape falls back). viewerID
// is the session viewer's (req.Viewer), never a key user's: a key has no owner view.
func (in *InfiniteInput) ownMediaTab(viewerID int) bool {
	return viewerID != 0 && in.UserID == viewerID && (in.Sort == SortNewest || in.Sort == SortOldest) &&
		in.HubID == 0 && !in.NotPublished && !in.dbPath() && !in.ownMediaTabNarrowed()
}

// ownTabServed is the part of the own media tab this port computes (InfinitePorts.OwnMediaTab): the
// shapes getAllImagesUncaptured reads by sortAt (`ownTabBySortAt`). With `pending` (effectivePending;
// `pendingReviewOnly` falls back at parse) or `prioritizedUserIds` Node keeps the id order and its
// pending or plain visibility under `ownerSeesHeld`; those stay the fallback.
func (in *InfiniteInput) ownTabServed() bool {
	return !in.Pending && !in.prioritized()
}

// ownTabCursorRE is the one cursor an owner media tab page hands out: Postgres' text of
// `CONCAT(i."sortAt", '|', i."id")` for a timestamp(3) sortAt (ISO DateStyle, no zone, the fraction's
// trailing zeros dropped, none when it is zero) and a positive int4 id.
var ownTabCursorRE = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\|([1-9]\d{0,9})$`)

// parseOwnTabCursor is getRowCursor's parseCursor for the owner media tab's two fields (`sortAt`,
// `id`): the timestamp read as dayjs.utc reads it after normalizeCursorTimestamp (the fraction padded
// to milliseconds), the id by parseInt. nil with ok for no cursor (a falsy one: Node adds no clause).
// Anything but a cursor this route itself issued (ownTabCursorRE, a real calendar instant, an id
// within int4) is not ok: Node answers it (a 400, or a date dayjs rolls over), so it falls back.
func parseOwnTabCursor(in *Input) (*OwnTabCursor, bool) {
	if in.CursorText == "" {
		// A number: 0 is no cursor; any other is a scalar for a two-field sort, Node's 400.
		return nil, in.Cursor == 0
	}
	m := ownTabCursorRE.FindStringSubmatch(in.CursorText)
	if m == nil {
		return nil, false
	}
	n := make([]int, 7)
	for i := 1; i <= 6; i++ {
		n[i-1], _ = strconv.Atoi(m[i])
	}
	frac := m[7] + "000"
	n[6], _ = strconv.Atoi(frac[:3])
	id, err := strconv.ParseInt(m[8], 10, 64)
	if err != nil || id > math.MaxInt32 || n[0] < 1970 {
		return nil, false
	}
	at := time.Date(n[0], time.Month(n[1]), n[2], n[3], n[4], n[5], n[6]*int(time.Millisecond), time.UTC)
	if at.Year() != n[0] || int(at.Month()) != n[1] || at.Day() != n[2] || at.Hour() != n[3] || at.Minute() != n[4] || at.Second() != n[5] {
		return nil, false // out of range: dayjs would roll it over
	}
	return &OwnTabCursor{SortAt: at, ID: int(id)}, true
}

// Twin of ownMediaTabNarrowed (src/server/schema/image.schema.ts); the two lists change together.
// `reviewId` is absent: Parse falls back on it. `include` holding 'meta' arrives as WithMeta.
// generation, followed and newCreators stay on the owner read: Node's feed mapper refuses them beside
// a userId, which would answer an empty page.
func (in *InfiniteInput) ownMediaTabNarrowed() bool {
	return len(in.BaseModels) > 0 || len(in.Tools) > 0 || len(in.Techniques) > 0 || len(in.Tags) > 0 ||
		in.FromPlatform || in.WithMeta || (in.Period != "" && in.Period != "AllTime") ||
		in.ModelVersionID != 0 || in.Model3DID != 0
}

// withPublishedOnlyScoped is getInfiniteImagesHandler's `scopedInput`: `publishedOnly` beside a
// `userId` that is not the viewer's own (`unhatted.userId !== user?.id`; signed out or banned, no
// viewer, so any `userId`) is withdrawn, so it neither routes the request to Postgres nor reaches the
// feed mapper. Only `userId` is compared: a `username` scope keeps the flag. in itself when nothing
// is withdrawn, else a copy.
func (in *InfiniteInput) withPublishedOnlyScoped(viewerID int) *InfiniteInput {
	if !in.PublishedOnly || in.UserID == 0 || in.UserID == viewerID {
		return in
	}
	cp := *in
	cp.PublishedOnly = false
	return &cp
}

// addonScope is the scope the addons resolve under: `newCreators` for the board (both
// enforceBlockedBrowsingTags callers pass `scope: input.newCreators ? 'newCreators' : undefined`).
func (in *InfiniteInput) addonScope() string {
	if in.NewCreators {
		return "newCreators"
	}
	return ""
}

// InfiniteSources is the lookups image.getInfinite reads beyond the page's hydration (implemented by
// *hydrate.Sources).
type InfiniteSources interface {
	PostVersions(ctx context.Context, postIDs []int) (map[int]int, error)
	VersionModels(ctx context.Context, versionIDs []int) (map[int]int, error)
	UserIDByUsername(ctx context.Context, username string) (int, bool, error)
	// UserFollows is getUserFollows: the ids the user follows (empty for none).
	UserFollows(ctx context.Context, userID int) ([]int, error)
	// CollectionPermission is the collection's row getUserCollectionPermissionsById decides `read`
	// on, with the viewer's contributor permissions (viewerID 0: signed out); nil when the collection
	// does not exist.
	CollectionPermission(ctx context.Context, collectionID, viewerID int) (*hydrate.CollectionPermission, error)
	// VersionShowcase is what the version-showcase cache says about the versions (hydrate.Showcase),
	// a version it holds no usable entry for answered from the replica when misses are computed; an
	// error is a failed read (the replica, the cache or a lag flag; the state is then ShowcaseCurated).
	VersionShowcase(ctx context.Context, versionIDs []int) (hydrate.Showcase, error)
	// VersionShowcaseReadThrough is VersionShowcase with the misses Node's fetch looks up decided as
	// it decides them (hydrate.Sources.VersionShowcaseReadThrough; InfinitePorts.ShowcaseMiss).
	VersionShowcaseReadThrough(ctx context.Context, versionIDs []int) (hydrate.Showcase, error)
}

// maxFollowedBinds bounds the follow list the Postgres path binds (`i."userId" IN (…)`, one Prisma
// parameter per id in Node, against Postgres' 65535 per statement): a longer list falls back
// (followed-db-many). It is the feed's own MAX_FOLLOWED, so a list the feed path answers is never
// refused here.
const maxFollowedBinds = feedsvc.MaxFollowed

// BlockedTagsKey is REDIS_KEYS.SYSTEM.BLOCKED_BROWSING_TAGS, on the cache cluster.
const BlockedTagsKey = "system:blocked-browsing-tags"

// BlockedTagsTTL is SYSTEM_CACHE_INPROC_TTL_MS: how long getBlockedBrowsingTags' in-process memo
// (createTtlMemo) serves a list it read before reading the cache again.
const BlockedTagsTTL = 30 * time.Second

// blockedTagsReadTimeout bounds the one shared read of a refresh (it runs detached from any one
// caller's context, so a caller that leaves cannot fail the others waiting on it).
const blockedTagsReadTimeout = 2 * time.Second

// BlockedTags reads getBlockedBrowsingTags' list of `system:blocked-browsing-tags`: its ids
// (image.getInfinite) and its lowercased names (model.getAll). A key Node would rebuild (absent or
// unreadable as a list) falls back, as does a read error.
//
// Like Node's createTtlMemo, a list read successfully is served from memory for TTL; an error is
// never memoized (the next call reads again). Concurrent callers of an expired memo share one read
// (single flight). The returned maps are shared: callers must not modify them. One BlockedTags is
// shared by every procedure that reads the list, as the one memo is in Node.
type BlockedTags struct {
	Cache  redis.UniversalClient
	Prefix string
	// TTL is the memo's lifetime (0 = BlockedTagsTTL; negative = no memo).
	TTL time.Duration
	// Now is the memo's clock (nil = time.Now; tests replace it).
	Now func() time.Time

	mu      sync.Mutex
	memo    *blockedList
	readAt  time.Time
	refresh singleflight.Group
}

// blockedList is one read of the list. Each consumer's own reading of an entry it cannot use (a
// non-integer id, a nameless entry) is its own error, kept beside the other's result: in Node the
// memo holds the list and each consumer fails on it on every call.
type blockedList struct {
	ids      map[int]bool
	idsErr   error
	names    map[string]bool
	namesErr error
	// namesASCII: every name is ASCII, so its strings.ToLower is JS's toLowerCase.
	namesASCII bool
	// jsNames are the names JSLower decides, lowercased as JS lowercases them; jsSigma reports a name
	// whose lowercase holds a sigma (σ or ς: a U+03A3 in it, left out of jsNames since JS lowercases it
	// by its neighbours, or a lowercase sigma), jsUndecided a name JSLower does not decide at all.
	jsNames              map[string]bool
	jsSigma, jsUndecided bool
	// jsSigmaUpper: a name holds a U+03A3 (its lowercase is not decided here, so left out of jsNames).
	jsSigmaUpper bool
}

// IDs returns the blocked tag ids.
func (b *BlockedTags) IDs(ctx context.Context) (map[int]bool, error) {
	l, err := b.list(ctx)
	if err != nil {
		return nil, err
	}
	return l.ids, l.idsErr
}

// Names returns the blocked tag names, lowercased (`t.name.toLowerCase()`).
func (b *BlockedTags) Names(ctx context.Context) (map[string]bool, error) {
	l, err := b.list(ctx)
	if err != nil {
		return nil, err
	}
	return l.names, l.namesErr
}

// NamesASCII returns the blocked tag names as Names does, and whether every name is ASCII: only then
// is each lowercased name exactly JS's toLowerCase (Go's tables map a few non-ASCII letters to ASCII
// that JS does not, U+0130 among them).
func (b *BlockedTags) NamesASCII(ctx context.Context) (map[string]bool, bool, error) {
	l, err := b.list(ctx)
	if err != nil {
		return nil, false, err
	}
	return l.names, l.namesASCII, l.namesErr
}

// BlockedNameMatch is isBlockedTagName (src/server/utils/blocked-browsing-tags.ts) for name: whether
// `name.toLowerCase()` is one of the blocked tags' `t.name.toLowerCase()`, with JS's lowercasing
// (JSLower). decided is false when that is not decided here: a blocked name or the name holds a code
// point JSLower does not decide, or both lowercase to text holding a sigma (σ or ς) while one of them
// holds a U+03A3, whose final form JS decides by its neighbours. A name whose lowercase holds a sigma
// matches no blocked name whose lowercase holds none, so it is decided against a list without one.
func (b *BlockedTags) BlockedNameMatch(ctx context.Context, name string) (blocked, decided bool, err error) {
	l, err := b.list(ctx)
	if err != nil {
		return false, false, err
	}
	if l.namesErr != nil {
		return false, false, l.namesErr
	}
	if l.jsUndecided {
		return false, false, nil
	}
	lower, ok, sigma := JSLower(name)
	if !ok {
		return false, false, nil
	}
	if HasSigma(lower) {
		if !l.jsSigma {
			// No blocked name lowercases to a sigma: none can equal this one.
			return false, true, nil
		}
		if sigma || l.jsSigmaUpper {
			// One side's U+03A3 may lowercase to either form.
			return false, false, nil
		}
	}
	return l.jsNames[lower], true, nil
}

func (b *BlockedTags) list(ctx context.Context) (*blockedList, error) {
	ttl := b.TTL
	if ttl == 0 {
		ttl = BlockedTagsTTL
	}
	now := time.Now
	if b.Now != nil {
		now = b.Now
	}
	if ttl > 0 {
		b.mu.Lock()
		l, fresh := b.memo, b.memo != nil && now().Sub(b.readAt) < ttl
		b.mu.Unlock()
		if fresh {
			return l, nil
		}
	}
	ch := b.refresh.DoChan("list", func() (any, error) {
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), blockedTagsReadTimeout)
		defer cancel()
		l, err := b.read(rctx)
		if err != nil {
			return nil, err
		}
		b.mu.Lock()
		b.memo, b.readAt = l, now()
		b.mu.Unlock()
		return l, nil
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return nil, res.Err
		}
		return res.Val.(*blockedList), nil
	}
}

// read is one read of the cache key, without the memo.
func (b *BlockedTags) read(ctx context.Context) (*blockedList, error) {
	raw, err := b.Cache.Get(ctx, b.Prefix+BlockedTagsKey).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, fallback.New("blocked-tags-miss")
	}
	if err != nil {
		return nil, fallback.Wrap("blocked-tags-read-failed", err)
	}
	return parseBlockedList(raw)
}

// parseBlockedList reads a cached `[{id, name}]` list. Anything but a JSON array is a value Node
// would replace from the database (its JSON.parse / Array.isArray guard), which this service does
// not read.
func parseBlockedList(raw []byte) (*blockedList, error) {
	var list []map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&list); err != nil || list == nil {
		return nil, fallback.New("blocked-tags-stale")
	}
	l := &blockedList{ids: make(map[int]bool, len(list)), names: make(map[string]bool, len(list)), namesASCII: true,
		jsNames: make(map[string]bool, len(list))}
	for _, t := range list {
		n, _ := t["id"].(json.Number)
		f, err := n.Float64()
		if err != nil || f != math.Trunc(f) {
			l.ids, l.idsErr = nil, fallback.New("blocked-tags-stale")
		} else if l.ids != nil {
			l.ids[int(f)] = true
		}
		name, ok := t["name"].(string)
		if !ok {
			// `t.name.toLowerCase()` throws on a nameless entry: a 500 this service does not mimic.
			l.names, l.namesErr = nil, fallback.New("blocked-tags-stale")
		} else if l.names != nil {
			l.names[strings.ToLower(name)] = true
			l.namesASCII = l.namesASCII && IsASCII(name)
			switch lower, ok, sigma := JSLower(name); {
			case !ok:
				l.jsUndecided = true
			case sigma:
				l.jsSigma, l.jsSigmaUpper = true, true
			default:
				l.jsNames[lower] = true
				l.jsSigma = l.jsSigma || HasSigma(lower)
			}
		}
	}
	return l, nil
}

// ParseBlockedTags reads a cached `[{id, name}]` list's ids.
func ParseBlockedTags(raw []byte) (map[int]bool, error) {
	l, err := parseBlockedList(raw)
	if err != nil {
		return nil, err
	}
	return l.ids, l.idsErr
}

// ParseBlockedTagNames reads a cached `[{id, name}]` list's names, lowercased.
func ParseBlockedTagNames(raw []byte) (map[string]bool, error) {
	l, err := parseBlockedList(raw)
	if err != nil {
		return nil, err
	}
	return l.names, l.namesErr
}

// ImageTagGate is getImageTagGateIds (src/server/redis/image-tag-gate-ids.ts) as the tag-ids miss
// computation's hydrate.MissCompute.TagGate: every tag id a browsing rule can hide content by, the
// blocked browsing tags' ids and the excludedTagIds of every addon, the defaults' and the configured
// ones'. A blocked-list read that fails (or a list Node would rebuild from the database) is the
// gate's error. The returned map is the caller's.
func ImageTagGate(blocked *BlockedTags, addons func(context.Context) []browsing.Addon) func(context.Context) (map[int]bool, error) {
	return func(ctx context.Context) (map[int]bool, error) {
		if blocked == nil {
			return nil, errors.New("no blocked-tag list configured")
		}
		ids, err := blocked.IDs(ctx)
		if err != nil {
			return nil, err
		}
		out := make(map[int]bool, len(ids))
		for id := range ids {
			out[id] = true
		}
		add := func(list []browsing.Addon) {
			for _, a := range list {
				for _, id := range a.ExcludedTagIDs {
					out[id] = true
				}
			}
		}
		add(browsing.DefaultAddons)
		if addons != nil {
			add(addons(ctx))
		}
		return out, nil
	}
}

// InfiniteDeps are image.getInfinite's collaborators: the gallery port's (feed client, replica,
// caches, hydration, addons, flag mirrors) plus the lookups it reads itself.
type InfiniteDeps struct {
	*Deps
	// ServeFeedHydrateEmpty is FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY: a feed page whose ids the
	// replica hydrates none of is Node's answer to it (answerWithoutFeed('website')'s hydrate:empty:
	// `{ items: [], nextCursor, source: 'feed' }`) instead of the `feed-hydrate-empty` fallback.
	ServeFeedHydrateEmpty bool
	Sources               InfiniteSources
	Blocked               *BlockedTags
	// NewCreators reads the "new & upcoming" boards (`newCreators`); nil = not configured (a request
	// with `newCreators: true` falls back).
	NewCreators *NewCreatorBoards
	// Ports are the input shapes (ParseInfiniteWith) and fallback reasons served behind their own
	// switch, all off by default.
	Ports InfinitePorts
	// RandomSeed reads a collection's Random seed (InfinitePorts.SortRandom); nil = not configured (a
	// Random request that needs the stored seed falls back).
	RandomSeed *RandomSeed
	// GalleryHolds computes a gallery-settings miss's hold (Ports.GallerySettingsMiss); nil = not
	// configured (the miss falls back).
	GalleryHolds GalleryHoldSource
	// Hubs reads the hub tables (Ports.HubID); nil = Gallery's replica.
	Hubs HubReader
	// Primary is the primary database (Node's dbWrite), read only by a `username` the replica misses
	// (FEED_GO_INFINITE_SERVE_USERNAME_MISS sets it): a user there is the creator scope, none on the feed
	// path getAllImagesIndex's 404 (userNotFound, written by the server behind the same switch); nil =
	// that miss falls back (`username-miss`).
	Primary hydrate.Querier
}

// hubDeps are the hub resolution's reads: Hubs (or the gallery store), the version→model cache and
// the hold gallery the gallery gates read.
func (d *InfiniteDeps) hubDeps() hubDeps {
	var hubs HubReader = d.Gallery
	if d.Hubs != nil {
		hubs = d.Hubs
	}
	return hubDeps{hubs: hubs, models: d.Sources, holds: d.holdGallery()}
}

// postGalleryWithheld is getGalleryPostIds past its first read: it drops the listed posts withheld
// from the viewer from in.PostIDs, and reports withheld when none is left. Mutates in.
func postGalleryWithheld(ctx context.Context, d *InfiniteDeps, in *InfiniteInput, viewerID int) (bool, error) {
	if in.ModelID != 0 || in.ModelVersionID != 0 || in.PostID != 0 {
		if withheld, err := singleGalleryWithheld(ctx, d, in, viewerID); err != nil || withheld {
			return true, err
		}
	}
	if len(in.PostIDs) == 0 {
		return false, nil
	}
	listed := hydrate.Unique(in.PostIDs)
	// A listed post not found yet could be on any model: only WithheldPosts can clear it.
	found, err := postsFound(ctx, d, listed)
	if err != nil {
		return true, err
	}
	if found {
		modelIDs, _, err := resolveImageModelIDs(ctx, d.Sources, 0, 0, 0, listed)
		if err != nil {
			return true, err
		}
		if withheld, err := d.Gallery.Withheld(ctx, modelIDs, viewerID); err != nil || !withheld {
			return err != nil, err
		}
	}
	held, err := d.Gallery.WithheldPosts(ctx, listed, viewerID)
	if err != nil {
		return true, err
	}
	visible := make([]int, 0, len(listed))
	for _, id := range listed {
		if !held[id] {
			visible = append(visible, id)
		}
	}
	in.PostIDs = visible
	return len(visible) == 0, nil
}

func postsFound(ctx context.Context, d *InfiniteDeps, postIDs []int) (bool, error) {
	if len(postIDs) == 0 {
		return true, nil
	}
	posts, err := d.Sources.PostVersions(ctx, postIDs)
	if err != nil {
		return false, err
	}
	for _, id := range postIDs {
		if _, ok := posts[id]; !ok {
			return false, nil
		}
	}
	return true, nil
}

// singleGalleryWithheld is isModelGalleryWithheld for the request's single selectors (model, version,
// post): the author of the post sees its images on another's owner-only model; the model's own
// gallery stays its owner's.
func singleGalleryWithheld(ctx context.Context, d *InfiniteDeps, in *InfiniteInput, viewerID int) (bool, error) {
	modelIDs, ok, err := resolveImageModelIDs(ctx, d.Sources, in.ModelID, in.ModelVersionID, in.PostID, nil)
	if err != nil || !ok {
		return true, err
	}
	if withheld, err := d.Gallery.Withheld(ctx, modelIDs, viewerID); err != nil || !withheld {
		return err != nil, err
	}
	if viewerID <= 0 || in.PostID == 0 {
		return true, nil
	}
	galleryIDs, ok, err := resolveImageModelIDs(ctx, d.Sources, in.ModelID, in.ModelVersionID, 0, nil)
	if err != nil || !ok {
		return true, err
	}
	if withheld, err := d.Gallery.Withheld(ctx, galleryIDs, viewerID); err != nil || withheld {
		return true, err
	}
	held, err := d.Gallery.WithheldPosts(ctx, []int{in.PostID}, viewerID)
	return err != nil || len(held) > 0, err
}

// holdGallery is the gallery the hold gates read (heldLevels, heldByPost): the store, computing an
// absent gallery-settings key's hold when Ports.GallerySettingsMiss is on and GalleryHolds is set.
func (d *InfiniteDeps) holdGallery() V1Gallery {
	if d.Ports.GallerySettingsMiss {
		return HoldComputingGallery(d.Gallery, d.GalleryHolds)
	}
	return d.Gallery
}

// InfiniteRequest is one call.
type InfiniteRequest struct {
	Input *InfiniteInput
	// Viewer is nil when signed out or banned.
	Viewer *Viewer
	// ViewerUsername is the session user's name (the own-scope check reads it); "" when signed out.
	ViewerUsername string
	// KeyUser is the user of an API key with neither the owner's nor the moderator's view
	// (credentialViews: any key but a full-scope personal key), with Viewer nil: Node's `ctx.user`, read
	// only where getInfiniteImagesHandler and getAllImages read `user?.id` (`currentUserId`, `userId`)
	// rather than feedViewer's owner id. Its IsModerator is always false (withModeratorRightsFor withholds a
	// moderator's rights on such a key). nil for every other request.
	KeyUser *Viewer
	// Cap is the domain cap (browsing.DomainCap); 0 = uncapped.
	Cap int
	// BoardColor is getRequestBoardDomainColor of the request's host (browsing.HostColors.BoardColorOf):
	// which "new & upcoming" board `newCreators` reads.
	BoardColor string
}

// InfiniteAnswer is one computed answer.
type InfiniteAnswer struct {
	// Value is the procedure's result as Node returns it.
	Value superjson.Object
	// Trivial: no image row was loaded (a withheld or held gallery, a blocked tag scope, a shape the
	// feed cannot express, a feed page with no ids). Kept out of the served / match series.
	Trivial bool
}

// infiniteEmpty is the handler's own `{ items: [], nextCursor: undefined }` (a withheld or fully held
// gallery).
func infiniteEmpty() *InfiniteAnswer {
	return &InfiniteAnswer{Value: superjson.Object{
		{Key: "items", Val: []any{}}, {Key: "nextCursor", Val: superjson.Undefined{}},
	}, Trivial: true}
}

// infiniteFilters is enforceBlockedBrowsingTags' addon half plus applyHideChallengesExclusion, at
// the request's level: the addons' exclusions, except their tags on the viewer's own feed.
func infiniteFilters(in *InfiniteInput, addons []browsing.Addon, level int, viewer Viewer, viewerUsername string) AddonFilters {
	resolved := browsing.ResolveAddons(addons, AddonLevel(level), viewer.IsModerator, in.addonScope())
	excluded := append([]int(nil), in.ExcludedTagIDs...)
	if !in.ownScoped(viewer.ID, viewerUsername) && len(resolved.ExcludedTagIDs) > 0 {
		excluded = unionInts(excluded, resolved.ExcludedTagIDs)
	}
	if in.HideChallenges {
		excluded = unionInts(excluded, []int{challengeTagID})
	}
	return AddonFilters{
		ExcludedTagIDs: excluded,
		DisablePoi:     in.DisablePoi || resolved.DisablePoi,
		DisableMinor:   in.DisableMinor || resolved.DisableMinor,
	}
}

// ServeInfinite is getInfiniteImagesHandler (then withSharedFeedUsers, which changes no decoded
// value) for the supported subset.
func ServeInfinite(ctx context.Context, d *InfiniteDeps, req InfiniteRequest) (*InfiniteAnswer, error) {
	in := req.Input
	// user is Node's `ctx.user` (`user?.id`, `currentUserId`): the viewer, or a key user (KeyUser), who
	// has neither the owner's nor the moderator's view (viewer stays zero for them, below).
	var user Viewer
	switch {
	case req.Viewer != nil:
		user = *req.Viewer
	case req.KeyUser != nil:
		user = Viewer{ID: req.KeyUser.ID}
	}
	in = in.withPublishedOnlyScoped(user.ID)
	// `ownerSeesHeld`: the owner's own media tab is read from Postgres, whatever the index flag says.
	ownTab := req.Viewer != nil && in.ownMediaTab(req.Viewer.ID)
	if ownTab && (!d.Ports.OwnMediaTab || !in.ownTabServed()) {
		return nil, fallback.New(ReasonOwnMediaTab)
	}
	now := clock.Now()
	if d.Now != nil {
		now = d.Now()
	}
	if in.Hat && user.ID != 0 && !in.scopedFeed() && (!d.Ports.HatTurf || turfEventMayRun(now)) {
		// `turfEvent`: hat keys on a signed-in viewer's main feed ask the hat-turf flags and the event
		// engine (getHatTurfFeedEvent) whether the viewer plays, neither read here. Signed out (or
		// banned) or on a scoped feed Node never asks, and serves the feed without the keys; with
		// Ports.HatTurf, neither does it while no turf event can be running (hat_turf.go).
		return nil, fallback.New("infinite-hat-turf")
	}
	// A hub is only expressible on the feed path, so it pins it whatever the flag says (parseHub has
	// refused a hub beside a Postgres-path input).
	useIndex := in.HubID != 0 || (d.Config.ImageIndexFeed && !in.dbPath() && !ownTab)
	if useIndex && d.Feed == nil {
		return nil, fallback.New("index-feed-unconfigured")
	}
	var viewer Viewer
	viewerUsername := ""
	if req.Viewer != nil {
		viewer = *req.Viewer
		viewerUsername = req.ViewerUsername
	}
	level, _ := in.ApplyDomainCap(req.Cap, viewer.IsModerator)

	// The gallery gates (moderators are exempt from both): a taken-down or owner-only model's images only to its
	// owner, a minor or SFW-only model's only at its held level.
	if !viewer.IsModerator && (in.ModelID != 0 || in.ModelVersionID != 0 || in.PostID != 0 || len(in.PostIDs) > 0) {
		modelIDs, ok, err := resolveImageModelIDs(ctx, d.Sources, in.ModelID, in.ModelVersionID, in.PostID, in.PostIDs)
		if err != nil {
			return nil, err
		}
		if !ok {
			return infiniteEmpty(), nil
		}
		withheld, err := d.Gallery.Withheld(ctx, modelIDs, viewer.ID)
		if err != nil {
			return nil, err
		}
		listFound, err := postsFound(ctx, d, hydrate.Unique(in.PostIDs))
		if err != nil {
			return nil, err
		}
		if (withheld || !listFound) && (in.PostID != 0 || len(in.PostIDs) > 0) {
			// Narrow a copy: the request's own input must stay as sent.
			cp := *in
			in = &cp
			withheld, err = postGalleryWithheld(ctx, d, in, viewer.ID)
			if err != nil {
				return nil, err
			}
		}
		if withheld {
			return infiniteEmpty(), nil
		}
		levels, err := heldLevels(ctx, d.holdGallery(), modelIDs, "held-level-unset")
		if err != nil {
			return nil, err
		}
		if len(levels) > 0 {
			held := browsing.AllLevels
			for _, l := range levels {
				held &= l
			}
			if level &= held; level == 0 {
				return infiniteEmpty(), nil
			}
		}
	}

	filters := infiniteFilters(in, d.Addons.Addons(ctx), level, viewer, viewerUsername)
	// stripBlockedTagIds: a tag scope made only of blocked tags is an empty page.
	tags, allBlocked, err := stripBlockedTags(ctx, d.Blocked, in.Tags)
	if err != nil {
		return nil, err
	}
	// getAllImagesUncaptured (the Postgres path only): a sent level made only of unselectable bits
	// is an empty page too; the index path asks the feed at it.
	if allBlocked || (!useIndex && level != 0 && browsing.OnlySelectable(level) == 0) {
		// getAllImagesIndex's / getAllImagesUncaptured's own `{ nextCursor: undefined, items: [] }`;
		// the Postgres arm's caller stamps its source on it.
		v := superjson.Object{{Key: "nextCursor", Val: superjson.Undefined{}}, {Key: "items", Val: []any{}}}
		if !useIndex {
			v = append(v, superjson.Field{Key: "source", Val: "db"})
		}
		return &InfiniteAnswer{Value: v, Trivial: true}, nil
	}
	if served, err := model3dServed(ctx, d.Model3Ds, in.Model3DID, viewer); err != nil {
		return nil, err
	} else if !served {
		v := superjson.Object{{Key: "nextCursor", Val: superjson.Undefined{}}, {Key: "items", Val: []any{}}}
		if !useIndex {
			v = append(v, superjson.Field{Key: "source", Val: "db"})
		}
		return &InfiniteAnswer{Value: v, Trivial: true}, nil
	}
	userID := in.UserID
	if userID == 0 && in.Username != "" {
		id, found, err := d.Sources.UserIDByUsername(ctx, in.Username)
		if err != nil {
			return nil, err
		}
		if !found {
			// findUserIdByUsername reads the primary next (dbWrite); with no user there the index path
			// answers 404, the Postgres path later, after its own steps (handed back).
			if d.Primary == nil {
				return nil, fallback.New("username-miss")
			}
			if id, found, err = hydrate.UserIDByUsername(ctx, d.Primary, in.Username); err != nil {
				return nil, err
			}
			if !found {
				if useIndex {
					return nil, userNotFound()
				}
				return nil, fallback.New("username-miss")
			}
		}
		userID = id
	}
	// `followed`, signed in only: the viewer's follow list, read once and used by both the feed query
	// (serveImagesFromFeedService's followedUserIds) and the page query (getAllImagesUncaptured's
	// prefetchedUserFollows), each of which reads it again in Node (followedOn below). The user's, a key
	// user's too (`currentUserId`, `userId`: `user?.id`).
	followedOn := in.Followed && user.ID != 0
	var follows []int
	if followedOn {
		if follows, err = d.Sources.UserFollows(ctx, user.ID); err != nil {
			return nil, err
		}
		if !useIndex && len(follows) > maxFollowedBinds {
			// Node binds the list one parameter per id (Prisma.join); a list this long is not answered
			// here, whatever Node then does with it.
			return nil, fallback.Safef("followed-db-many", "%d", len(follows))
		}
	}
	// `newCreators`: the board of the request's color, read once and used by both the feed query
	// (serveImagesFromFeedService's newCreatorUserIds) and the page query (getAllImagesUncaptured's
	// prefetchedNewCreators), each of which reads the same cache entry in Node.
	var board []int
	if in.NewCreators {
		if board, err = d.NewCreators.UserIDs(ctx, NewCreatorBoardID(req.BoardColor)); err != nil {
			return nil, err
		}
	}

	// `hubId`: the hub's sources and the level the feed is asked at (resolveHubForFeed, read beside the
	// follow list and the board in Node). hubLevel is only the feed query's: the hydrate keeps the
	// request's own level (feedHydrateQuery hydrates `input`, not the hub-capped search input).
	var hub *feedsvc.Hub
	hubLevel := level
	if in.HubID != 0 {
		if hub, hubLevel, err = hubForFeed(ctx, d.hubDeps(), in.HubID, viewer, in.HubExcludedSources, level); err != nil {
			return nil, err
		}
	}

	q := ImagesQuery{
		Limit:          in.Limit,
		Cursor:         in.Cursor,
		Sort:           in.Sort,
		Period:         in.Period,
		PeriodMode:     in.PeriodMode,
		BrowsingLevel:  level,
		ModelID:        in.ModelID,
		ModelVersionID: in.ModelVersionID,
		Model3DID:      in.Model3DID,
		Types:          in.Types,
		Generation:     in.Generation,
		WithMeta:       in.WithMeta,
		FromPlatform:   in.FromPlatform,
		DisablePoi:     filters.DisablePoi,
		DisableMinor:   filters.DisableMinor,
		ExcludedTagIDs: filters.ExcludedTagIDs,
		ExcludedUsers:  in.ExcludedUserIDs,
		ViewerID:       viewer.ID,
		IsModerator:    viewer.IsModerator,
		PostID:         in.PostID,
		PostIDs:        in.PostIDs,
		TargetUserID:   userID,
		TagIDs:         tags,
		IndexOrder:     in.PostID != 0 && in.ModelID == 0,
		Pending:        in.Pending,
		Techniques:     in.Techniques,
		Tools:          in.Tools,
		BaseModels:     in.BaseModels,
		CollectionID:   in.CollectionID,
		// The tag filter only beside a collection (ParseInfinite refuses it alone).
		CollectionTagID:   in.CollectionTagID,
		IDs:               in.IDs,
		NewCreators:       in.NewCreators,
		NewCreatorUserIDs: board,
		// getAllImages reads both from the input the handler spreads (`domain:
		// getRequestBoardDomainColor(ctx.req)`). On the feed path the mapper refuses `requiringMeta`
		// before any hydrate, so only the Postgres page reads them.
		RequiringMeta: in.RequiringMeta,
		Domain:        req.BoardColor,
		// getAllImagesUncaptured's publish clause (`notPublished`, `scheduled`, which reads
		// `publishedOnly` too), its `imageId` and its `jumpTo` bound, read from the input the handler
		// spreads.
		NotPublished:  in.NotPublished,
		Scheduled:     in.Scheduled,
		PublishedOnly: in.PublishedOnly,
		ImageID:       in.ImageID,
		JumpTo:        in.JumpTo,
		OwnTab:        ownTab,
	}
	if user.ID != 0 {
		// `userId && reactions?.length`: signed out, the input still routes to Postgres but adds no
		// clause.
		q.Reactions = in.Reactions
	}
	if req.KeyUser != nil {
		// getAllImages' `userId` (`user?.id`), where it differs from the owner view (ViewerID: none for
		// a key user): the reactions, the personalized page, the hidden and collection reads, the feed's
		// viewerId and the hydrate's reactions and votes (ImagesQuery.sessionUser).
		q.SessionUserID = user.ID
	}
	if in.prioritized() {
		q.PrioritizedUserIDs = in.PrioritizedUserIDs
	}
	// An empty follow list adds no clause (`prefetchedUserFollows?.length`): the Postgres path then
	// answers the unfiltered page, while the feed path answers it with an empty page.
	if len(follows) > 0 {
		q.FollowedUserIDs = follows
	}
	if useIndex {
		return infiniteFromFeed(ctx, d, in, q, viewer, now, followedOn, follows, board, hub, hubLevel)
	}
	return infiniteFromDB(ctx, d, in, q, viewer, now)
}

// infiniteFromFeed is getAllImagesIndex with the feed service available: the feed picks and orders
// the page, Postgres supplies the rows (feedHydrateQuery), and the answer is
// `{ items, nextCursor, source: 'feed' }`. followedOn is `followed` with a signed-in viewer, follows
// their follow list, board the new-creators board (with `newCreators`), hub the resolved hub (with
// `hubId`; nil there is `hubSources: null`) and hubLevel the level the feed is asked at.
func infiniteFromFeed(ctx context.Context, d *InfiniteDeps, in *InfiniteInput, q ImagesQuery, viewer Viewer, now time.Time,
	followedOn bool, follows []int, board []int, hub *feedsvc.Hub, hubLevel int) (*InfiniteAnswer, error) {
	follows = feedFollowList(follows, now)
	fq := feedsvc.Query{
		BrowsingLevel:   hubLevel,
		ExcludedTagIDs:  q.ExcludedTagIDs,
		ExcludedUserIDs: in.ExcludedUserIDs,
		ModelID:         in.ModelID,
		ModelVersionID:  in.ModelVersionID,
		Model3DID:       in.Model3DID,
		Types:           in.Types,
		WithMeta:        in.WithMetaFlag,
		FromPlatform:    in.FromPlatform,
		DisableMinor:    q.DisableMinor,
		DisablePoi:      q.DisablePoi,
		// `currentUserId` (`user?.id`): a key user's too.
		ViewerID:              q.sessionUser(),
		UserID:                q.TargetUserID,
		Tags:                  q.TagIDs,
		Sort:                  in.Sort,
		Period:                in.Period,
		Limit:                 in.Limit,
		HasGeneration:         len(in.Generation) > 0,
		HasRemixOfID:          in.HasRemixOfID,
		RequiringMeta:         in.RequiringMeta,
		HasPrioritizedUserIDs: in.prioritized(),
		Pending:               in.Pending,
		PublishedOnly:         in.PublishedOnly,
		Techniques:            in.Techniques,
		Tools:                 in.Tools,
		BaseModels:            in.BaseModels,
		Followed:              followedOn,
		FollowedUserIDs:       follows,
		FollowedSent:          in.Followed,
		NewCreators:           in.NewCreators,
		NewCreatorUserIDs:     board,
		Hub:                   hub,
		NotPublished:          in.NotPublished,
		Scheduled:             in.Scheduled,
		JumpTo:                in.JumpTo,
	}
	if in.CursorText != "" {
		fq.CursorText = in.CursorText
	} else {
		fq.CursorNum = in.Cursor
	}
	page := func(items []any, next string, trivial bool) *InfiniteAnswer {
		var cursor any = superjson.Undefined{}
		if next != "" {
			cursor = next
		}
		return &InfiniteAnswer{Value: superjson.Object{
			{Key: "items", Val: items}, {Key: "nextCursor", Val: cursor}, {Key: "source", Val: "feed"},
		}, Trivial: trivial}
	}
	if (followedOn && len(follows) == 0) || (in.NewCreators && len(board) == 0) || (in.HubID != 0 && hub == nil) {
		// serveFromFeed, before it maps the input: a follow list with no creators, an unpopulated
		// new-creators board, or a hub that resolved to nothing for this viewer, is an empty feed,
		// whatever else the request says (its cursor included).
		return page([]any{}, "", true), nil
	}
	// topUpFeedPage: the hydrate drops shipped trees from a CivitaiOfficial follower's Followed page,
	// which the feed picked with them in it, so the page is made up from the feed's next pages.
	topUp := followedOn && slices.Contains(follows, officialUserID)
	limit := in.Limit
	if limit <= 0 {
		limit = 100
	}
	limit = min(limit, feedsvc.MaxLimit)
	items := []any{}
	at := ""
	// hydrateEmpty is Node's hydrate:empty answer: the empty page that keeps the feed's cursor.
	hydrateEmpty := func(emptiedIDs int, cursor string) (*InfiniteAnswer, error) {
		NoteEmptyHydrate(ctx, emptiedIDs)
		// hydrateWithReadRescue retries an empty hydrate on a replica this service does not reach,
		// which has rescued none in production.
		if d.ServeFeedHydrateEmpty {
			return page([]any{}, cursor, true), nil
		}
		return nil, fallback.New("feed-hydrate-empty")
	}
	lastEmptied := 0
	for calls := 1; ; calls++ {
		got, next, emptiedIDs, err := feedPageItems(ctx, d, fq, q, viewer, now, in, hub)
		if err != nil || got == nil {
			// A failed top-up answers what the calls before it gave, on its own cursor; calls that only
			// emptied pages stay the hydrate:empty they were.
			if calls > 1 && len(items) > 0 {
				return page(items, at, false), nil
			}
			if calls > 1 && lastEmptied > 0 {
				return hydrateEmpty(lastEmptied, at)
			}
			if err != nil {
				return nil, err
			}
			return page([]any{}, "", true), nil
		}
		items = append(items, got...)
		if emptiedIDs > 0 {
			lastEmptied = emptiedIDs
		}
		if !topUp || len(items) >= limit || next == "" || calls >= followedTreeTopUpCalls {
			if len(items) > 0 {
				return page(items, next, false), nil
			}
			if emptiedIDs == 0 {
				return page([]any{}, next, true), nil
			}
			return hydrateEmpty(emptiedIDs, next)
		}
		at = next
		fq.CursorText, fq.CursorNum = next, 0
	}
}

// followedTreeTopUpCalls is FOLLOWED_TREE_TOP_UP_CALLS (src/server/events/tree-farm/followed-feed.ts).
const followedTreeTopUpCalls = 3

// feedPageItems is one feed call and its hydrate: the page's items in the feed's order, the encoded
// next cursor, and how many ids the feed gave when the hydrate emptied the page. Nil items with no error
// is a request Node answers as an empty page with no cursor.
func feedPageItems(ctx context.Context, d *InfiniteDeps, fq feedsvc.Query, q ImagesQuery, viewer Viewer, now time.Time,
	in *InfiniteInput, hub *feedsvc.Hub) (items []any, next string, emptiedIDs int, err error) {
	query, refusal := feedsvc.Map(fq)
	if refusal != nil {
		if refusal.Rejected {
			// answerWithoutFeed: a BAD_REQUEST (written with FEED_GO_INFINITE_ANSWER_FEED_REFUSED).
			return nil, "", 0, feedRefused(refusal.Reason)
		}
		return nil, "", 0, nil // a shape the feed cannot express: an empty page
	}
	// Node's `timeout` / `error` / `status:5xx`: its 503, or a last-good page (UnavailableError); any
	// other status is Node's empty page. Retried once when the route answers that 503 here
	// (WithFeedRetry).
	// lastGoodKey reads `currentUserId`: a key user's page is never a last-good copy either.
	ans, err := fetchInfiniteFeed(ctx, d.Feed, query, Viewer{ID: q.sessionUser()})
	if err != nil {
		return nil, "", 0, err
	}
	if hub != nil && !feedsvc.HubRoutes[ans.Route] {
		// serveFromFeed's `hub:route`: a feed build without the any-of sources answered the open feed.
		// answerWithoutFeed serves it as an empty page.
		return nil, "", 0, nil
	}
	if ans.NextCursor != "" {
		next = feedsvc.EncodeCursor(ans.NextCursor)
	}
	if len(ans.IDs) == 0 {
		return []any{}, next, 0, nil
	}
	// feedHydrateQuery: the request's filters (baseModels, notPublished and scheduled included) without
	// its paging, period, jump or model scope.
	hq := q
	hq.IDs, hq.Limit = ans.IDs, len(ans.IDs)
	hq.Cursor, hq.ModelID, hq.ModelVersionID, hq.Period, hq.JumpTo = 0, 0, 0, "AllTime", ""
	hq.ThrowOnStatementTimeout = true
	images, _, err := fetchInfiniteRows(ctx, d, hq, viewer, now, in.hydration())
	if err != nil {
		if fallback.Reason(err) != "" {
			return nil, "", 0, err
		}
		if ctx.Err() != nil {
			return nil, "", 0, ctx.Err()
		}
		return nil, "", 0, fallback.Wrap("feed-hydrate-error", err) // Node: hydrate:error, a 503
	}
	if len(images) == 0 {
		return []any{}, next, len(ans.IDs), nil
	}
	byID := make(map[int]superjson.Object, len(images))
	for _, img := range images {
		byID[img.ID] = img.Wire
	}
	items = make([]any, 0, len(ans.IDs))
	for _, id := range ans.IDs {
		if w, ok := byID[id]; ok {
			items = append(items, w)
		}
	}
	return items, next, 0, nil
}

// infiniteFromDB is getAllImages for one page (no overscan, no grouping), stamped
// `{ nextCursor, items, source: 'db' }` by the handler.
func infiniteFromDB(ctx context.Context, d *InfiniteDeps, in *InfiniteInput, q ImagesQuery, viewer Viewer, now time.Time) (*InfiniteAnswer, error) {
	var random *RandomCursor
	switch {
	case q.OwnTab:
		// getRowCursor over (sortAt, id): a cursor this route issued, or the fallback.
		c, ok := parseOwnTabCursor(&in.Input)
		if !ok {
			return nil, fallback.Safef(ReasonOwnMediaTab, "cursor")
		}
		q.Cursor, q.OwnTabCursor = 0, c
	case in.Sort == SortRandom:
		// getAllImages' Random branch reads its own `seed:sortKey:id` cursor and never calls getCursor.
		var err error
		if random, err = parseRandomCursor(&in.Input); err != nil {
			return nil, err
		}
	case !in.NumericCursor():
		// getCursor reads a single-field sort's cursor as one integer; anything else is a 400.
		return nil, fallback.Newf("input-cursor", "%q", in.CursorText)
	}
	if in.prioritized() {
		// getAllImages' prioritizeUser branches, for the sub-cases not computed here (Node answers):
		if d.Config.PrioritizedVersionCache {
			// `use-model-version-cache-for-images` on: the ids come from imagesForModelVersionsCache
			// and the page is re-sorted into that cache's order. Not ported (off in production).
			return nil, fallback.New("prioritized-version-cache")
		}
		if in.Cursor != 0 || in.CursorText != "" {
			// A truthy cursor is Node's BAD_REQUEST 'Cannot use cursor with prioritizedUserIds'.
			return nil, fallback.New("prioritized-cursor")
		}
		if in.prioritizedSystemUser() && in.ModelVersionID == 0 {
			// The system user alone on a model without a version: Node reads no system post and orders
			// every visible image on the site by an IIF, with no model or creator clause at all. That
			// unbounded sort is left to Node rather than run here.
			return nil, fallback.New("prioritized-system-user-no-version")
		}
		if in.ModelVersionID != 0 {
			// getAllImages reads the version's curated showcase (getCarouselShowcaseIds) for every
			// prioritizedUserIds request with a modelVersionId; curated, the carousel is that list in
			// its order. Not ported, so anything but an uncurated version falls back: a fresh
			// uncurated entry or, with no usable entry and the miss computation on, no row on the
			// replica (a failed query, cache GET or lag-flag read is prioritized-showcase-miss-failed).
			// With Ports.ShowcaseMiss the misses Node's fetch looks up are decided as it decides them
			// (getCarouselShowcaseIds reads getVersionShowcaseCache().fetch, the same fetch the v1 model
			// routes read): a bust's debounce marker looked up, a lag-flagged version on the primary.
			// Read regardless of Node's
			// `model-version-showcase-serve` flag: off, Node serves the live list and a fallback here
			// is only a lost answer (DESIGN.md §16.9).
			state := d.Sources.VersionShowcase
			if d.Ports.ShowcaseMiss {
				state = d.Sources.VersionShowcaseReadThrough
			}
			st, err := state(ctx, []int{in.ModelVersionID})
			if err != nil {
				return nil, fallback.Wrap("prioritized-showcase-miss-failed", err)
			}
			switch st {
			case hydrate.ShowcaseCurated:
				return nil, fallback.New("prioritized-curated-showcase")
			case hydrate.ShowcaseUnknown:
				return nil, fallback.New("prioritized-showcase-miss")
			case hydrate.ShowcaseStale:
				return nil, fallback.New("prioritized-showcase-stale")
			}
		}
	}
	if in.Hidden {
		// getAllImagesUncaptured's `hidden`, ahead of its collection, prioritized and cursor branches:
		// signed out it throws (a 401 left to Node); signed in, the viewer's Hide engagements, none being
		// its own `{ items: [], nextCursor: undefined }` (stamped by the handler).
		ids, err := hiddenImageIDs(ctx, d.Sources, q.sessionUser())
		if err != nil {
			return nil, err
		}
		if len(ids) == 0 {
			return &InfiniteAnswer{Value: superjson.Object{
				{Key: "items", Val: []any{}}, {Key: "nextCursor", Val: superjson.Undefined{}}, {Key: "source", Val: "db"},
			}, Trivial: true}, nil
		}
		q.HiddenImageIDs = ids
	}
	if in.CollectionID != 0 {
		// `if (!prefetchedCollectionPermissions?.read)`: getAllImagesUncaptured's own empty page,
		// stamped by the handler. Read after this service's own fallbacks above, so a request it
		// hands back never reads the collection.
		// getUserCollectionPermissionsById({ userId, isModerator }): the user (a key user's too), with
		// feedViewer's moderator flag.
		perm, err := d.Sources.CollectionPermission(ctx, in.CollectionID, q.sessionUser())
		if err != nil {
			return nil, err
		}
		readable, err := collectionReadable(perm, Viewer{ID: q.sessionUser(), IsModerator: viewer.IsModerator}, d.Ports.CollectionContributor)
		if err != nil {
			return nil, err
		}
		if !readable {
			return &InfiniteAnswer{Value: superjson.Object{
				{Key: "nextCursor", Val: superjson.Undefined{}}, {Key: "items", Val: []any{}}, {Key: "source", Val: "db"},
			}, Trivial: true}, nil
		}
		q.CollectionAddersVisible = collectionAddersVisible(perm, Viewer{ID: q.sessionUser(), IsModerator: viewer.IsModerator})
	}
	if in.Sort == SortRandom {
		// The cursor's seed when it is truthy, else the stored one (getCollectionRandomSeed), read
		// only once the collection is readable: an unreadable one is the empty page above, which Node
		// answers whatever the seed.
		q.Cursor = 0
		if random != nil {
			q.RandomSeed = random.Seed
			q.RandomCursor = random
		}
		if q.RandomSeed == 0 {
			seed, err := d.RandomSeed.Seed(ctx)
			if err != nil {
				return nil, err
			}
			q.RandomSeed = seed
		}
	}
	if in.prioritizedSystemUser() {
		// getAllImages' hasSystemPosts: with its own post on the version the system user's images are
		// answered like any prioritized creator's; without one, every creator's images on the version,
		// the system user's first (an IIF over the index).
		has, err := d.Gallery.SystemUserPostOnVersion(ctx, in.ModelVersionID)
		if err != nil {
			return nil, err
		}
		q.PrioritizedSystemOrder = !has
	}
	images, next, err := fetchInfiniteRows(ctx, d, q, viewer, now, in.hydration())
	if err != nil {
		return nil, err
	}
	if len(in.IDs) > 0 || in.ImageID != 0 {
		// Images picked by id (`ids`, or `imageId`) name no model, so each is held by its own post's model.
		if images, err = withoutHeldFromViewer(ctx, d, images, viewer); err != nil {
			return nil, err
		}
	}
	if images, err = withoutGalleryHidden(ctx, d, in, images); err != nil {
		return nil, err
	}
	items := make([]any, len(images))
	for i, img := range images {
		items[i] = img.Wire
	}
	return &InfiniteAnswer{Value: superjson.Object{
		{Key: "nextCursor", Val: next}, {Key: "items", Val: items}, {Key: "source", Val: "db"},
	}, Trivial: len(images) == 0}, nil
}

// withoutGalleryHidden is getInfiniteImagesHandler's galleryHiddenImageIds: a model gallery's fetch
// of the rest of one of its posts (postId beside the model and version, the viewer's own Hide list not
// asked) leaves out the images the gallery hides on the version, as posts.go Serve does for the gallery.
func withoutGalleryHidden(ctx context.Context, d *InfiniteDeps, in *InfiniteInput, images []Image) ([]Image, error) {
	if in.PostID == 0 || in.ModelID == 0 || in.ModelVersionID == 0 || in.Hidden {
		return images, nil
	}
	settings, err := d.gallerySettings(ctx, in.ModelID)
	var ids []int
	switch {
	case fallback.Reason(err) == "gallery-settings-miss":
		// Node's rebuild reads the hidden images off the model row; so does this, rather than falling
		// back (the owner's hide save busts the key, so misses are routine here).
		if ids, err = d.Gallery.HiddenImagesFromRow(ctx, in.ModelID, in.ModelVersionID); err != nil {
			return nil, err
		}
	case err != nil:
		return nil, err
	default:
		ids = settings.HiddenFor(in.ModelVersionID)
	}
	hidden := intSet(ids)
	if len(hidden) == 0 {
		return images, nil
	}
	return slices.DeleteFunc(images, func(img Image) bool { return hidden[img.ID] }), nil
}

// HiddenImagesSource reads a viewer's Hide engagements (implemented by *hydrate.Sources).
type HiddenImagesSource interface {
	HiddenImageIDs(ctx context.Context, userID int) ([]int, error)
}

// maxHiddenBinds bounds the hidden list the page binds (`i."id" IN (…)`, one Prisma parameter per id
// in Node, against Postgres' 65535 per statement): a longer list falls back (`hidden-many`), whatever
// Node then does with it.
const maxHiddenBinds = 30_000

// hiddenImageIDs is the `hidden` prefetch for viewerID (0: signed out, `throwAuthorizationError()`
// in Node, left to it as `hidden-signed-out`).
func hiddenImageIDs(ctx context.Context, sources InfiniteSources, viewerID int) ([]int, error) {
	if viewerID == 0 {
		return nil, fallback.New("hidden-signed-out")
	}
	hs, ok := sources.(HiddenImagesSource)
	if !ok {
		return nil, fallback.New("hidden-unconfigured")
	}
	ids, err := hs.HiddenImageIDs(ctx, viewerID)
	if err != nil {
		return nil, err
	}
	if len(ids) > maxHiddenBinds {
		return nil, fallback.Safef("hidden-many", "%d", len(ids))
	}
	return ids, nil
}

// withoutHeldFromViewer is the handler's withoutHeldFromViewer for a page picked by id: an image on a
// post whose model is held (minor or SFW-only) is kept only at a level that intersects the hold, or
// for the model's owner; a moderator sees every image. Order is kept. A held model whose settings
// carry no level falls back (`held-level-unset`), as the gallery gate does.
func withoutHeldFromViewer(ctx context.Context, d *InfiniteDeps, images []Image, viewer Viewer) ([]Image, error) {
	if len(images) == 0 || viewer.IsModerator {
		return images, nil
	}
	// `images.map((image) => image.postId).filter(isDefined)`: an image with no post is never held,
	// and no lookup is made for it.
	postIDs := make([]int, 0, len(images))
	for _, img := range images {
		if img.PostID != 0 {
			postIDs = append(postIDs, img.PostID)
		}
	}
	if len(postIDs) == 0 {
		return images, nil
	}
	holds, err := heldByPost(ctx, d.Sources, d.holdGallery(), postIDs, "held-level-unset")
	if err != nil || len(holds) == 0 {
		return images, err
	}
	modelIDs := make([]int, 0, len(holds))
	for _, h := range holds {
		modelIDs = append(modelIDs, h.modelID)
	}
	slices.Sort(modelIDs)
	owners, err := d.Gallery.ModelOwners(ctx, hydrate.Unique(modelIDs))
	if err != nil {
		return nil, err
	}
	out := images[:0:0]
	for _, img := range images {
		h, held := holds[img.PostID]
		owner, known := owners[h.modelID]
		isOwner := viewer.ID != 0 && known && owner == viewer.ID
		if held && !isOwner && h.level&img.NsfwLevel == 0 {
			continue
		}
		out = append(out, img)
	}
	return out, nil
}

// fetchInfiniteRows is one getAllImages call: the query (through the page cache), the hydration
// and the per-image transform with image.getInfinite's wire trim. next is the response's
// `nextCursor`: the look-ahead row's cursor column (the image id, or a post's nullable index), or
// undefined at the end. inc is what the include list hydrates (includes).
func fetchInfiniteRows(ctx context.Context, d *InfiniteDeps, q ImagesQuery, viewer Viewer, now time.Time, inc includes) ([]Image, any, error) {
	rows, err := FetchRows(ctx, d.DB, d.Cache, q.Build())
	if err != nil {
		return nil, nil, err
	}
	var next any = superjson.Undefined{}
	if len(rows) > q.Limit {
		look := rows[len(rows)-1]
		rows = rows[:len(rows)-1]
		switch {
		case q.Sort == SortRandom && q.CollectionID != 0:
			// The Random page's `concat(seed::text, ':', ct."sortKey"::text, ':', i."id"::text)`: the
			// query selects the sort key, and the string is built from the seed it bound.
			next = strconv.FormatInt(q.RandomSeed, 10) + ":" + strconv.Itoa(look.CursorID) + ":" + strconv.Itoa(look.ID)
		case q.OwnTab:
			// getRowCursor's prop, `CONCAT(i."sortAt", '|', i."id")`, as the query returned it.
			next = look.CursorText
		case look.CursorNull:
			next = nil
		default:
			next = int64(look.CursorID)
		}
	}
	for _, r := range rows {
		if r.Collection == nil {
			continue
		}
		// parseJudgeScore of the item's note: rebuilt with the JudgeScore port on (a score it does not
		// model still falls back), else any score but null falls back.
		if score, ok := judgeScore(r.Collection.Note); !ok || (score != nil && !d.Ports.JudgeScore) {
			return nil, nil, fallback.New("collection-judge-score")
		}
	}
	gateCollectionAdders(rows, q.CollectionAddersVisible, q.sessionUser())
	hy, err := hydrateRows(ctx, d.Hydrator, rows, viewer, q.sessionUser(), d.Config.VisibleDecorationEvents, inc)
	if err != nil {
		return nil, nil, err
	}
	_, phase := tracing.StartPhase(ctx, tracing.PhaseBuild)
	phase.SetInt(tracing.AttrItems, len(rows))
	images := BuildInfiniteImages(rows, hy, viewer, now)
	phase.End()
	return images, next, nil
}

// BuildInfiniteImages is getAllImagesUncaptured's per-image transform under stripImageForInfiniteWire
// only (image.getInfinite does not apply the gallery's stripImageForAsPostsWire): the gallery wire
// plus `availability`, `meta` (the imageMetaCache value with 'metaSelect', else null), `baseModel`
// (undefined without `includeBaseModel`; with it, its resources' and `modelVersionIds` /
// `modelVersionIdsManual` too) and `judgeScore` (null outside a collection; in one,
// parseJudgeScore(note), whose unmodelled scores fetchInfiniteRows has already handed back). A
// collection page's row also carries `collectionItemStatus` and `collectionItemAddedById` (the
// SELECT's columns, after `restricted`). The publish filter is BuildImages'.
func BuildInfiniteImages(rows []RawImage, hy *Hydrated, viewer Viewer, now time.Time) []Image {
	images := BuildImages(rows, hy, viewer, now)
	byID := make(map[int]*RawImage, len(rows))
	for i := range rows {
		byID[rows[i].ID] = &rows[i]
	}
	for i := range images {
		img := &images[i]
		availability := ""
		var item *CollectionItem
		if r := byID[img.ID]; r != nil {
			availability, item = r.Availability, r.Collection
		}
		// `includeBaseModel`: getBaseModelFromResources (as image.service.ts imports it, from
		// src/server/redis/caches.ts: the first Checkpoint's raw baseModel, else null; an image with no
		// entry null too). Without it, undefined. buildImage has set the resources' version ids.
		var baseModel any = superjson.Undefined{}
		if hy != nil && hy.Resources != nil {
			baseModel = nil
			checkpoint := false
			for _, res := range hy.Resources[img.ID] {
				if !checkpoint && res.ModelType == "Checkpoint" {
					// `resources.find(Checkpoint)?.baseModel ?? null`: the first one only.
					checkpoint, baseModel = true, res.BaseModel
				}
			}
		}
		// In the Node object's key order: `availability` is the SELECT's column before `minor`, `meta`
		// follows `restricted` (and a collection row's two columns) and precedes `thumbnailUrl` (the
		// key feedThumbnailFields adds after it), `baseModel` is set after `modelVersionIdsManual`, and
		// `judgeScore` is last.
		wire := make(superjson.Object, 0, len(img.Wire)+6)
		for _, f := range img.Wire {
			switch f.Key {
			case "minor":
				wire = append(wire, superjson.Field{Key: "availability", Val: availability})
			case "thumbnailUrl":
				// `imageMeta?.[i.id] ?? null`: the fetched value with 'metaSelect' (Hydrated.Meta), else null.
				var meta any
				if hy != nil && hy.Meta != nil {
					meta = hy.Meta[img.ID]
				}
				wire = append(wire, superjson.Field{Key: "meta", Val: meta})
			case "user":
				wire = append(wire, superjson.Field{Key: "baseModel", Val: baseModel})
			}
			wire = append(wire, f)
			if item != nil && f.Key == "restricted" {
				wire = append(wire,
					superjson.Field{Key: "collectionItemStatus", Val: item.Status},
					superjson.Field{Key: "collectionItemAddedById", Val: intOrNil(item.AddedByID)},
				)
			}
		}
		var score any
		if item != nil {
			score, _ = judgeScore(item.Note)
		}
		wire = append(wire, superjson.Field{Key: "judgeScore", Val: score})
		img.Wire = wire
	}
	return images
}

// IsASCII reports whether s is all ASCII: the text on which Go's case mapping (strings.ToLower,
// case-insensitive matching) is exactly JS's. The one ASCII predicate the ports share.
func IsASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// Node's messages for the feed queries the mapper rejects (answerWithoutFeed, image.service.ts):
// DEEP_OFFSET and CURSOR_UNPARSED.
const (
	feedDeepOffsetMessage = "This feed cannot be paged this far; narrow the filters"
	feedCursorMessage     = "Malformed cursor; pass the nextCursor from the previous page"
)

// feedRefused is a rejected feed query's `feed-<reason>` fallback, marked with answerWithoutFeed's
// BAD_REQUEST (throwBadRequestError, rethrown by getInfiniteImagesHandler as the TRPCError it is) when
// the reason is one Node names; any other is the plain fallback. The server writes the answer only
// with FEED_GO_INFINITE_ANSWER_FEED_REFUSED (nodeanswer.InfiniteFeedRefused); off, it is handed back.
func feedRefused(reason string) error {
	fb := fallback.New("feed-" + reason)
	// (`sort:` is not reached on this route: the parse admits only the sorts the mapper knows, and
	// Random / Recently Added only beside a collection, on the Postgres path.)
	msg := ""
	switch {
	case reason == fmt.Sprintf("offset>%d", feedsvc.MaxOffset):
		msg = feedDeepOffsetMessage
	case reason == "cursor:unparsed":
		msg = feedCursorMessage
	default:
		return fb
	}
	return nodeanswer.Wrap(fb, nodeanswer.Answer{Kind: nodeanswer.InfiniteFeedRefused, Status: http.StatusBadRequest,
		TRPCCode: "BAD_REQUEST", TRPCMessage: msg})
}

// userNotFound is getAllImagesIndex's 404 to a `username` neither database has a user for
// (throwNotFoundError('User not found')), on the `username-miss` fallback.
func userNotFound() error {
	return nodeanswer.Wrap(fallback.New("username-miss"), nodeanswer.Answer{Kind: nodeanswer.InfiniteUserNotFound,
		Status: http.StatusNotFound, TRPCCode: "NOT_FOUND", TRPCMessage: "User not found"})
}
