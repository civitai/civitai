// Package feed is the port of `image.getImagesAsPostsInfinite` (handler getImagesAsPostsInfiniteHandler
// in src/server/controllers/image.controller.ts, read path getAllImages in
// src/server/services/image.service.ts) for the request shapes it supports. Every other shape is a
// fallback (see package fallback): the supported set is defined in Parse and grows as parity is proven.
package feed

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
)

// Sort values (ImageSort in src/server/common/enums.ts).
const (
	SortMostReactions = "Most Reactions"
	SortMostComments  = "Most Comments"
	SortMostCollected = "Most Collected"
	SortMostPlayed    = "Most Played"
	SortNewest        = "Newest"
	SortOldest        = "Oldest"
)

// SortHot is ImageSort.Hot. This service does not serve the Hot order: it is in imageSortValues and
// v1IssueTexts.imageSorts only, so both image routes hand it to Node. The one exception is
// `/api/v1/images` with V1Ports.HotAsReactions, which reads it as Most Reactions, as the app's handler
// searches it while `imageHotSort` is off (withHotSortGate); its caller confirms the flag first.
const SortHot = "Hot"

// Input is the parsed getInfiniteImagesSchema for the supported subset.
type Input struct {
	// SortByRegion is set by the server when the sort served (browsing.ResolveFeedSort) depends on the
	// viewer's region, which the edge cache does not key on: such an answer is never edge-cached.
	SortByRegion bool
	Limit        int
	// Cursor is the cursor's numeric value: a number, or a string of digits (0 = none or not numeric).
	Cursor int
	// CursorText is the cursor as sent when it was a non-empty string: the feed service's
	// `feed:<a>:<b>`, the search index's `offset|entry`, or a numeric string. The page source decides
	// what it means (see Serve); "" when the cursor was a number or absent.
	CursorText          string
	Sort                string
	Period              string // AllTime, Day, Week, Month, Year
	PeriodMode          string // published, stats
	BrowsingLevel       *int   // raw, before the domain cap; nil = absent
	PreCapBrowsingLevel *int
	ModelID             int
	ModelVersionID      int
	Model3DID           int
	Types               []string
	Generation          []string
	// WithMeta is `include` holding 'meta' (the schema adds it for `withMeta`): what the SQL reads.
	WithMeta bool
	// WithMetaFlag is the input's own `withMeta`: what the feed-service query reads.
	WithMetaFlag    bool
	RequiringMeta   bool
	HasRemixOfID    bool
	FromPlatform    bool
	DisablePoi      bool
	DisableMinor    bool
	HideChallenges  bool
	ExcludedTagIDs  []int
	ExcludedUserIDs []int
	// Tools is `tools` as sent (order, duplicates, zero and negative ids kept): getAllImages keeps the
	// images whose tool ids contain every one of them; the feed-service query sends the positive ones.
	Tools []int
	// Tags is `tags` (z.array(z.number())) as sent: the tag inclusion filter. enforceBlockedBrowsingTags
	// strips the blocked ids first (only blocked ones: an empty page); getAllImages then keeps the
	// images carrying any of the rest, and the feed-service query sends the positive ones.
	Tags []int
	// Techniques is `techniques` (z.number().array()) as sent: getAllImages keeps the images with an
	// ImageTechnique row for any of them; the feed-service query sends the positive ones.
	Techniques []int
	// IncludeProfilePictures is `include` holding 'profilePictures'. The gallery handler adds it
	// anyway; image.getInfinite hydrates profile pictures only when the client asked.
	IncludeProfilePictures bool
	// IncludeCosmetics is `include` holding 'cosmetics' (its default, ['cosmetics'], does). Without it
	// getAllImagesUncaptured reads no user cosmetics and no image frames: every creator's `cosmetics`
	// is [] and every image's `cosmetic` null. The gallery refuses it (Parse); image.getInfinite
	// serves it (the model page's showcase carousel sends `include: []`).
	IncludeCosmetics bool
	// IncludeTags is `include` holding 'tags': getAllImagesUncaptured attaches each image's votable
	// tags (imageTagsCache, with the viewer's own votes). Only image.getInfinite reads it (ParseInfinite);
	// the gallery still falls back on it (Parse: input-include).
	IncludeTags bool
	// Scheduled is `scheduled` (z.coerce.boolean) as the gallery reads it with GalleryPorts.Scheduled
	// (otherwise a truthy one falls back): every getAllImages call the handler makes keeps the owner's
	// own posts scheduled for later (ImagesQuery.Scheduled), and the feed-service page refuses it
	// without a creator scope (feedsvc.Query.Scheduled: an empty page). Never set by image.getInfinite.
	Scheduled bool
	// PostID is `postId` as the gallery reads it with GalleryPorts.PostID (0 = none, as Node's truthiness
	// reads it): every getAllImages call keeps that post's images only (ImagesQuery.PostID), ordered by
	// `i."index"` where it has no model scope (the pinned and sponsored posts always: the handler clears
	// `modelId` there), and the feed-service page refuses it (`input:postId`, an empty page: the site's
	// caller does not take a post in the requested sort). Never set by image.getInfinite (InfiniteInput's).
	PostID int
	// Hidden is `hidden: true` as the gallery reads it with GalleryPorts.Hidden. Beside a `modelId` it is
	// the owner's view: only a moderator or the model's owner gets anything (anyone else an empty
	// gallery), and the page lists the version's hidden images (GallerySettings.HiddenFor, `ids` on the
	// page and its completions; an empty list is no filter, as in Node). Without one it changes nothing
	// but the cache policy (ViewerScopedGallery). The handler destructures it, so no getAllImages call
	// reads it.
	Hidden bool
	// UserID and Username are the creator scope (`userId`, `username`), read with GalleryPorts.Creator:
	// a `username` is resolved to an id when UserID is 0 (prepareImageFeedRequest; the replica read, a
	// miss falls back as Node reads the primary next). Every getAllImages call keeps that creator's
	// images (ImagesQuery.TargetUserID) and the feed query is sent their `userIds`.
	UserID   int
	Username string
	// UnmappedSort is `sort: 'Random'` / `'Recently Added'` as the gallery reads it with
	// GalleryPorts.UnmappedSorts ("" = none): the feed query carries it, and the mapper's rejection is
	// the app's 400 (GallerySort); every other query runs the default sort (none runs: on a version's
	// first page the pinned and sponsored getAllImages calls refuse it first, unmappedSortFirstPage).
	UnmappedSort string
	// Filters are the gallery filter store's keys (GalleryPorts.FilterKeys).
	Filters GalleryFilters
}

