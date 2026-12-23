// Package modelfeed is the shadow-only port of the tRPC procedure `model.getAll` (the model browse
// feed): src/server/routers/model.router.ts (publicProcedure, input getAllModelsSchema) →
// getModelsInfiniteHandler / getModelsFeed (src/server/controllers/model.controller.ts) →
// getModelsWithImagesAndModelVersions → getModelsRaw (src/server/services/model.service.ts), for the
// request shapes it supports. Every other shape is a fallback (package fallback); the supported set is
// defined in ParseWith and grows as parity is proven. See DESIGN.md §15.
package modelfeed

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/inputschema"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// Sort values (ModelSort in src/server/common/enums.ts).
const (
	SortHot            = "Hot"
	SortHighestRated   = "Highest Rated"
	SortMostDownloaded = "Most Downloaded"
	SortMostLiked      = "Most Liked"
	SortMostDiscussed  = "Most Discussed"
	SortMostCollected  = "Most Collected"
	SortImageCount     = "Most Images"
	SortNewest         = "Newest"
	SortOldest         = "Oldest"
	SortRecentlyAdded  = "Recently Added"
)

// knownSorts are the ported sorts. Recently Added (getModelsRaw throws without a collection, and with
// one it joins CollectionItem to order by the item id) is read only with Ports.RecentlyAdded and a
// collection (ParseWith); otherwise it falls back.
var knownSorts = map[string]bool{
	SortHot: true, SortHighestRated: true, SortMostDownloaded: true, SortMostLiked: true,
	SortMostDiscussed: true, SortMostCollected: true, SortImageCount: true, SortNewest: true, SortOldest: true,
}

var knownPeriods = map[string]bool{"AllTime": true, "Day": true, "Week": true, "Month": true, "Year": true}

// commercialUses is the CommercialUse enum (packages/civitai-db-schema/src/enums.ts).
var commercialUses = map[string]bool{"None": true, "Image": true, "RentCivit": true, "Rent": true, "Sell": true, "SellMerge": true}

// modelStatuses is the ModelStatus enum (packages/civitai-db-schema/src/enums.ts).
var modelStatuses = map[string]bool{"Draft": true, "Training": true, "Published": true, "Scheduled": true,
	"Unpublished": true, "UnpublishedViolation": true, "GatherInterest": true, "Deleted": true}

// availabilities is the Availability enum (packages/civitai-db-schema/src/enums.ts).
var availabilities = map[string]bool{"Public": true, "Unsearchable": true, "Private": true, "EarlyAccess": true}

// checkpointTypes is the CheckpointType enum.
var checkpointTypes = map[string]bool{"Trained": true, "Merge": true}

// fileFormats is constants.modelFileFormats (src/server/common/constants.ts). getModelsRaw interpolates
// each one into the SQL text, so only these exact values may reach it.
var fileFormats = map[string]bool{"SafeTensor": true, "PickleTensor": true, "GGUF": true, "Diffusers": true, "Core ML": true, "ONNX": true, "Other": true}