// imagesSchema is getInfiniteImagesSchema's allow-list and defaults (why: the inputschema package doc).
var imagesSchema = inputschema.Get(inputschema.InfiniteImages)

// imagesDefaults are the schema defaults parseInput and ParseV1 start from, decoded once at package
// init (a schemas.json without one panics at startup, not on a request).
var imagesDefaults = struct {
	limit                    int
	sort, period, periodMode string
}{
	limit: imagesSchema.DefaultInt("limit"), sort: imagesSchema.DefaultString("sort"),
	period: imagesSchema.DefaultString("period"), periodMode: imagesSchema.DefaultString("periodMode"),
}

// trpcTransportKeys are keys the site's tRPC client adds to every input and zod strips: `authed`
// (authedCacheBypassLink, signed in) and `direction` (an infinite query's paging direction).
var trpcTransportKeys = map[string]bool{"authed": true, "direction": true}

// parsedKeys are the schema keys parseInput reads; ignoredKeys the ones neither page source reads
// (hat*, includePG13, remixesOnly, nonRemixesOnly, hideAutoResources, hideManualResources — the
// feed-service path drops the last four in withoutUnservedFilters). With unsupportedKeys they are
// every key of the schema (TestInputKeyLedger), so a key added to it must be classified.
var (
	parsedKeys = []string{
		"limit", "cursor", "sort", "period", "periodMode", "browsingLevel", "preCapBrowsingLevel",
		"modelId", "modelVersionId", "model3dId", "types", "generation", "withMeta", "requiringMeta",
		"remixOfId", "fromPlatform", "disablePoi", "disableMinor", "hideChallenges", "excludedTagIds",
		"excludedUserIds", "include", "tools", "tags", "techniques",
	}
	ignoredKeys = []string{
		"hatSort", "hatTeams", "hatTurfMine", "hatTurfExpired", "hideTurfHats", "hideWornHats",
		"includePG13",
		"remixesOnly", "nonRemixesOnly", "hideAutoResources", "hideManualResources",
	}
)

// unsupportedKeys are input keys that change the query in ways not ported yet. Present with a
// non-empty value, they make the request fall back. `remixOfId` is read only on the feed-service
// path, where the query mapper refuses it (Input.HasRemixOfID); `requiringMeta` is refused there too,
// and is getAllImages' clause on every Postgres read (Input.RequiringMeta, ImagesQuery.RequiringMeta).
var unsupportedKeys = []string{
	"collectionId", "collectionTagId", "postId", "postIds", "userId", "username", "hubId",
	"hubExcludedSources", "imageId", "reviewId", "skip", "ids",
	"prioritizedUserIds", "reactions", "followed", "hidden", "newCreators", "includeBaseModel",
	"pending", "pendingReviewOnly", "poiOnly", "minorOnly", "withTags", "jumpTo", "baseModels",
	"notPublished", "scheduled", "publishedOnly",
}

// UnsupportedInputKeys are the keys Parse (the posts gallery) falls back on as `input-<key>` (a copy).
func UnsupportedInputKeys() []string { return append([]string(nil), unsupportedKeys...) }

var knownSorts = map[string]bool{SortMostReactions: true, SortMostComments: true, SortMostCollected: true, SortNewest: true, SortOldest: true}

// imageSortValues are ImageSort's values (src/server/common/enums.ts), the input schemas'
// `z.enum(ImageSort)`: knownSorts plus the collection-only Random and Recently Added, SortHot, which
// Node answers, and SortMostPlayed, which only image.getInfinite reads (ParseInfiniteWith).
var imageSortValues = map[string]bool{SortMostReactions: true, SortMostComments: true, SortMostCollected: true,
	SortNewest: true, SortOldest: true, SortRandom: true, SortRecentlyAdded: true, SortHot: true, SortMostPlayed: true}

// sortRefusal marks an `input-sort` fallback whose value is outside ImageSort: the input schema
// refuses it (Node's BAD_REQUEST before the handler runs). SortOutsideSchema reads it.
type sortRefusal struct{ error }

func (e sortRefusal) Unwrap() error { return e.error }

// SortOutsideSchema reports whether err is a `sort` the input schema's ImageSort enum refuses (not one
// of its values, or not a string): Node's 400 whatever else the input holds, as opposed to Random or
// Recently Added outside a collection, which the app answers later, on its own path.
func SortOutsideSchema(err error) bool {
	var r sortRefusal
	return errors.As(err, &r)
}

var knownPeriods = map[string]bool{"AllTime": true, "Day": true, "Week": true, "Month": true, "Year": true}

// GalleryPorts are the gallery's (image.getImagesAsPostsInfinite) input shapes ported behind their own
// serve switch, each off by default: off, the request falls back exactly as before the port.
type GalleryPorts struct {
	// Scheduled is FEED_GO_GALLERY_SERVE_INPUT_SCHEDULED: compute a request with `scheduled`
	// (Input.Scheduled). Off, a truthy one is the `input-scheduled` fallback.
	Scheduled bool
	// PostID is FEED_GO_GALLERY_SERVE_INPUT_POST_ID: compute a request with `postId` (Input.PostID).
	// Off, a present one is the `input-postId` fallback.
	PostID bool
	// StrippedKeys is FEED_GO_GALLERY_SERVE_STRIPPED_KEYS: read the keys outside the schema that zod
	// strips and nothing in the procedure's chain reads (galleryAbsentKeys) as absent, as
	// image.getInfinite does. Off, each is the `input-unknown-key` fallback.
	StrippedKeys bool
	// Hidden is FEED_GO_GALLERY_SERVE_INPUT_HIDDEN: compute a request with `hidden: true` (Input.Hidden,
	// the model owner's view of the images it hides). Off, it is the `input-hidden` fallback.
	Hidden bool
	// Creator is FEED_GO_GALLERY_SERVE_INPUT_USER: compute a request with `userId` or `username`, the
	// creator scope (Input.UserID, Input.Username). Off, either is its `input-<key>` fallback.
	Creator bool
	// SettingsMiss is FEED_GO_GALLERY_SERVE_GALLERY_SETTINGS_MISS: a model gallery-settings key absent
	// from the cache is rebuilt as Node rebuilds it (Deps.GalleryHolds; with `gallery-settings` written
	// back the whole entry, then read; without the write-back it still falls back). Off, it is the
	// `gallery-settings-miss` fallback.
	SettingsMiss bool
	// FilterKeys is FEED_GO_GALLERY_SERVE_FILTER_KEYS: compute a request carrying the gallery filter
	// store's `followed`, `notPublished`, `pending`, `poiOnly`, `minorOnly`, `baseModels` or
	// `newCreators` (Input.Filters). Off, each is its `input-<key>` fallback.
	FilterKeys bool
	// UnmappedSorts is FEED_GO_GALLERY_ANSWER_UNMAPPED_SORTS: read `sort: 'Random'` / `'Recently Added'`
	// (Input.UnmappedSort) and answer the app's 400 where the feed mapper or a first page's pinned or
	// sponsored getAllImages call refuses it (GallerySort). Off,
	// either is the `input-sort` fallback.
	UnmappedSorts bool
}