// Input is getAllModelsSchema as model.getAll reads it, for the supported subset.
type Input struct {
	// Limit is `limit` (0–100); 100 when absent (getModelsFeed's `input.limit ?? 100`).
	Limit int
	// Cursor is the keyset cursor as sent: the previous page's `nextCursor`, a `CONCAT(col, '|', …)`
	// string. "" = none.
	Cursor        string
	Sort          string
	Period        string // AllTime, Day, Week, Month, Year
	PeriodMode    string // published, stats
	BrowsingLevel *int   // raw, before the domain cap; nil = absent (the schema has no default)
	// Tags is `tagname ?? tag` as modelFeedTagNames reads it: the names a model must all carry, without
	// empty or repeated ones. nil = none.
	Tags []string
	// Username is the `username` input after its postgresSlugify transform ("" when it slugifies to
	// nothing); User is the raw `user` input. The creator filter reads `username || user`.
	Username string
	User     string
	Types    []string
	// BaseModels is `baseModels` as an array; nil when absent.
	BaseModels            []string
	CheckpointType        string
	AllowCommercialUse    []string
	AllowDerivatives      *bool
	AllowDifferentLicense *bool
	AllowNoCredit         *bool
	EarlyAccess           bool
	PaidAccess            bool
	HidePaid              bool
	OnSale                bool
	FromPlatform          bool
	Archived              bool
	FileFormats           []string
	DisablePoi            bool
	DisableMinor          bool
	ExcludedTagIDs        []int
	ExcludedUserIDs       []int
	// CollectionID is `collectionId` (0 = none: getModelsRaw's `if (collectionId)`); CollectionTagID is
	// `collectionTagId`, read only with a collection (0 = none).
	CollectionID    int
	CollectionTagID int
	// Favorites is `favorites` (booleanString, default false). getModelsRaw never reads it; only the
	// personal Hot lead's eligibility does (PersonalHotLeadEligible).
	Favorites bool
	// HasIDs is `ids` present at all (read only with Ports.IDs; otherwise `ids` falls back): after
	// commaDelimitedNumberArray every present value is an array, `[]` included, and any array turns
	// getModelsRaw's hidePrivateModels off. IDs is that array; a non-empty one filters the page to
	// those models (`mm."modelId" IN (…)`), an empty one filters nothing.
	HasIDs bool
	IDs    []int
	// Followed is `followed` (booleanString; read only with Ports.Followed, otherwise a truthy value
	// falls back): any truthy value turns hidePrivateModels off, and for a signed-in viewer the page is
	// held to the creators they follow.
	Followed bool
	// NewCreators is `newCreators` (booleanString; read only with Ports.NewCreators, otherwise a truthy
	// value falls back): the page is held to the creators on the request's "new & upcoming" board.
	NewCreators bool
	// PublishedFrom / PublishedTo are `publishedFrom` / `publishedTo` (read only with
	// Ports.PublishedRange, otherwise a non-empty one falls back): each a UTC day (its midnight), set
	// exactly when its Has flag is (both or neither). The flags, never the time, say whether a day was
	// sent: 0001-01-01 is time.Time's zero and a real day.
	PublishedFrom    time.Time
	PublishedTo      time.Time
	HasPublishedFrom bool
	HasPublishedTo   bool
	// Query is `query` (z.string().optional(); read only with Ports.Query, otherwise a non-empty one
	// falls back): getModelsRaw's text search, which holds the page to the search index's hits.
	Query string
	// Hidden is `hidden` (booleanString, default false; read only with Ports.Hidden, otherwise a truthy
	// value falls back): for a signed-in viewer the page is held to the models they hid.
	Hidden bool
	// SupportsGeneration is `supportsGeneration` (booleanString; read only with
	// Ports.SupportsGeneration, otherwise a truthy value falls back): the page is held to the models
	// with a GenerationCoverage row the viewer's audience counts as covered.
	SupportsGeneration bool
	// IsFeatured is `isFeatured` (z.boolean(); read only with Ports.IsFeatured, otherwise true falls
	// back): the page is held to the featured models (getFeaturedModels).
	IsFeatured bool
	// Availability is `availability` (z.enum(Availability); read only with Ports.Availability,
	// otherwise a value falls back): "" = absent. Present, the page holds the models of exactly that
	// availability, in place of the default "not Private" filter.
	Availability string
	// Pending is `pending` (z.boolean(); read only with Ports.Pending, otherwise true falls back): for
	// a moderator or a signed-in viewer the page also holds unrated models (a moderator's any, a
	// viewer's own), and every pending page reads its images with the uncached pending read.
	Pending bool
	// PoiOnly / MinorOnly are `poiOnly` / `minorOnly` (z.boolean().optional(); read only with
	// Ports.PoiMinorOnly, otherwise true falls back): for a moderator the page is held to the models
	// marked POI / minor; for anyone else they change nothing (getModelsRaw's `if (isModerator)`).
	PoiOnly   bool
	MinorOnly bool
	// PriceMin / PriceMax are `priceMin` / `priceMax` (numericString over an integer 0–10,000,000; read
	// only with Ports.Price, otherwise a value getModelsRaw filters on falls back): the price range.
	// PriceMin 0 is no lower bound (getModelsRaw's `priceMin ?`), a nil PriceMax no upper bound
	// (`priceMax != null`); a maximum of 0 is a bound (free models only).
	PriceMin int
	PriceMax *int
	// Downloadable is `downloadable` (booleanString; read only with Ports.Downloadable, otherwise a
	// truthy value falls back): the page is held to the models with a Published version whose
	// usageControl is Download (civitai#11689).
	Downloadable bool
	// DownloadDisabled is `downloadDisabled` (z.boolean().optional()): for a moderator the page is held
	// to the models with a Published version whose usageControl is not Download; for anyone else it
	// changes nothing.
	DownloadDisabled bool
	// NameQuery is getModelsRaw's `nameQuery` (read only with Ports.CreatorQuery, or for a collection
	// with no creator Ports.CollectionQuery, otherwise it falls back as `input-query`): a non-empty
	// `query` beside a creator name (`username || user`) or a `collectionId`, and no `ids`, matched against the model's name in SQL instead of the search index. Query keeps the same
	// text, as every other reader of `query` reads it. "" = none.
	NameQuery string
	// ModelVersionIDs is `modelVersionIds` (commaDelimitedNumberArray, read as `ids` is): a non-empty
	// list holds the page to the models owning one of those versions, and each card to those versions
	// (getModelsRaw's `!!modelVersionIds?.length`). Unlike `ids` it never turns hidePrivateModels off.
	// nil or empty = no filter.
	ModelVersionIDs []int
	// Status is `status` (a ModelStatus or a list of them; nil when absent). It is a moderator's filter
	// only: getModelsRaw's `!sessionUser?.isModerator || !status?.length` keeps everyone else on
	// Published models and versions (servePage). A list naming Draft also reads the page as `pending`
	// (`hasDraftModels`) and shows a moderator's or the owner's imageless cards (`includeDrafts`).
	Status []string
	// NeedsReview is `needsReview` (booleanString): for a moderator only (`needsReview &&
	// sessionUser?.isModerator`) the page is held to the models flagged for review.
	NeedsReview bool
}