// unmappedSorts are the ImageSort values the feed service does not have (mapSearchInputToFeedQuery's
// SORTS lacks them): on the feed path the mapper rejects them, the app's 400.
var unmappedSorts = map[string]bool{"Random": true, "Recently Added": true}

// GalleryFilters are the gallery filter store's keys the gallery reads with GalleryPorts.FilterKeys.
type GalleryFilters struct {
	// Followed is `followed` (z.boolean()). The handler overrides it with false on every fetch, so it
	// changes only the cache policy (isViewerScopedImageFeed).
	Followed bool
	// NotPublished is `notPublished` (z.coerce.boolean()): drafts only, where getAllImages honours it
	// (a moderator, or the creator scope being the viewer's own; ImagesQuery.NotPublished); the feed
	// page refuses it without a creator scope (`flag:unpublished:no-user`, an empty page).
	NotPublished bool
	// Pending is `pending` (z.boolean()): no published clause and the pending view on every
	// getAllImages call (ImagesQuery.Pending); the feed page refuses it (`flag:pending`, an empty page).
	Pending bool
	// PoiOnly and MinorOnly are `poiOnly` / `minorOnly` (z.boolean()): a moderator's POI / minor filter
	// on every getAllImages call (the feed mapper ignores both, so its hydrate applies them).
	PoiOnly, MinorOnly bool
	// BaseModels is `baseModels` (z.string().array()), as sent (order, repeats and empty names kept):
	// on every getAllImages call only images with a resource of those base models
	// (ImagesQuery.BaseModels), and the feed query's non-empty names (`baseModels`).
	BaseModels []string
	// NewCreators is `newCreators` (z.boolean()): only the creators on the request's "new & upcoming"
	// board, on every getAllImages call and the feed query, with the addons resolved under the
	// `newCreators` scope (enforceBlockedBrowsingTags); an empty board is an empty feed page.
	NewCreators bool
}

// galleryFilterKeys are the keys GalleryPorts.FilterKeys lifts from the unsupported list.
var galleryFilterKeys = []string{"followed", "notPublished", "pending", "poiOnly", "minorOnly", "baseModels", "newCreators"}

// galleryLegacyKeys are keys outside getInfiniteImagesSchema that clients the site does not ship send
// to the gallery (the fallback log names them under `input-unknown-key`; nothing in src sends them):
// zod strips them and nothing downstream reads them. TestGalleryStrippedKeysAreStrippedByZod fails
// when the schema gains one.
var galleryLegacyKeys = []string{"includeMeta"}

// galleryAbsentKeys are the keys outside the schema ParseGallery reads as absent with
// GalleryPorts.StrippedKeys: the tRPC client's own, the images feeds' URL query keys the site merges
// into the gallery's input too (strippedURLKeys), the legacy ones image.getInfinite strips
// (strippedLegacyKeys) and the gallery's own (galleryLegacyKeys). The deploy-gap risk is
// image.getInfinite's (DESIGN.md §5.1).
var galleryAbsentKeys = func() map[string]bool {
	out := make(map[string]bool, len(trpcTransportKeys)+len(strippedURLKeys)+len(strippedLegacyKeys)+len(galleryLegacyKeys))
	for k := range trpcTransportKeys {
		out[k] = true
	}
	for _, list := range [][]string{strippedURLKeys, strippedLegacyKeys, galleryLegacyKeys} {
		for _, k := range list {
			out[k] = true
		}
	}
	return out
}()

// Parse validates the decoded input map. A shape outside the supported subset is a fallback; a value
// the schema itself rejects is also a fallback (the Node app answers it with its own BAD_REQUEST).
func Parse(m map[string]any) (*Input, error) { return ParseGallery(m, GalleryPorts{}) }

// ParseGallery is Parse with the gallery's switched ports.
func ParseGallery(m map[string]any, ports GalleryPorts) (*Input, error) {
	unsupported := unsupportedKeys
	if ports.Scheduled {
		unsupported = withoutKey(unsupported, "scheduled")
	}
	if ports.PostID {
		unsupported = withoutKey(unsupported, "postId")
	}
	if ports.Hidden {
		unsupported = withoutKey(unsupported, "hidden")
	}
	if ports.Creator {
		unsupported = withoutKey(withoutKey(unsupported, "userId"), "username")
	}
	if ports.FilterKeys {
		for _, k := range galleryFilterKeys {
			unsupported = withoutKey(unsupported, k)
		}
	}
	absent := trpcTransportKeys
	if ports.StrippedKeys {
		absent = galleryAbsentKeys
	}
	unmapped := ""
	if v, _ := m["sort"].(string); ports.UnmappedSorts && unmappedSorts[v] {
		// Parsed as the default sort; the request is refused once the mapper reaches the sort.
		unmapped = v
		m = without(m, "sort")
	}
	in, err := parseInput(m, unsupported, absent, false)
	if err != nil {
		return nil, err
	}
	if v, ok := m["postId"]; ports.PostID && ok {
		if v == nil {
			// z.number().optional(): a literal null is the schema's BAD_REQUEST.
			return nil, fallback.NewfSafe("input-invalid", "postId", "postId: null")
		}
		// As image.getInfinite reads it: a negative, a fraction or past int4 is not answered here.
		if in.PostID, err = intIn(v, 0, math.MaxInt32); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "postId", "postId: %v", err)
		}
	}
	if !in.IncludeCosmetics {
		return nil, fallback.New("input-include-no-cosmetics")
	}
	in.UnmappedSort = unmapped
	if ports.Creator {
		if err := parseCreator(m, in); err != nil {
			return nil, err
		}
	}
	if ports.FilterKeys {
		if err := parseGalleryFilters(m, &in.Filters); err != nil {
			return nil, err
		}
	}
	if v, ok := m["hidden"]; ports.Hidden && ok {
		// z.boolean().optional(): a boolean, or absent; anything else (null included) is the BAD_REQUEST.
		b, isBool := v.(bool)
		if !isBool {
			return nil, fallback.NewfSafe("input-invalid", "hidden", "hidden: %T", v)
		}
		in.Hidden = b
	}
	if ports.Scheduled {
		// z.coerce.boolean() is Boolean(v): JS truthiness, so an array or an object is true too.
		in.Scheduled = jsTruthy(m["scheduled"])
	}
	return in, nil
}

// parseGalleryFilters reads GalleryFilters as getInfiniteImagesSchema does: `notPublished` coerced
// (JS truthiness), the others z.boolean().optional() (a boolean or absent; anything else, a null
// included, the schema's BAD_REQUEST).
func parseGalleryFilters(m map[string]any, f *GalleryFilters) error {
	f.NotPublished = jsTruthy(m["notPublished"])
	if v, ok := m["baseModels"]; ok {
		// `.optional()`, not nullish: a literal null is the BAD_REQUEST (baseModelNames refuses it).
		names, err := baseModelNames(v)
		if err != nil {
			return err
		}
		f.BaseModels = names
	}
	for key, dst := range map[string]*bool{"followed": &f.Followed, "pending": &f.Pending, "poiOnly": &f.PoiOnly, "minorOnly": &f.MinorOnly, "newCreators": &f.NewCreators} {
		v, ok := m[key]
		if !ok {
			continue
		}
		b, isBool := v.(bool)
		if !isBool {
			return fallback.NewfSafe("input-invalid", key, "%s: %T", key, v)
		}
		*dst = b
	}
	return nil
}

// parseCreator reads the creator scope as image.getInfinite reads it: `userId` a positive int4 integer
// (a 0 is `gallery-user-zero`: the feed and the pinned posts' getAllImages read it differently, the
// feed as no creator, getAllImages as falsy, then looking a `username` up; anything else the schema's or
// this service's refusal), `username` a string usernameSchema's pattern accepts.
func parseCreator(m map[string]any, in *Input) error {
	if v, ok := m["userId"]; ok && v != nil {
		n, err := intIn(v, 0, math.MaxInt32)
		if err != nil {
			return fallback.NewfSafe("input-invalid", "userId", "userId: %v", err)
		}
		if n == 0 {
			return fallback.New("gallery-user-zero")
		}
		in.UserID = n
	}
	if v, ok := m["username"]; ok && v != nil {
		s, isStr := v.(string)
		if !isStr || !usernameRE.MatchString(s) {
			return fallback.NewfSafe("input-invalid", "username", "username")
		}
		in.Username = s
	}
	return nil
}