// Ports are the input shapes ported behind their own serve switch, each off by default: off, the
// shape falls back as it always has (`input-ids`, `input-followed`, `input-newCreators`,
// `input-publishedFrom`, …), so turning one on is the only way it is ever computed (DESIGN.md
// §15.2.4, §15.2.8, §15.2.9).
type Ports struct {
	// IDs is FEED_GO_GETALL_SERVE_INPUT_IDS: compute a request with `ids`.
	IDs bool
	// Followed is FEED_GO_GETALL_SERVE_INPUT_FOLLOWED: compute a request with `followed`.
	Followed bool
	// HidePaid is FEED_GO_GETALL_SERVE_HIDE_PAID: compute a request with `hidePaid` true (the
	// free-version rule, DESIGN.md §15.2.7). Off, it is the `input-hidePaid` fallback.
	HidePaid bool
	// NewCreators is FEED_GO_GETALL_SERVE_INPUT_NEW_CREATORS: compute a request with `newCreators`.
	NewCreators bool
	// PublishedRange is FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE: compute a request with
	// `publishedFrom` / `publishedTo`.
	PublishedRange bool
	// Query is FEED_GO_GETALL_SERVE_INPUT_QUERY: compute a request with a text `query` (the search
	// index's ids, Deps.Search). Off, it is the `input-query` fallback.
	Query bool
	// Hidden is FEED_GO_GETALL_SERVE_INPUT_HIDDEN: compute a request with `hidden`. Off, it is the
	// `input-hidden` fallback.
	Hidden bool
	// RecentlyAdded is FEED_GO_GETALL_SERVE_SORT_RECENTLY_ADDED: compute the Recently Added sort beside
	// a collection (the CollectionItem join, ordered by the item id). Off, it is the
	// `model-sort-recently-added` fallback, as it stays without a collection (Node's 400).
	RecentlyAdded bool
	// SupportsGeneration is FEED_GO_GETALL_SERVE_INPUT_SUPPORTS_GENERATION: compute a request with
	// `supportsGeneration`. Off, a truthy one is the `input-supportsGeneration` fallback.
	SupportsGeneration bool
	// IsFeatured is FEED_GO_GETALL_SERVE_INPUT_IS_FEATURED: compute a request with `isFeatured` (the
	// featured list's cached entry, Deps.Featured). Off, `isFeatured: true` is the `input-isFeatured`
	// fallback.
	IsFeatured bool
	// Availability is FEED_GO_GETALL_SERVE_INPUT_AVAILABILITY: compute a request with `availability`.
	// Off, a value is the `input-availability` fallback.
	Availability bool
	// Page is FEED_GO_GETALL_SERVE_INPUT_PAGE: answer a request naming `page` with the app's ZodError
	// 400 (PageRefusal) where that is the schema's only issue. Off, it is the `input-page` fallback.
	Page bool
	// UnknownKeys is FEED_GO_GETALL_SERVE_INPUT_UNKNOWN_KEY: read a request carrying a key outside the
	// schema as zod does, without it (the object schema strips it). A key named after an
	// Object.prototype member (feed.JSObjectPrototypeKey) still falls back. Off, any such key is the
	// `input-unknown-key` fallback.
	UnknownKeys bool
	// Pending is FEED_GO_GETALL_SERVE_INPUT_PENDING: compute a request with `pending` (the unrated
	// level clause and the uncached pending image read). Off, `pending: true` is the `input-pending`
	// fallback.
	Pending bool
	// NullParity is FEED_GO_GETALL_NULL_PARITY: read a JSON null as the schema does. On a key the
	// schema refuses null on, it is the app's ZodError 400 where that is the input's only issue
	// (nodeanswer.GetAllInputNull), else the hand-back; `limit: null` is limit 0 (the schema's
	// `Number(null)`). Off, a null reads as an absent key, as before.
	NullParity bool
	// PoiMinorOnly is FEED_GO_GETALL_SERVE_INPUT_POI_MINOR_ONLY: compute a request with `poiOnly` or
	// `minorOnly` (a moderator's POI / minor filter). Off, a truthy one is the `input-poiOnly` /
	// `input-minorOnly` fallback.
	PoiMinorOnly bool
	// Price is FEED_GO_GETALL_SERVE_PRICE: compute a request with `priceMin` / `priceMax` (the price
	// range, DESIGN.md §15.2.23). Off, a bound getModelsRaw filters on is the `input-priceMin` /
	// `input-priceMax` fallback.
	Price bool
	// Downloadable is FEED_GO_GETALL_SERVE_INPUT_DOWNLOADABLE: compute a request with `downloadable`
	// (the Download Available filter, DESIGN.md §15.2.25). Off, a truthy one is the
	// `input-downloadable` fallback.
	Downloadable bool
	// CreatorQuery is FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY: with Query, compute a text `query` beside
	// a creator name and no `ids` (getModelsRaw's `nameQuery`: `m."name" ILIKE`, no search index). Off,
	// it is the `input-query` fallback (detail `creator`).
	CreatorQuery bool
	// CollectionQuery is FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY: with Query, compute a text `query`
	// beside a `collectionId` (no creator) and no `ids` (getModelsRaw's `nameQuery` since civitai#11864:
	// the same `m."name" ILIKE`, no search index). Off, it is the `input-query` fallback (detail
	// `collection`).
	CollectionQuery bool
}

// modelsSchema is model.getAll's allow-list and defaults (why: the inputschema package doc).
var modelsSchema = inputschema.Get(inputschema.AllModels)

// modelsDefaults are the schema defaults ParseWith starts from, decoded once at package init.
var modelsDefaults = struct{ sort, period, periodMode string }{
	sort: modelsSchema.DefaultString("sort"), period: modelsSchema.DefaultString("period"),
	periodMode: modelsSchema.DefaultString("periodMode"),
}

// trpcTransportKeys are keys the site's tRPC client adds to every input and zod strips: `authed`
// (authedCacheBypassLink, signed in) and `direction` (an infinite query's paging direction).
var trpcTransportKeys = map[string]bool{"authed": true, "direction": true}

// parsedKeys are the schema keys ParseWith reads (`favorites` only for PersonalHotLeadEligible: getModelsRaw
// never reads it); ignoredKeys the ones getModelsRaw never reads (rating, excludedModelIds,
// excludedImageIds, and collectionItemStatus: getModelsRaw
// builds its collection item filter without `statuses`), as zod's strip and the destructuring leave
// them. With unsupportedKeys they are every key of the schema (TestInputKeyLedger), so a key added
// to it must be classified.
var (
	parsedKeys = []string{
		"limit", "cursor", "sort", "period", "periodMode", "browsingLevel", "tagname", "tag", "username",
		"user", "types", "baseModels", "checkpointType", "allowCommercialUse", "allowDerivatives",
		"allowDifferentLicense", "allowNoCredit", "earlyAccess", "paidAccess", "hidePaid", "onSale",
		"fromPlatform", "archived", "fileFormats", "disablePoi", "disableMinor", "excludedTagIds",
		"excludedUserIds", "collectionId", "collectionTagId", "favorites", "modelVersionIds", "status",
		"needsReview", "downloadDisabled",
	}
	ignoredKeys = []string{
		"rating", "excludedModelIds", "excludedImageIds", "collectionItemStatus",
	}
)

// unsupportedKeys are input keys that change the answer in ways not ported. Present with a truthy
// value (isEmpty: not null, false, 0, "" or []), they make the request fall back with reason
// `input-<key>`; `ids` falls back whenever it is present unless its port is on (ParseWith).
var unsupportedKeys = []string{
	// Meilisearch (`query`, ported behind Ports.Query), the viewer's engagements (`hidden`, behind
	// Ports.Hidden) and follows, the new-creators board, the model id list, the moderator's POI and
	// minor filters, pending images, the coverage filter, the featured list, a published-date range,
	// an availability filter, page-based paging, a price range, the downloadable filter (behind
	// Ports.Downloadable). `modelVersionIds`, `status` and `needsReview` are read with no switch
	// (parsedKeys): model.getAll has had no Node implementation since civitai#11045, so a fallback on
	// them is a 503, not Node's answer.
	"query", "hidden", "followed", "newCreators", "ids", "pending", "supportsGeneration", "isFeatured",
	"availability", "publishedFrom", "publishedTo", "poiOnly", "minorOnly", "page", "priceMin", "priceMax",
	"downloadable",
}

// UnsupportedInputKeys are the keys ParseWith falls back on (with every port off) as `input-<key>` (a copy; `ids` among them).
func UnsupportedInputKeys() []string { return append([]string(nil), unsupportedKeys...) }