// ViewerScopedGallery is isViewerScopedImageFeed (src/server/schema/image.schema.ts) for the inputs
// the gallery answers: noEdgeCacheWhen lowers a signed-out answer's public TTL when it holds. A truthy
// value of any other member falls back at parse (`input-<key>`), except one isEmpty reads as absent
// where Node's coercion reads it as true (`notPublished: []`, a pre-existing gap not closed here).
func (in *Input) ViewerScopedGallery() bool {
	f := in.Filters
	return in.Scheduled || in.Hidden || f.Followed || f.NotPublished || f.Pending || f.PoiOnly || f.MinorOnly
}

// jsTruthy is JavaScript's Boolean(v) for a decoded JSON value: false for null, false, "", 0 and NaN;
// true for every other value, an empty array or object included.
func jsTruthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case json.Number:
		f, err := t.Float64()
		return err != nil || (f != 0 && !math.IsNaN(f))
	case float64:
		return t != 0 && !math.IsNaN(t)
	case int:
		return t != 0
	}
	return true
}

// parseInput is Parse with the procedure's own list of keys that fall back when present, its own set
// of keys outside the schema that zod strips, read as absent, and whether an `include` of 'tags' is
// answered (IncludeTags) rather than a fallback.
func parseInput(m map[string]any, unsupported []string, absent map[string]bool, includeTags bool) (*Input, error) {
	for _, k := range unsupported {
		if v, ok := m[k]; ok && !isEmpty(v) {
			return nil, fallback.Newf("input-"+k, "%v", v)
		}
	}
	// After unsupported keys so the reason names the parity gap.
	if k, ok := imagesSchema.Unknown(mapKeys(m), absent); ok {
		return nil, fallback.NewfSafe("input-unknown-key", fallback.Token(k), "%s", k)
	}
	in := &Input{
		Limit: imagesDefaults.limit, Sort: imagesDefaults.sort, Period: imagesDefaults.period,
		PeriodMode: imagesDefaults.periodMode, IncludeCosmetics: true,
	}
	var err error
	if v, ok := m["limit"]; ok && v != nil {
		if in.Limit, err = intIn(v, 0, 200); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "limit", "limit: %v", err)
		}
	}
	if v, ok := m["cursor"]; ok && v != nil {
		if in.Cursor, in.CursorText, err = cursor(v); err != nil {
			return nil, err
		}
	}
	if v, ok := m["sort"]; ok && v != nil {
		s, isStr := v.(string)
		if !knownSorts[s] {
			fb := fallback.NewfSafe("input-sort", fallback.Token(s), "%v", v)
			if !isStr || !imageSortValues[s] {
				// Outside the ImageSort enum (a string that is not one of its values, or not a string):
				// the schema's own refusal, whatever else the input holds.
				return nil, sortRefusal{fb}
			}
			return nil, fb
		}
		in.Sort = s
	}
	if v, ok := m["period"]; ok && v != nil {
		s, _ := v.(string)
		if !knownPeriods[s] {
			return nil, fallback.NewfSafe("input-invalid", "period", "period %v", v)
		}
		in.Period = s
	}
	if v, ok := m["periodMode"]; ok && v != nil {
		s, _ := v.(string)
		if s != "published" && s != "stats" {
			return nil, fallback.NewfSafe("input-invalid", "periodMode", "periodMode %v", v)
		}
		in.PeriodMode = s
	}
	for key, dst := range map[string]**int{"browsingLevel": &in.BrowsingLevel, "preCapBrowsingLevel": &in.PreCapBrowsingLevel} {
		if v, ok := m[key]; ok && v != nil {
			n, err := intIn(v, 0, math.MaxInt32)
			if err != nil {
				return nil, fallback.NewfSafe("input-invalid", key, "%s: %v", key, err)
			}
			*dst = &n
		}
	}
	for key, dst := range map[string]*int{"modelId": &in.ModelID, "modelVersionId": &in.ModelVersionID, "model3dId": &in.Model3DID} {
		if v, ok := m[key]; ok && v != nil {
			n, err := intIn(v, math.MinInt32, math.MaxInt32)
			if err != nil {
				return nil, fallback.NewfSafe("input-invalid", key, "%s: %v", key, err)
			}
			*dst = n
		}
	}
	if in.Types, err = stringList(m["types"], map[string]bool{"image": true, "video": true, "audio": true}); err != nil {
		return nil, err
	}
	if in.Generation, err = stringList(m["generation"], map[string]bool{"txt2img": true, "txt2imgHiRes": true, "img2img": true, "inpainting": true}); err != nil {
		return nil, err
	}
	in.WithMetaFlag = boolOf(m["withMeta"])
	in.WithMeta = in.WithMetaFlag
	in.RequiringMeta = boolOf(m["requiringMeta"])
	if v, ok := m["remixOfId"]; ok && !isEmpty(v) && !isZero(v) {
		in.HasRemixOfID = true
	}
	in.FromPlatform = boolOf(m["fromPlatform"])
	in.DisablePoi = boolOf(m["disablePoi"])
	in.DisableMinor = boolOf(m["disableMinor"])
	in.HideChallenges = boolOf(m["hideChallenges"])
	if in.ExcludedTagIDs, err = ints(m["excludedTagIds"]); err != nil {
		return nil, err
	}
	if in.ExcludedUserIDs, err = ints(m["excludedUserIds"]); err != nil {
		return nil, err
	}
	if in.Tools, err = int4IDs(m["tools"], "tools"); err != nil {
		return nil, err
	}
	// `tags` and `techniques` are `.optional()`, not `.nullish()`: a literal null is the schema's
	// BAD_REQUEST, so only an absent key means no filter.
	if v, ok := m["tags"]; ok {
		if v == nil {
			return nil, fallback.NewfSafe("input-invalid", "tags", "tags: null")
		}
		if in.Tags, err = ints(v); err != nil {
			return nil, err
		}
	}
	if v, ok := m["techniques"]; ok {
		if v == nil {
			return nil, fallback.NewfSafe("input-invalid", "techniques", "techniques: null")
		}
		if in.Techniques, err = int4IDs(v, "techniques"); err != nil {
			return nil, err
		}
	}
	if v, ok := m["include"]; ok && v != nil {
		// The default is ['cosmetics']; 'meta' is what withMeta adds. Anything else falls back here:
		// 'metaSelect' (image.getInfinite reads it apart with InfinitePorts.MetaSelect, before this
		// runs), and 'tags' for the gallery (image.getInfinite answers it: includeTags); image.getInfinite
		// removes the 'count'/'report' it never reads before this runs (withoutUnreadIncludes).
		list, ok := v.([]any)
		if !ok {
			return nil, fallback.New("input-invalid")
		}
		hasCosmetics := false
		for _, e := range list {
			switch e {
			case "cosmetics":
				hasCosmetics = true
			case "meta":
				in.WithMeta = true
			case "profilePictures":
				in.IncludeProfilePictures = true
			case "tagIds":
				// Both handlers add it.
			case "tags":
				if !includeTags {
					return nil, fallback.NewfSafe("input-include", includeToken(e), "%v", e)
				}
				in.IncludeTags = true
			default:
				return nil, fallback.NewfSafe("input-include", includeToken(e), "%v", e)
			}
		}
		in.IncludeCosmetics = hasCosmetics
	}
	return in, nil
}