// ParseWith validates the decoded input map (trpc.DecodeEnvelope's output), reading the input shapes
// the ports p switches on instead of falling back on them. A shape outside the supported subset is a
// fallback, and so is a value the schema itself rejects (Node answers it with its own BAD_REQUEST,
// which the sampler never mirrors).
func ParseWith(m map[string]any, p Ports) (*Input, error) {
	// `ids` changes the answer whenever it is present at all: commaDelimitedNumberArray turns [] into
	// [], "" into [0] and null into [], and getModelsRaw's hidePrivateModels is `!ids && …`, so even
	// an empty list shows private models (and "" filters to model 0). Read only with p.IDs.
	if _, ok := m["ids"]; ok && !p.IDs {
		return nil, fallback.New("input-ids")
	}
	if _, ok := m["page"]; ok && p.Page {
		// Before every other key: the answer is the schema's, and it is decided on the whole input.
		return nil, pageAnswer(m)
	}
	if p.NullParity {
		// Before the unsupported keys: a null on any of them is the schema's 400 too.
		if err := nullAnswer(m); err != nil {
			return nil, err
		}
	}
	for _, k := range unsupportedKeys {
		if (k == "ids" && p.IDs) || (k == "followed" && p.Followed) || (k == "newCreators" && p.NewCreators) ||
			((k == "publishedFrom" || k == "publishedTo") && p.PublishedRange) || (k == "query" && p.Query) ||
			(k == "hidden" && p.Hidden) || (k == "supportsGeneration" && p.SupportsGeneration) ||
			(k == "isFeatured" && p.IsFeatured) || (k == "availability" && p.Availability) ||
			(k == "pending" && p.Pending) || ((k == "poiOnly" || k == "minorOnly") && p.PoiMinorOnly) ||
			((k == "priceMin" || k == "priceMax") && p.Price) || (k == "downloadable" && p.Downloadable) {
			continue
		}
		// priceMax: 0 is a filter (free models only), and "" coerces to it, so any non-null priceMax
		// falls back; priceMin: 0 filters nothing in getModelsRaw.
		if v, ok := m[k]; ok && (!isEmpty(v) || (k == "priceMax" && v != nil)) {
			if k == "page" {
				// `page: z.never()`: any value is the validator's 400.
				return nil, schemaRefused(fallback.New("input-page"), "page")
			}
			return nil, fallback.New("input-" + k)
		}
	}
	// `page: z.never().optional()` (getAllModelsInputSchema): any value present, a falsy one included,
	// is Node's 400. A falsy one is not computed either.
	if _, ok := m["page"]; ok {
		return nil, schemaRefused(fallback.New("input-page"), "page")
	}
	// After unsupported keys so the reason names the parity gap.
	if err := unknownKeys(m, p.UnknownKeys); err != nil {
		return nil, err
	}
	// The limit is the handler's (`limit = 100`): the schema's is optional, with no default.
	in := &Input{
		Limit: 100, Sort: modelsDefaults.sort, Period: modelsDefaults.period,
		PeriodMode: modelsDefaults.periodMode,
	}
	var err error
	if v, ok := m["limit"]; ok && v != nil {
		if in.Limit, err = intIn(v, 0, 100); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "limit", "limit: %v", err)
		}
	} else if ok && p.NullParity {
		// `z.preprocess((val) => Number(val), …)`: Number(null) is 0, a limit of 0.
		in.Limit = 0
	}
	// numericCursor is a cursor sent as a JSON number, read only for Recently Added (below).
	var numericCursor any
	if v, ok := m["cursor"]; ok && v != nil {
		s, isStr := v.(string)
		switch {
		case isStr:
			in.Cursor = s
		case p.RecentlyAdded:
			numericCursor = v
		default:
			// A number (or a bigint/Date) is one value for a sort of two or three fields: Node's
			// parseCursor answers it with a 400.
			return nil, fallback.New("model-cursor")
		}
	}
	if v, ok := m["sort"]; ok && v != nil {
		s, _ := v.(string)
		switch {
		case s == SortRecentlyAdded && p.RecentlyAdded:
			// Read beside a collection only: checked after every schema check, below.
		case s == SortRecentlyAdded:
			// With or without a collection: without one Node throws a 400, with one it orders by the
			// collection item, ported only behind p.RecentlyAdded.
			return nil, fallback.New("model-sort-recently-added")
		case !knownSorts[s]:
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "sort", "sort %v", v), "sort")
		}
		in.Sort = s
	}
	if numericCursor != nil {
		// keysetCursorSchema's number member (an int4 integer from CURSOR_MIN), and parseCursor's scalar
		// branch: one value, so only a single-field sort (Recently Added's `ci."id" DESC`) reads it.
		// `if (!cursor)`: 0 is no cursor (the string "0" is one). Kept as its decimal string, which
		// parseCursor reads as the same integer.
		n, err := intIn(numericCursor, cursorMin, int4Max)
		if err != nil || in.Sort != SortRecentlyAdded {
			return nil, fallback.New("model-cursor")
		}
		if n != 0 {
			in.Cursor = strconv.Itoa(n)
		}
	}
	if v, ok := m["period"]; ok && v != nil {
		s, _ := v.(string)
		if !knownPeriods[s] {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "period", "period %v", v), "period")
		}
		in.Period = s
	}
	if v, ok := m["periodMode"]; ok && v != nil {
		s, _ := v.(string)
		if s != "published" && s != "stats" {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "periodMode", "periodMode %v", v), "periodMode")
		}
		in.PeriodMode = s
	}
	if v, ok := m["browsingLevel"]; ok && v != nil {
		n, err := intIn(v, 0, math.MaxInt32)
		if err != nil {
			return nil, fallback.NewfSafe("input-invalid", "browsingLevel", "browsingLevel: %v", err)
		}
		in.BrowsingLevel = &n
	}
	// `tagname ?? tag`: a tagname that is present wins even when empty (an empty name finds no tag and
	// adds no filter either way).
	tagname, hasTagname, err := optString(m, "tagname")
	if err != nil {
		return nil, err
	}
	tags, err := tagNames(m["tag"])
	if err != nil {
		return nil, err
	}
	if hasTagname {
		tags = []string{tagname}
	}
	in.Tags = uniqueNonEmpty(tags)
	username, _, err := optString(m, "username")
	if err != nil {
		return nil, err
	}
	in.Username = PostgresSlugify(username)
	if in.User, _, err = optString(m, "user"); err != nil {
		return nil, err
	}
	// `types` / `baseModels`: z.union of the member (an enum / a string) and its array.
	if in.Types, err = oneOrMany(m["types"], func(s string) bool { return modelTypes[s] }); err != nil {
		return nil, schemaRefused(err, "types")
	}
	// `status`: z.union([z.enum(ModelStatus), z.enum(ModelStatus).array()]), one value as a list. "" is
	// not a member (the schema's 400); `[]` stays `[]`, which getModelsRaw reads as no status.
	if in.Status, err = oneOrMany(m["status"], func(s string) bool { return modelStatuses[s] }); err != nil {
		return nil, schemaRefused(err, "status")
	}
	if in.BaseModels, err = oneOrMany(m["baseModels"], func(string) bool { return true }); err != nil {
		return nil, schemaRefused(err, "baseModels")
	}
	if v, ok := m["checkpointType"]; ok && v != nil {
		s, _ := v.(string)
		if !checkpointTypes[s] {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "checkpointType", "checkpointType %v", v), "checkpointType")
		}
		in.CheckpointType = s
	}
	// licensingSchema: allowCommercialUse is preprocessed (a falsy value is absent, one value becomes
	// a list); the other three are plain optional booleans, where false is a filter too.
	if v, ok := m["allowCommercialUse"]; ok && !isEmpty(v) {
		if in.AllowCommercialUse, err = oneOrMany(v, func(s string) bool { return commercialUses[s] }); err != nil {
			return nil, err
		}
	}
	for key, dst := range map[string]**bool{"allowDerivatives": &in.AllowDerivatives, "allowDifferentLicense": &in.AllowDifferentLicense, "allowNoCredit": &in.AllowNoCredit} {
		if v, ok := m[key]; ok && v != nil {
			b, isBool := v.(bool)
			if !isBool {
				return nil, schemaRefused(fallback.NewfSafe("input-invalid", fallback.Token(key), "%s %v", key, v), key)
			}
			*dst = &b
		}
	}
	for key, dst := range map[string]*bool{
		"earlyAccess": &in.EarlyAccess, "paidAccess": &in.PaidAccess, "hidePaid": &in.HidePaid,
		"onSale": &in.OnSale, "fromPlatform": &in.FromPlatform, "archived": &in.Archived,
		"favorites": &in.Favorites, "needsReview": &in.NeedsReview,
	} {
		if *dst, err = booleanString(m[key]); err != nil {
			return nil, fallback.NewfSafe("input-invalid", fallback.Token(key), "%s: %v", key, err)
		}
	}
	if v, ok := m["fileFormats"]; ok && v != nil {
		list, isList := v.([]any)
		if !isList {
			return nil, schemaRefused(fallback.New("input-invalid"), "fileFormats")
		}
		for _, e := range list {
			s, _ := e.(string)
			if !fileFormats[s] {
				return nil, schemaRefused(fallback.NewfSafe("input-invalid", "fileFormats", "fileFormats %v", e), "fileFormats")
			}
			in.FileFormats = append(in.FileFormats, s)
		}
	}
	for key, dst := range map[string]*bool{"disablePoi": &in.DisablePoi, "disableMinor": &in.DisableMinor} {
		if v, ok := m[key]; ok && v != nil {
			b, isBool := v.(bool)
			if !isBool {
				return nil, schemaRefused(fallback.NewfSafe("input-invalid", fallback.Token(key), "%s %v", key, v), key)
			}
			*dst = b
		}
	}
	if in.ExcludedTagIDs, err = ints(m["excludedTagIds"]); err != nil {
		return nil, err
	}
	if in.ExcludedUserIDs, err = ints(m["excludedUserIds"]); err != nil {
		return nil, err
	}
	if in.CollectionID, in.CollectionTagID, err = collectionKeys(m); err != nil {
		return nil, err
	}
	if v, ok := m["ids"]; ok && p.IDs {
		in.HasIDs = true
		if in.IDs, err = commaDelimitedIDs(v); err != nil {
			return nil, err
		}
	}
	// `modelVersionIds: commaDelimitedNumberArray().optional()`: the same parse as `ids` (null is [],
	// "" is [0]); what it does not read is its own reason.
	if v, ok := m["modelVersionIds"]; ok {
		if in.ModelVersionIDs, err = commaDelimitedVersionIDs(v); err != nil {
			return nil, err
		}
	}
	if p.Followed {
		if in.Followed, err = booleanString(m["followed"]); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "followed", "followed: %v", err)
		}
	}
	// `newCreators: booleanString().optional()`: present, it must be a boolean, a z.stringbool string
	// or a number; null is the schema's 400 too (optional admits only an absent key).
	if v, ok := m["newCreators"]; ok && p.NewCreators {
		if v == nil {
			return nil, fallback.NewfSafe("input-invalid", "newCreators", "newCreators: null")
		}
		if in.NewCreators, err = booleanString(v); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "newCreators", "newCreators: %v", err)
		}
	}
	// `query: z.string().optional()`: present, it must be a string (null is the schema's 400). A U+FFFD
	// may stand for a lone surrogate the JSON decoder replaced, which Node would send as it came: not
	// the same search, so it falls back.
	if v, ok := m["query"]; ok && p.Query {
		s, isStr := v.(string)
		if !isStr {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "query", "query %T", v), "query")
		}
		if strings.ContainsRune(s, utf8.RuneError) {
			return nil, fallback.NewfSafe("input-query", "replacement-char", "query holds U+FFFD")
		}
		// getModelsRaw's `nameQuery` also covers a `collectionId` (no creator; civitai#11864): Node matches
		// the name in SQL, the same clause as a creator's (Ports.CollectionQuery).
		if s != "" && in.creatorName() == "" && in.CollectionID != 0 && !in.HasIDs {
			if !p.CollectionQuery {
				return nil, fallback.NewfSafe("input-query", "collection", "query beside a collection")
			}
			in.NameQuery = s
		}
		// getModelsRaw's `nameQuery = query && (username || user) && !ids ? query : undefined`: with a
		// creator and no `ids` (present at all), Node matches the name in SQL instead of the index search.
		if s != "" && in.creatorName() != "" && !in.HasIDs {
			if !p.CreatorQuery {
				return nil, fallback.NewfSafe("input-query", "creator", "query beside a creator")
			}
			in.NameQuery = s
		}
		in.Query = s
	}
	if p.Hidden {
		if in.Hidden, err = booleanString(m["hidden"]); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "hidden", "hidden: %v", err)
		}
	}
	// `supportsGeneration: booleanString().optional()`: present, it must be a boolean, a z.stringbool
	// string or a number (true only for 1); null is the schema's 400 (optional admits only an absent key).
	if v, ok := m["supportsGeneration"]; ok && p.SupportsGeneration {
		if v == nil {
			return nil, fallback.NewfSafe("input-invalid", "supportsGeneration", "supportsGeneration: null")
		}
		if in.SupportsGeneration, err = booleanString(v); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "supportsGeneration", "supportsGeneration: %v", err)
		}
	}
	// `downloadable: booleanString().optional()` (civitai#11689), in the schema's key order after
	// supportsGeneration: present, it must be a boolean, a z.stringbool string or a number (true only
	// for 1); null is the schema's 400 (optional admits only an absent key).
	if v, ok := m["downloadable"]; ok && p.Downloadable {
		if v == nil {
			return nil, fallback.NewfSafe("input-invalid", "downloadable", "downloadable: null")
		}
		if in.Downloadable, err = booleanString(v); err != nil {
			return nil, fallback.NewfSafe("input-invalid", "downloadable", "downloadable: %v", err)
		}
	}
	// `isFeatured: z.boolean().optional()`: present, only a JSON boolean (null included is the 400).
	if v, ok := m["isFeatured"]; ok && p.IsFeatured {
		b, isBool := v.(bool)
		if !isBool {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "isFeatured", "isFeatured %T", v), "isFeatured")
		}
		in.IsFeatured = b
	}
	// `pending: z.boolean().optional()`: present, only a JSON boolean (null included is the 400).
	if v, ok := m["pending"]; ok && p.Pending {
		b, isBool := v.(bool)
		if !isBool {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "pending", "pending %T", v), "pending")
		}
		in.Pending = b
	}
	// `poiOnly` / `minorOnly: z.boolean().optional()`: present, only a JSON boolean (null included is
	// the 400). In the schema's key order, poiOnly first.
	if p.PoiMinorOnly {
		for _, f := range []struct {
			key string
			dst *bool
		}{{"poiOnly", &in.PoiOnly}, {"minorOnly", &in.MinorOnly}} {
			if v, ok := m[f.key]; ok {
				b, isBool := v.(bool)
				if !isBool {
					return nil, schemaRefused(fallback.NewfSafe("input-invalid", fallback.Token(f.key), "%s %T", f.key, v), f.key)
				}
				*f.dst = b
			}
		}
	}
	// `downloadDisabled: z.boolean().optional()`: present, only a JSON boolean (null included is the 400).
	if v, ok := m["downloadDisabled"]; ok {
		b, isBool := v.(bool)
		if !isBool {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "downloadDisabled", "downloadDisabled %T", v), "downloadDisabled")
		}
		in.DownloadDisabled = b
	}
	// `availability: z.enum(Availability).optional()`: present, one of the enum's values (null and ""
	// are the 400).
	if v, ok := m["availability"]; ok && p.Availability {
		s, _ := v.(string)
		if !availabilities[s] {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "availability", "availability %T", v), "availability")
		}
		in.Availability = s
	}
	// `priceMin` / `priceMax`, in the schema's key order.
	if p.Price {
		if v, ok := m["priceMin"]; ok {
			if in.PriceMin, err = priceBound("priceMin", v); err != nil {
				return nil, err
			}
		}
		if v, ok := m["priceMax"]; ok {
			n, err := priceBound("priceMax", v)
			if err != nil {
				return nil, err
			}
			in.PriceMax = &n
		}
	}
	// getModelsRaw's first throw, after every schema check: Recently Added without a collection is
	// Node's 400 (`Recently Added sort requires a collectionId`), never answered here.
	if in.Sort == SortRecentlyAdded && in.CollectionID == 0 {
		return nil, fallback.New("model-sort-recently-added")
	}
	if p.PublishedRange {
		if in.PublishedFrom, in.HasPublishedFrom, err = publishedDay(m, "publishedFrom"); err != nil {
			return nil, err
		}
		if in.PublishedTo, in.HasPublishedTo, err = publishedDay(m, "publishedTo"); err != nil {
			return nil, err
		}
		// getModelsRaw's publishedRangeError, a 400 thrown before any read: after every schema check,
		// which zod makes first.
		if err := publishedRangeError(in.PublishedFrom, in.PublishedTo, in.HasPublishedFrom, in.HasPublishedTo); err != nil {
			return nil, err
		}
	}
	// Last, so a value the schema refuses is still input-invalid. Node keeps a gated model that has a
	// free Published version and shows that version; only the port behind p.HidePaid does too.
	if in.HidePaid && !p.HidePaid {
		return nil, fallback.New("input-hidePaid")
	}
	return in, nil
}