// ApplyDomainCap is applyDomainFeature: the input's levels held to the viewer
// (stripBlockedForNonModerator), then clamped to the domain cap BEFORE the schema default applies (an
// absent level under a cap becomes the cap; uncapped, it becomes 31).
func (in *Input) ApplyDomainCap(cap int, isModerator bool) (browsingLevel int, preCap *int) {
	var level, pre *int
	if in.BrowsingLevel != nil {
		v := browsing.ForViewer(*in.BrowsingLevel, isModerator)
		level = &v
	}
	if in.PreCapBrowsingLevel != nil {
		v := browsing.ForViewer(*in.PreCapBrowsingLevel, isModerator)
		pre = &v
	}
	if cap != 0 {
		raw := 0
		if level != nil {
			raw = *level
		}
		browsingLevel = browsing.ClampToCap(raw, cap)
		if pre != nil {
			v := browsing.ClampToCap(*pre, cap)
			preCap = &v
		}
		return browsingLevel, preCap
	}
	browsingLevel = browsing.AllLevels
	if level != nil {
		browsingLevel = *level
	}
	return browsingLevel, pre
}

func mapKeys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func isEmpty(v any) bool {
	switch t := v.(type) {
	case nil:
		return true
	case bool:
		return !t
	case string:
		return t == ""
	case []any:
		return len(t) == 0
	}
	return false
}