// maxPriceFilter is MAX_PRICE_FILTER (src/server/schema/model.schema.ts), the price bounds' maximum.
const maxPriceFilter = 10_000_000

// plainDigits is a string JS Number reads as the decimal integer it spells.
var plainDigits = regexp.MustCompile(`^[0-9]+$`)

// priceBound reads a present `priceMin` / `priceMax` through
// numericString(z.number().int().min(0).max(MAX_PRICE_FILTER)): a string is JS `Number(val)` ("" is 0),
// any other value goes to z.number as it is. Read here: a JSON number, "" and a string of decimal
// digits, each an integer from 0 to maxPriceFilter (-0 is 0, as Node binds it). A value the schema
// certainly refuses (null, a boolean, an array or object, a fraction, below 0, above the maximum, not
// finite) is `input-price-invalid`: Node's ZodError 400, whose body this service does not write. Any
// other string (blanks, a sign, a hex, exponent or fractional spelling, words) is
// `input-price-unread`: JS Number may read it as a number this parser does not.
func priceBound(key string, v any) (int, error) {
	invalid := func() error {
		return fallback.NewfSafe("input-price-invalid", fallback.Token(key), "%s %T", key, v)
	}
	var f float64
	switch t := v.(type) {
	case json.Number:
		n, err := t.Float64()
		if err != nil {
			return 0, invalid() // beyond float64: JSON.parse reads ±Infinity, which z.number refuses
		}
		f = n
	case string:
		if t != "" && !plainDigits.MatchString(t) {
			return 0, fallback.NewfSafe("input-price-unread", fallback.Token(key), "%s string", key)
		}
		if t != "" {
			n, err := strconv.ParseFloat(t, 64)
			if err != nil {
				return 0, invalid() // a digit string beyond float64: Number reads Infinity
			}
			f = n
		}
	case nil, bool, []any, map[string]any:
		return 0, invalid()
	default:
		return 0, fallback.NewfSafe("input-price-unread", fallback.Token(key), "%s %T", key, v)
	}
	if f != math.Trunc(f) || f < 0 || f > maxPriceFilter {
		return 0, invalid()
	}
	return int(f), nil
}