func boolOf(v any) bool {
	switch t := v.(type) {
	case bool:
		return t
	case string: // z.coerce.boolean: any non-empty string is true
		return t != ""
	case json.Number:
		f, _ := t.Float64()
		return f != 0
	}
	return false
}

func number(v any) (float64, error) {
	switch t := v.(type) {
	case json.Number:
		return t.Float64()
	case float64:
		return t, nil
	case int:
		return float64(t), nil
	}
	return 0, fmt.Errorf("not a number: %v", v)
}

func intIn(v any, lo, hi int) (int, error) {
	f, err := number(v)
	if err != nil {
		return 0, err
	}
	if f != math.Trunc(f) || f < float64(lo) || f > float64(hi) {
		return 0, fmt.Errorf("out of range: %v", v)
	}
	return int(f), nil
}

// cursor reads keysetCursorSchema's number and string members. A number must be a non-negative int4
// (the schema's bound). A string is kept as sent, for the page source to interpret, with its numeric
// value when it is a plain non-negative integer. An empty string is no cursor (both page sources test
// it for truthiness). Any other type (a superjson Date or bigint) falls back.
func cursor(v any) (int, string, error) {
	switch t := v.(type) {
	case json.Number, float64:
		n, err := intIn(t, 0, math.MaxInt32)
		if err != nil {
			return 0, "", fallback.NewfSafe("input-invalid", "cursor", "cursor: %v", err)
		}
		return n, "", nil
	case string:
		if t == "" {
			return 0, "", nil
		}
		n, err := strconv.Atoi(t)
		if err != nil || n < 0 {
			return 0, t, nil
		}
		return n, t, nil
	}
	return 0, "", fallback.Safef("input-cursor", "%T", v)
}

// NumericCursor reports whether the cursor is one the Postgres page source reads as this service
// does: none, a number, or a string of positive digits. Anything else (`feed:…`, `offset|entry`, a
// date) is a 400 there; a string "0" is truthy there and bound as `<= 0`, an empty page this service
// does not reproduce, so it falls back too.
func (in *Input) NumericCursor() bool {
	if in.CursorText == "" {
		return true
	}
	n, err := strconv.Atoi(in.CursorText)
	return err == nil && n > 0
}

// includeToken is an unported `include` entry's loggable detail: the enum value when it is a string
// (fallback.Token), else "" (a number or object is not logged).
func includeToken(e any) string {
	s, _ := e.(string)
	return fallback.Token(s)
}

func isZero(v any) bool {
	if n, ok := v.(json.Number); ok {
		f, err := n.Float64()
		return err == nil && f == 0
	}
	return false
}

func stringList(v any, allowed map[string]bool) ([]string, error) {
	if v == nil {
		return nil, nil
	}
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.New("input-invalid")
	}
	out := make([]string, 0, len(list))
	for _, e := range list {
		s, ok := e.(string)
		if !ok || !allowed[s] {
			return nil, fallback.Newf("input-invalid", "%v", e)
		}
		out = append(out, s)
	}
	return out, nil
}

// int4IDs reads an id list the schema types z.number().array(): `tools` and `techniques` (key names
// it). Not a list, or an entry that is not a number, is the schema's BAD_REQUEST (input-invalid). A
// number the schema accepts is kept as sent, except one that is not an int4 (a fraction, or past the
// int4 range): Node binds `tools` into `ARRAY[…]::integer[]` and each `techniques` entry as its own
// parameter against an integer column, and what Postgres does with such a value (round, or fail the
// query) is not reproduced here (`input-<key>`, detail not-int4).
func int4IDs(v any, key string) ([]int, error) {
	if v == nil {
		return nil, nil
	}
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.New("input-invalid")
	}
	out := make([]int, 0, len(list))
	for _, e := range list {
		f, err := number(e)
		if err != nil {
			return nil, fallback.Newf("input-invalid", "%v", e)
		}
		if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return nil, fallback.NewfSafe("input-"+key, "not-int4", "%s: %v", key, e)
		}
		out = append(out, int(f))
	}
	return out, nil
}

func ints(v any) ([]int, error) {
	if v == nil {
		return nil, nil
	}
	list, ok := v.([]any)
	if !ok {
		return nil, fallback.New("input-invalid")
	}
	out := make([]int, 0, len(list))
	for _, e := range list {
		n, err := intIn(e, math.MinInt32, math.MaxInt32)
		if err != nil {
			return nil, fallback.Newf("input-invalid", "%v", e)
		}
		out = append(out, n)
	}
	return out, nil
}