// publishedDayPattern is publishedDateSchema's DATE_RE (src/shared/utils/published-range.ts): JS `\d`
// is ASCII only.
var publishedDayPattern = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)

// publishedRangeMaxDays is PUBLISHED_RANGE_MAX_DAYS.
const publishedRangeMaxDays = 31

// publishedDay reads `publishedFrom` / `publishedTo` through publishedDateSchema.optional(): absent is
// no day; present, it must be a string of the form YYYY-MM-DD that names a real UTC calendar day (the
// schema's `new Date(…T00:00:00.000Z).toISOString()` round trip, which a day past the month's end
// fails). Anything else, null and "" included, is the schema's 400 (input-invalid). The day is its
// UTC midnight.
func publishedDay(m map[string]any, key string) (time.Time, bool, error) {
	v, ok := m[key]
	if !ok {
		return time.Time{}, false, nil
	}
	s, isStr := v.(string)
	if !isStr || !publishedDayPattern.MatchString(s) {
		return time.Time{}, false, fallback.NewfSafe("input-invalid", fallback.Token(key), "%s %v", key, v)
	}
	t, err := time.Parse(time.DateOnly, s)
	if err != nil || t.Format(time.DateOnly) != s {
		return time.Time{}, false, fallback.NewfSafe("input-invalid", fallback.Token(key), "%s %q", key, s)
	}
	return t, true, nil
}

// publishedRangeError is publishedRangeError (published-range.ts): neither end is no range; one end
// only, an end before the start, or more than PUBLISHED_RANGE_MAX_DAYS between them is Node's 400
// (`input-published-range`). Every other range is computed, year 0 and 0001-01-01 included: Node
// checks nothing else, and the page query answers a bound Postgres refuses as Node binds it (year 0,
// or the year-10000 midnight after 9999-12-31) with Node's 500 (publishedBoundRefused).
func publishedRangeError(from, to time.Time, hasFrom, hasTo bool) error {
	switch {
	case !hasFrom && !hasTo:
		return nil
	case !hasFrom || !hasTo:
		return fallback.NewfSafe("input-published-range", "one-end", "one end of the published range")
	case to.Before(from):
		return fallback.NewfSafe("input-published-range", "reversed", "publishedTo before publishedFrom")
	case to.Sub(from) > publishedRangeMaxDays*24*time.Hour:
		return fallback.NewfSafe("input-published-range", "too-wide", "a published range over %d days", publishedRangeMaxDays)
	}
	return nil
}

// commaDelimitedIDs is `ids` through commaDelimitedNumberArray (src/utils/zod-helpers.ts): a string is
// split on `,` and each part trimmed (stringToArray), an array is taken as it is, null is [] (the
// preprocess runs on it: `(null ?? []).map(String)`), and every element then goes through JS
// `Number` and must be a finite number (`z.number()`, else the schema's 400).
// Only what Number reads unambiguously is read here: an integer (a JSON integer, or a string of
// optional ASCII blanks, an optional sign, decimal digits and blanks), and an empty or blank string
// (0). Any other element (a fraction, an exponent, a hex or other spelling Number accepts, a string
// Number reads as NaN, another type), and an id outside int4 (Node binds it; no row holds it), is
// `model-ids`: Node answers those itself, its 400 included.
func commaDelimitedIDs(v any) ([]int, error) {
	var elems []any
	switch t := v.(type) {
	case nil:
		return []int{}, nil
	case string:
		for _, part := range strings.Split(t, ",") {
			elems = append(elems, part)
		}
	case []any:
		elems = t
	default:
		// A number or an object: stringToArray's `.map` throws in Node.
		return nil, fallback.Safef("model-ids", "%T", v)
	}
	out := make([]int, 0, len(elems))
	for _, e := range elems {
		var f float64
		switch t := e.(type) {
		case json.Number:
			n, err := t.Float64()
			if err != nil {
				return nil, fallback.Safef("model-ids", "number")
			}
			f = n
		case string:
			s := strings.Trim(t, " \t\n\r")
			switch {
			case s == "":
				f = 0
			case plainInteger.MatchString(s):
				n, err := strconv.ParseFloat(s, 64)
				if err != nil {
					return nil, fallback.Safef("model-ids", "string")
				}
				f = n
			default:
				return nil, fallback.Safef("model-ids", "string")
			}
		default:
			return nil, fallback.Safef("model-ids", "%T", e)
		}
		if f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxInt32 {
			return nil, fallback.Safef("model-ids", "range")
		}
		out = append(out, int(f))
	}
	return out, nil
}

// commaDelimitedVersionIDs is `modelVersionIds` through commaDelimitedIDs: what it does not read is
// `model-version-ids` (the same loggable detail), not `model-ids`.
func commaDelimitedVersionIDs(v any) ([]int, error) {
	ids, err := commaDelimitedIDs(v)
	if err != nil {
		var fe *fallback.Error
		if !errors.As(err, &fe) {
			return nil, err
		}
		return nil, fallback.Safef("model-version-ids", "%s", fe.Safe)
	}
	return ids, nil
}

// plainInteger is a decimal integer JS Number reads as that integer.
var plainInteger = regexp.MustCompile(`^[+-]?[0-9]+$`)

// collectionKeys reads `collectionId` and `collectionTagId` (both `z.number().optional()`): a value
// that is not a number, null included, is the schema's 400 (input-invalid). getModelsRaw tests each
// for truthiness, so 0 is no filter, and binds it as it came; a collection id or tag id that is not
// an int4 integer is not ported (model-collection-id: Postgres would compare it as a numeric, and no
// row holds it). The tag is read only with a collection, as getModelsRaw reads it.
func collectionKeys(m map[string]any) (collectionID, tagID int, err error) {
	num := func(key string) (json.Number, bool, error) {
		v, ok := m[key]
		if !ok {
			return "", false, nil
		}
		n, isNum := v.(json.Number)
		if !isNum {
			return "", false, fallback.NewfSafe("input-invalid", fallback.Token(key), "%s %v", key, v)
		}
		return n, true, nil
	}
	id, hasID, err := num("collectionId")
	if err != nil {
		return 0, 0, err
	}
	tag, hasTag, err := num("collectionTagId")
	if err != nil {
		return 0, 0, err
	}
	if !hasID || isEmpty(id) {
		return 0, 0, nil
	}
	if collectionID, err = intIn(id, math.MinInt32, math.MaxInt32); err != nil {
		return 0, 0, fallback.NewfSafe("model-collection-id", "collectionId", "collectionId: %v", err)
	}
	if hasTag && !isEmpty(tag) {
		if tagID, err = intIn(tag, math.MinInt32, math.MaxInt32); err != nil {
			return 0, 0, fallback.NewfSafe("model-collection-id", "collectionTagId", "collectionTagId: %v", err)
		}
	}
	return collectionID, tagID, nil
}

// creatorName is `username || user`: the name the creator filter looks up ("" = no filter).
func (in *Input) creatorName() string {
	if in.Username != "" {
		return in.Username
	}
	return in.User
}

var slugStrip = regexp.MustCompile(`[^a-zA-Z0-9_]`)

// PostgresSlugify is postgresSlugify (src/utils/string-helpers.ts): the FIRST space becomes `_`
// (String#replace with a string pattern replaces one occurrence), every other character outside
// [a-zA-Z0-9_] is dropped, and the result is lowercased.
func PostgresSlugify(s string) string {
	if s == "" {
		return ""
	}
	s = strings.Replace(s, " ", "_", 1)
	return strings.ToLower(slugStrip.ReplaceAllString(s, ""))
}

func optString(m map[string]any, key string) (string, bool, error) {
	v, ok := m[key]
	if !ok || v == nil {
		return "", false, nil
	}
	s, isStr := v.(string)
	if !isStr {
		return "", false, schemaRefused(fallback.NewfSafe("input-invalid", fallback.Token(key), "%s %v", key, v), key)
	}
	return s, true, nil
}

// oneOrMany reads a `z.union([x, x.array()])` field transformed to an array: one value becomes a list,
// an absent or empty value is nil. Every element must satisfy ok.
func oneOrMany(v any, ok func(string) bool) ([]string, error) {
	switch t := v.(type) {
	case nil:
		return nil, nil
	case string:
		if !ok(t) {
			return nil, fallback.Newf("input-invalid", "%q", t)
		}
		if t == "" {
			return nil, nil // `!rel ? undefined`
		}
		return []string{t}, nil
	case []any:
		out := make([]string, 0, len(t))
		for _, e := range t {
			s, isStr := e.(string)
			if !isStr || !ok(s) {
				return nil, fallback.Newf("input-invalid", "%v", e)
			}
			out = append(out, s)
		}
		return out, nil
	}
	return nil, fallback.Safef("input-invalid", "%T", v)
}

// maxTags is MAX_MODEL_FEED_TAGS (src/shared/utils/model-feed-tags.ts): the schema's
// `z.string().array().max(…)` on `tag`.
const maxTags = 5

// tagNames reads `tag`: `z.union([z.string(), z.string().array().max(maxTags)])`, untransformed.
func tagNames(v any) ([]string, error) {
	switch t := v.(type) {
	case nil:
		return nil, nil
	case string:
		return []string{t}, nil
	case []any:
		if len(t) > maxTags {
			return nil, schemaRefused(fallback.NewfSafe("input-invalid", "tag", "tag: %d names", len(t)), "tag")
		}
		out := make([]string, 0, len(t))
		for _, e := range t {
			s, isStr := e.(string)
			if !isStr {
				return nil, schemaRefused(fallback.NewfSafe("input-invalid", "tag", "tag %v", e), "tag")
			}
			out = append(out, s)
		}
		return out, nil
	}
	return nil, schemaRefused(fallback.Safef("input-invalid", "tag %T", v), "tag")
}

// uniqueNonEmpty is modelFeedTagNames' `[...new Set(names.filter(Boolean))]`: first-seen order.
func uniqueNonEmpty(names []string) []string {
	var out []string
	seen := map[string]bool{}
	for _, n := range names {
		if n == "" || seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, n)
	}
	return out
}

// booleanString is booleanString() (src/utils/zod-helpers.ts): a boolean, a z.stringbool() string,
// or a number (true only for 1). Absent or null is false.
func booleanString(v any) (bool, error) {
	switch t := v.(type) {
	case nil:
		return false, nil
	case bool:
		return t, nil
	case json.Number:
		f, err := t.Float64()
		if err != nil {
			return false, err
		}
		return f == 1, nil
	case string:
		switch strings.ToLower(t) {
		case "true", "1", "yes", "on", "y", "enabled":
			return true, nil
		case "false", "0", "no", "off", "n", "disabled":
			return false, nil
		}
	}
	return false, fmt.Errorf("not a boolean string: %v", v)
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
	case json.Number:
		f, err := t.Float64()
		return err == nil && f == 0
	}
	return false
}

func intIn(v any, lo, hi int) (int, error) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, fmt.Errorf("not a number: %v", v)
	}
	f, err := n.Float64()
	if err != nil {
		return 0, err
	}
	if f != math.Trunc(f) || f < float64(lo) || f > float64(hi) {
		return 0, fmt.Errorf("out of range: %v", v)
	}
	return int(f), nil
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

// schemaRefused marks fb, the fallback for a value getAllModelsInputSchema itself refuses (the
// validator's BAD_REQUEST, after every middleware: the public route answers it only once the viewer
// resolved, as page and null answers), with a TRPCMalformed 400 whose message names key, a schema key
// (never request text). The server answers it with FEED_GO_TRPC_ANSWER_MALFORMED; off, fb is handed back
// as before. Only sites where this parser refuses exactly what zod refuses carry it (DESIGN.md §6.3.1):
// not `limit` (Number() preprocess), `browsingLevel` (applyDomainFeature rewrites it first), the int
// lists (zod takes any number), the booleanString keys, the dates or the collection ids.
func schemaRefused(fb error, key string) error {
	return nodeanswer.Wrap(fb, nodeanswer.Answer{
		Kind: nodeanswer.TRPCMalformed, Status: http.StatusBadRequest, TRPCCode: "BAD_REQUEST",
		TRPCMessage: "Invalid input: " + key,
	})
}
