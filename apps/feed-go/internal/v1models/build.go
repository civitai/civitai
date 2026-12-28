// Package v1models ports the public REST model endpoints, `GET /api/v1/models` and
// `GET /api/v1/models/[id]` (src/pages/api/v1/models), in SHADOW mode only: the answer Node would
// give for the request shapes ported here, or a fallback. See apps/feed-go/DESIGN.md §16.
//
// Both endpoints build their bodies from getModelsWithVersions (src/server/services/model.service.ts)
// over getModelsRaw: one model statement on the replica, then the per-id caches the Node path reads
// (model data, model tags, version files, showcase images, paid access, creators, metric privacy) and
// a few small replica reads. A miss Node would fill from the database falls back, except where its
// miss path is ported here (DESIGN.md §16.7, Deps.misses); of those, the model data, model tags and
// version files are written back on a public request, as Node writes them, where
// FEED_GO_CACHE_WRITEBACK lists them. Nothing else is written.
package v1models

import (
	"context"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/clock"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/modelface"
	"github.com/civitai/civitai/apps/feed-go/internal/safe"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// DefaultFetchConcurrency bounds the parallel reads of one computation.
const DefaultFetchConcurrency = 4

// GallerySettingsReader reads a model's cached gallery settings (feed.GalleryStore).
type GallerySettingsReader interface {
	Settings(ctx context.Context, modelID int) (*feed.GallerySettings, error)
}

// Config are the settings and flag mirrors the Node path reads.
type Config struct {
	// ImageLocation is NEXT_PUBLIC_IMAGE_LOCATION, the edge URL prefix.
	ImageLocation string
	// BaseURL is getBaseUrl() of the Node app (NEXTAUTH_URL): the `[id]` body's download URLs.
	BaseURL string
	// CoverageNext mirrors `generation-coverage-next` (nextCoverageEnabled): it decides every model's
	// `supportsGeneration`.
	CoverageNext bool
	// BaseModelFeedMetrics mirrors `base-model-feed-metrics`: the statement form of a `baseModels`
	// request.
	BaseModelFeedMetrics bool
	// ComputeMisses is FEED_GO_COMPUTE_MISSES: a tag-name cache miss is answered with tagCache's own
	// lookup on the replica instead of falling back; the other v1 misses are computed only under it,
	// a public request's each behind its own switch (Deps.misses).
	ComputeMisses bool
	// Production is isProd: `nextPage`'s origin is https://<host> (else http://localhost:3000).
	Production bool
	// RedHosts are the red domain's hosts, lowercased (RedHosts): a request on one is red-capable,
	// which lists a Training Data file whatever its rating (trainingDataServableOnHost).
	RedHosts []string
	// FetchConcurrency bounds the parallel reads (0 = DefaultFetchConcurrency).
	FetchConcurrency int
	// ServeQuery is FEED_GO_V1_MODELS_SERVE_QUERY (default off): a public list request with a text
	// `query` is answered here (with Deps.Search) instead of falling back (`v1-models-query`).
	ServeQuery bool
	// PrototypeKeysFallBack is FEED_GO_V1_MODELS_PROTOTYPE_KEYS_FALLBACK (default off): a list query
	// key named after an Object.prototype member (feed.JSObjectPrototypeKey) falls back
	// (`v1-models-prototype-key`, ahead of any answer the query decides here) instead of being ignored
	// like any other unknown key. Node does not treat it as one: `constructor`, `toString` and the rest
	// become own properties of req.query holding [function, value] that nextPage spreads; a lone
	// `__proto__` is dropped by req.query's copies (nextPage then differs), and one followed by `sort`
	// makes the schema read an array (the app's 400).
	PrototypeKeysFallBack bool
	// ServeDataMiss is FEED_GO_V1_MODELS_SERVE_DATA_MISS (default off): on a public request (either
	// route), a model-data cache miss is computed with the cache's own lookup (it needs
	// FEED_GO_COMPUTE_MISSES: Sources' Compute) instead of falling back (`v1-models-data-miss`), and
	// written back where FEED_GO_CACHE_WRITEBACK lists model-data. A shadow sample computes it
	// whenever ComputeMisses is on, this switch or not (missServe).
	ServeDataMiss bool
	// ServeTagsMiss is FEED_GO_V1_MODELS_SERVE_TAGS_MISS (default off): on a public request, a
	// model-tags miss is computed with modelTagCache's lookup (written back where
	// FEED_GO_CACHE_WRITEBACK lists model-tags) instead of falling back (`v1-models-tags-miss`).
	ServeTagsMiss bool
	// ServeTagNameStale is FEED_GO_V1_MODELS_SERVE_TAG_NAME_STALE (default off): on a public request,
	// a stale tag-name entry is named by tagCache's lookup on the replica instead of falling back
	// (`v1-models-tag-name-stale`); nothing is written.
	ServeTagNameStale bool
	// ServeShowcaseMiss is FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS (default off): on a public request, a
	// version-showcase miss Node's fetch would look up (a debounce marker; a lag-flagged version, on
	// the primary) is decided here instead of falling back (`v1-models-showcase-miss`), and a stale
	// uncurated entry is revalidated on the replica (`v1-models-showcase-stale`), unless a recent
	// write flagged its version. With it off a shadow sample keeps the stale fallback too.
	ServeShowcaseMiss bool
	// ServeFilesMiss is FEED_GO_V1_MODELS_SERVE_FILES_MISS (default off): on a public request, a
	// version-files miss is computed and a stale entry revalidated as Node's fetch does
	// (hydrate.Sources.ComputeVersionFiles) instead of falling back (`v1-models-files-miss`,
	// `v1-models-files-stale`).
	ServeFilesMiss bool
	// ServeFilename is FEED_GO_V1_MODELS_SERVE_FILENAME (default off): on a public request, a file
	// name over a non-ASCII model or version name is computed with the Node engine's tables
	// (jscanon.json) instead of falling back (`v1-models-filename`).
	ServeFilename bool
	// AnswerNotFound is FEED_GO_V1_MODELS_ANSWER_NOT_FOUND (default off): a public `[id]` request whose
	// model statement returns no row, with the model's lag flag read clean, is answered with Node's
	// 404 (Answer.Absent) instead of falling back (`v1-models-not-found`). Any other not-found answer
	// still falls back.
	AnswerNotFound bool
	// IDAnswerLagFlagged is FEED_GO_V1_MODELS_ID_ANSWER_LAG_FLAGGED (default off; with AnswerNotFound):
	// a model whose lag flag is set is answered with the same 404 (absentWhy) instead of handed back
	// (`v1-models-not-found`, detail `lag-flagged`). Node's statement reads the replica without
	// consulting the flag, so it answers that 404 from the same lagging replica.
	IDAnswerLagFlagged bool
	// IDAnswerRowsDropped is FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED (default off; with
	// AnswerNotFound): a public `[id]` request whose model statement returns a row that
	// getModelsWithVersions then drops (no model data, no Published version left after the version
	// filter) is answered with Node's 404 (Answer.Absent) instead of handed back
	// (`v1-models-not-found`, detail `rows-dropped`). The deleted Node handler answered every empty
	// getModelsWithVersions with that 404, dropped rows included (golden
	// detail-not-found-no-published-version).
	IDAnswerRowsDropped bool
	// TrainingDataDriftOmit is FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT (default off): on a public
	// request whose fallback the route answers with the hand-back-off 503 (DetailRequest.HandBackOff,
	// ListRequest.HandBackOff), a body with a Training Data candidate whose rules nothing vouches for
	// (`v1-models-training-data-drift`) is answered with every Training Data file left out instead
	// (omitTrainingData; Answer.TrainingDataOmitted). Off, or on a route that hands back to the Node
	// app, it still falls back.
	TrainingDataDriftOmit bool
	// ServeAllowCommercialUse is FEED_GO_V1_MODELS_SERVE_ALLOW_COMMERCIAL_USE (default off): a list
	// request with `allowCommercialUse` is computed (getModelsRaw's `m."allowCommercialUse" && ARRAY[…]`
	// clause) instead of falling back (`v1-models-allowCommercialUse`) on a
	// public request; a shadow sample always computes it (Deps.ParseList).
	ServeAllowCommercialUse bool
	// ServePaidAccess is FEED_GO_V1_MODELS_SERVE_PAID_ACCESS (default off): a list request with
	// `paidAccess` is computed (getModelsRaw's permanent paid-access EXISTS) instead of falling back
	// (`v1-models-paidAccess`) on a public request;
	// a shadow sample always computes it (Deps.ParseList).
	ServePaidAccess bool
	// ServeSupportsGeneration is FEED_GO_V1_MODELS_SERVE_SUPPORTS_GENERATION (default off): a list
	// request with `supportsGeneration` is computed (getModelsRaw's GenerationCoverage EXISTS over
	// CoverageNext's column, runModelSearch's covered-version filter, and on a text query the search's
	// canGenerate filter) instead of falling back (`v1-models-supportsGeneration`) on a public
	// request; a shadow sample always computes it (Deps.ParseList).
	ServeSupportsGeneration bool
	// ServeGallerySettingsMiss is FEED_GO_V1_MODELS_SERVE_GALLERY_SETTINGS_MISS (default off): on both
	// model routes, a minor or SFW-only model whose gallery-settings key is absent from the cache is held
	// as getGallerySettingsByModelId's rebuild decides it (hydrate.Sources.GalleryHolds: the model's row
	// on the replica, the whole entry written back where FEED_GO_CACHE_WRITEBACK lists gallery-settings)
	// instead of falling back (`gallery-settings-miss`), in the shadow and served alike. Needs
	// ComputeMisses (otherwise the miss falls back).
	ServeGallerySettingsMiss bool
	// ServeMembershipMiss is FEED_GO_V1_MODELS_SERVE_MEMBERSHIP_MISS (default off): on both model
	// routes, an owner's creator-membership miss is computed as getValidCreatorMembershipMap computes it
	// (hydrate.Sources.CreatorMembershipsComputed, model.getAll's: on the replica, written back where
	// FEED_GO_CACHE_WRITEBACK lists creator-memberships) instead of falling back
	// (`v1-models-membership-miss`, `v1-models-membership-read-failed`), in the shadow too except while
	// creator-memberships is written back (missServe.membership: a shadow sample writes nothing).
	// Needs ComputeMisses (otherwise the miss falls back).
	ServeMembershipMiss bool
	// The list's input answers and ports (issues.go), each default off; off, each input falls back with
	// the reason it had before. A shadow sample reads them as a public request does.
	//
	// AnswerInputEnum is FEED_GO_V1_MODELS_ANSWER_INPUT_ENUM: a `period`, `periodMode`, `types` or
	// `status` string, or an `allowCommercialUse` element, outside its enum is answered with the route's
	// 400 (`{ error: ZodError }`) instead of falling back (`v1-models-input-enum`). A repeated `types` or
	// `status` naming a value outside it falls back as `v1-models-input-enum-array`.
	AnswerInputEnum bool
	// AnswerSort is FEED_GO_V1_MODELS_ANSWER_SORT: a `sort` outside ModelSort is answered with that 400
	// instead of falling back (`v1-models-sort`).
	AnswerSort bool
	// AnswerSortRecentlyAdded is FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED: `sort=Recently Added`
	// without a text query is answered with getModelsRaw's 400 (`Recently Added sort requires a
	// collectionId`, as handleEndpointError writes it) instead of falling back (`v1-models-sort`); with a
	// text query (whose search runs first) it falls back as `v1-models-sort-recently-added-query`.
	AnswerSortRecentlyAdded bool
	// AnswerInputBool is FEED_GO_V1_MODELS_ANSWER_INPUT_BOOL: a booleanString the schema rejects is
	// answered with the 400 instead of falling back (`v1-models-input-bool`).
	AnswerInputBool bool
	// AnswerIDs is FEED_GO_V1_MODELS_ANSWER_IDS: an `ids` part Number() reads as NaN is answered with
	// the 400 instead of falling back (`v1-models-ids`). A part Number() reads as a number that is not
	// plain decimal digits (an empty part, a sign, an exponent, a fraction) falls back as
	// `v1-models-ids-number`. A part the database refuses as getModelsRaw binds it (an integer outside
	// int4) is answered with the app's 500 where the statement would run (ErrIDsRefused) instead of
	// `v1-models-ids-db-error`.
	AnswerIDs bool
	// AnswerQuery is FEED_GO_V1_MODELS_ANSWER_QUERY: a repeated `query` (the schema's 400) and a text
	// query with `page` (the handler's own 400) are answered instead of falling back (`v1-models-query`).
	AnswerQuery bool
	// AnswerSearchBusy is FEED_GO_V1_MODELS_ANSWER_SEARCH_BUSY: a text query whose search this
	// service's guard refused before making it (ErrSearchRejected: the circuit open, the concurrency cap
	// reached) is answered with the handler's transient-search 503 (nodeanswer.V1ModelsSearchOverloaded)
	// instead of handed back as `v1-models-query`. The Node handler is deleted (civitai#11218), so the
	// hand-back only reaches its forwarder, which sends the request here again.
	AnswerSearchBusy bool
	// ServeFavoritesMissing is FEED_GO_V1_MODELS_SERVE_FAVORITES_MISSING: a `favorites` list whose
	// Article or Model bookmark collection the replica lacks (ErrFavoritesMissing) is answered as the
	// handler answered it once getUserBookmarkCollections had created them (favoritesMissing), WITHOUT
	// that write: this service writes nothing there. It reads the Primary for the Model collection the
	// app's ensureBookmarkCollection reads first; without a Primary the request still falls back.
	ServeFavoritesMissing bool
	// ServeQueryCursor is FEED_GO_V1_MODELS_SERVE_QUERY_CURSOR: a text query's cursor Number() reads as
	// NaN or as a negative integer is the search offset 0, as resolveModelSearchIds reads it, instead of
	// falling back (`v1-models-query`); any other cursor that is not plain digits falls back as
	// `v1-models-query-cursor`.
	ServeQueryCursor bool
	// ServeUsernameMiss is FEED_GO_V1_MODELS_SERVE_USERNAME_MISS: a `username` the replica has no user
	// for is looked up on the primary (Sources.Compute.Primary), as getModelsRaw reads dbWrite next: a
	// user found there is listed, and none found is getModelsRaw's 404 (`User not found`) instead of the
	// `v1-models-username-miss` fallback. With a text query that 404 falls back as
	// `v1-models-username-miss-query`; without a primary every miss falls back as before.
	ServeUsernameMiss bool
	// ServeOwnUsername is FEED_GO_V1_MODELS_SERVE_OWN_USERNAME: a signed-in list request (ListViewer)
	// whose `username` filter is the viewer's own (isViewerUsername) is answered as Node answers it,
	// with the browsing-settings addons' excluded tags left out of the input (applyAddonExclusions'
	// isOwnScoped; withVersionsInput.ownScoped), instead of handed back
	// (`v1-models-signed-in-own-username`). A non-ASCII viewer username is compared as JS lowercases it
	// (ownUsername).
	ServeOwnUsername bool
	// ServeOwnListRecent is FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT: a `favorites` list (ListRequest.OwnList)
	// sorted `Recently Added` is answered with getModelsRaw's CollectionItem join, ordered and paged by the
	// item id (RawQuery), instead of handed back (`v1-models-own-list-favorites-recently-added`).
	ServeOwnListRecent bool
	// ServeTagUnicode is FEED_GO_V1_MODELS_SERVE_TAG_UNICODE: the `tag` filter's blocked-name test is
	// made with JS's own lowercasing (feed.BlockedTags.BlockedNameMatch), so a non-ASCII tag, or a
	// blocked list holding a non-ASCII name, is answered instead of handed back (`v1-models-tag`). A tag
	// or name whose lowercase this service does not decide (feed.JSLower) is still handed back.
	ServeTagUnicode bool
	// AnswerMalformed is FEED_GO_V1_MODELS_ANSWER_MALFORMED: a list query modelsEndpointSchema refuses,
	// every issue of which is decided here (malformed.go), is answered with the handler's 400 and the
	// app's own body instead of handed back under the reason it had (`v1-models-browsingLevel`,
	// `v1-models-input-duplicate`, `v1-models-limit`, ...).
	AnswerMalformed bool
	// AnswerCursor is FEED_GO_V1_MODELS_ANSWER_CURSOR: a database-path cursor parseCursor certainly
	// refuses (cursorRefusedMessage) is answered with its 400 under noStore and the app's message instead
	// of handed back (`v1-models-cursor`). A cursor an earlier date token decides is handed back as
	// before.
	AnswerCursor bool
	// ServeFilters is FEED_GO_V1_MODELS_SERVE_FILTERS: a list request with `hidePaid`, `onSale`,
	// `checkpointType`, `fileFormats` (repeated), `modelVersionIds` or `rating` is computed as
	// getModelsRaw computes it (filters.go) instead of falling back (`v1-models-<key>`) on a public
	// request; a shadow sample always computes them (Deps.ParseList).
	ServeFilters bool
	// ServeAvailability is FEED_GO_V1_MODELS_SERVE_AVAILABILITY: a list request with `availability` is
	// computed (the clause in place of `!= 'Private'`), and a Private listing that is not the viewer's
	// own is answered with getModelsRaw's 401 (nodeanswer.V1ModelsAvailabilityPrivate), instead of
	// falling back (`v1-models-availability`); a shadow sample always computes it.
	ServeAvailability bool
	// ServeUser is FEED_GO_V1_MODELS_SERVE_USER: a list request with `user` is computed (the
	// user lookup of `username || user`, its 404 as the username's) instead of falling back
	// (`v1-models-user`); a shadow sample always computes it.
	ServeUser bool
	// ServeTagname is FEED_GO_V1_MODELS_SERVE_TAGNAME: a list request with `tagname` is read as
	// modelFeedTagNames reads it (a present `tagname` replaces `tag`; ListPorts.Tagname) instead of
	// falling back (`v1-models-tagname`); a shadow sample always reads it.
	ServeTagname bool
	// ServePrice is FEED_GO_V1_MODELS_SERVE_PRICE: a list request with `priceMin` / `priceMax` is
	// computed with getModelsRaw's price range clause (ListPorts.Price, priceParam) instead of falling
	// back (`v1-models-priceMin` / `v1-models-priceMax`); a shadow sample always reads them.
	ServePrice bool
	// ServeDownloadable is FEED_GO_V1_MODELS_SERVE_DOWNLOADABLE: a list request with `downloadable` is
	// computed with getModelsRaw's Download Available clause (ListPorts.Downloadable) instead of falling
	// back (`v1-models-downloadable`); a shadow sample always reads it.
	ServeDownloadable bool
	// ServeBaseModelsEmpty is FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY: a lone empty `baseModels` is
	// read as no base model filter (ListPorts.BaseModelsEmpty) instead of falling back
	// (`v1-models-query` with a text query, `v1-models-base-models-empty` without); a shadow sample
	// always reads it so.
	ServeBaseModelsEmpty bool
	// ServeFollowedSignedOut is FEED_GO_V1_MODELS_SERVE_FOLLOWED_SIGNED_OUT: `followed` from a caller
	// with no user is answered as the handler's signed-out search (ListPorts.FollowedSignedOut) instead
	// of falling back (`v1-models-followed`); a shadow sample always reads it.
	ServeFollowedSignedOut bool
	// ServeFromPlatform is FEED_GO_V1_MODELS_SERVE_FROM_PLATFORM: a list request with `fromPlatform` is
	// computed with getModelsRaw's trainingStatus clause (ListPorts.FromPlatform) instead of falling back
	// (`v1-models-fromPlatform`); a shadow sample always reads it.
	ServeFromPlatform bool
	// ServeDescriptionOwner is FEED_GO_V1_MODELS_SERVE_DESCRIPTION_OWNER: a signed-in viewer's list page
	// holding one of the viewer's own models whose description may name media is answered with the
	// owner view of the description (servedBody for its owner: every medium but those withheld from
	// the author; ownerDescription) instead of handed back (`v1-models-description-owner`). A
	// description whose owner view this service does not decide exactly is still handed back.
	ServeDescriptionOwner bool
	// ServeIDsNumber is FEED_GO_V1_MODELS_SERVE_IDS_NUMBER: an `ids` part Number() reads as an integer
	// within int4 in a spelling other than plain digits is that id (ListPorts.IDsNumber) instead of the
	// `v1-models-ids-number` fallback, on a public request and a shadow sample alike.
	ServeIDsNumber bool
	// ServeQueryEncoding is FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING: a list query with a `%` not followed
	// by two hex digits is read with the `%` kept, as Next reads it (ListPorts.QueryEncoding, ParseSearch),
	// by every reader of the list query, instead of the `v1-models-query-encoding` fallback.
	ServeQueryEncoding bool
	// ServeQueryUTF8 is FEED_GO_V1_MODELS_SERVE_QUERY_UTF8 (with ServeQueryEncoding): escaped bytes in
	// the list query that decode to invalid UTF-8 are read as URLSearchParams reads them, each maximal
	// invalid subpart one U+FFFD (ListPorts.QueryUTF8, ParseSearch), by every reader of the list query,
	// instead of the `v1-models-query-utf8` fallback.
	ServeQueryUTF8 bool
	// AnswerID is FEED_GO_V1_MODELS_ID_ANSWER_ID, `[id]` only: the path segment is read as the route's
	// schema reads it (ParseIDAnswered): an integer in 1 .. INT4_MAX in any spelling Number() takes is
	// served, and a segment the schema refuses is answered with the handler's 400 and zod's own body
	// (nodeanswer.V1ModelsIDInvalid), instead of the `v1-models-id` fallback.
	AnswerID bool
}

// listPorts are the list filters Config turns on for a public request (Deps.ParseList; a shadow sample
// reads all three), and the input answers (the same for a sample).
func (c Config) listPorts() ListPorts {
	p := c.answerPorts()
	p.AllowCommercialUse, p.PaidAccess, p.SupportsGeneration = c.ServeAllowCommercialUse, c.ServePaidAccess, c.ServeSupportsGeneration
	p.Filters, p.Availability, p.User = c.ServeFilters, c.ServeAvailability, c.ServeUser
	p.Tagname = c.ServeTagname
	p.Price, p.Downloadable = c.ServePrice, c.ServeDownloadable
	p.BaseModelsEmpty, p.FollowedSignedOut, p.FromPlatform = c.ServeBaseModelsEmpty, c.ServeFollowedSignedOut, c.ServeFromPlatform
	return p
}

// answerPorts are the input answers and the prototype-key fallback Config turns on, on a public request
// and a shadow sample alike.
func (c Config) answerPorts() ListPorts {
	return ListPorts{
		PrototypeKeys:   c.PrototypeKeysFallBack,
		AnswerInputEnum: c.AnswerInputEnum, AnswerSort: c.AnswerSort, AnswerSortRecentlyAdded: c.AnswerSortRecentlyAdded,
		AnswerInputBool: c.AnswerInputBool, AnswerIDs: c.AnswerIDs, AnswerQuery: c.AnswerQuery,
		ServeQueryCursor: c.ServeQueryCursor, TagUnicode: c.ServeTagUnicode, AnswerMalformed: c.AnswerMalformed,
		IDsNumber: c.ServeIDsNumber, QueryEncoding: c.ServeQueryEncoding, QueryUTF8: c.ServeQueryUTF8,
	}
}

// AnswersInput reports whether any of the list's 400 answers to an input the schema rejects is on
// (nodeanswer.V1ModelsInputInvalid is marked only for the issue kinds whose switch is on).
func (c Config) AnswersInput() bool {
	return c.AnswerInputEnum || c.AnswerSort || c.AnswerInputBool || c.AnswerIDs || c.AnswerQuery
}

// missServe is which cache misses one computation answers instead of falling back (Deps.misses).
type missServe struct {
	// data: a model-data miss (computeDataMisses); tags: a model-tags miss; tagNameStale: a stale
	// tag-name entry; showcase: a version-showcase miss Node's fetch would look up
	// (hydrate.Sources.ShowcaseStateReadThrough); showcaseStale (with showcase): a stale uncurated
	// version-showcase entry, revalidated on the replica (hydrate.Sources.ShowcaseStateRevalidating).
	// showcaseStale follows FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS in a shadow sample too, so with the
	// switch off a sample still falls back on a stale entry as it did before.
	data, tags, tagNameStale, showcase, showcaseStale bool
	// files: a version-files miss or stale entry (hydrate.Sources.ComputeVersionFiles); filename: a
	// file name over non-ASCII text (nameModel.unicode), which reads nothing.
	files, filename bool
	// gallery: a minor or SFW-only model's absent gallery-settings key, held as the rebuild decides
	// (hydrate.Sources.GalleryHolds); membership: an owner's creator-membership miss
	// (hydrate.Sources.CreatorMembershipsComputed). Each needs the miss computation and its own switch.
	// Those computations write back by FEED_GO_CACHE_WRITEBACK alone, not by write below, so a shadow
	// sample computes the membership miss only while creator-memberships is not written back (it then
	// writes nothing); with it written back the sample keeps the fallback.
	gallery, membership bool
	// write: a computed entry Node would write back is written, for each cache FEED_GO_CACHE_WRITEBACK
	// lists. A shadow sample writes nothing: Node answered it, and wrote its own entries.
	write bool
}

// misses is the request's missServe: on a public request each miss its switch turns on (each cache
// miss needs the miss computation, Config.ComputeMisses; the file name reads nothing); in a shadow
// sample every cache miss whenever the miss computation is on (a stale showcase entry only with
// FEED_GO_V1_MODELS_SERVE_SHOWCASE_MISS on as well), and the file name always, so the shadow compares
// a computed answer before it is served.
func (d *Deps) misses(serving bool) missServe {
	c := d.Config.ComputeMisses
	if serving {
		return missServe{
			data: c && d.Config.ServeDataMiss, tags: c && d.Config.ServeTagsMiss,
			tagNameStale: c && d.Config.ServeTagNameStale, showcase: c && d.Config.ServeShowcaseMiss,
			files: c && d.Config.ServeFilesMiss, filename: d.Config.ServeFilename, showcaseStale: c && d.Config.ServeShowcaseMiss,
			gallery: c && d.Config.ServeGallerySettingsMiss, membership: c && d.Config.ServeMembershipMiss,
			write: true,
		}
	}
	return missServe{data: c, tags: c, tagNameStale: c, showcase: c, showcaseStale: c && d.Config.ServeShowcaseMiss, files: c, filename: true,
		gallery:    c && d.Config.ServeGallerySettingsMiss,
		membership: c && d.Config.ServeMembershipMiss && !d.writesBack(hydrate.MissCreatorMemberships)}
}

// writesBack reports whether the miss computation writes cache's computed entries back
// (FEED_GO_CACHE_WRITEBACK).
func (d *Deps) writesBack(cache string) bool {
	return d.Sources != nil && d.Sources.Compute != nil && d.Sources.Compute.WriteBack[cache]
}

// Deps are what the port reads.
type Deps struct {
	DB      Querier
	Packed  *hydrate.PackedReader
	Sources *hydrate.Sources
	Gallery GallerySettingsReader
	// Addons returns the browsing-settings addons (feed.AddonSource.Addons).
	Addons func(context.Context) []browsing.Addon
	// Blocked is the blocked browsing tag list (the list's `tag` filter); nil: a `tag` falls back.
	Blocked *feed.BlockedTags
	// Search is the models search index the Node app's text search reads (SEARCH_HOST); nil: a text
	// `query` falls back (`v1-models-query`).
	Search ModelSearcher
	// Primary is the primary database (DATABASE_URL, Node's dbWrite) when the process opens it, read
	// only by the list's username lookup after a replica miss (Config.ServeUsernameMiss); nil: that miss
	// falls back.
	Primary Querier
	Config  Config
	Now     func() time.Time
	// DescriptionMediaRaw is the DescriptionMediaRawFlag switch's On: true serves each description as
	// stored. nil reads off, so the description filter applies.
	DescriptionMediaRaw func() bool
}

func (d *Deps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return clock.Now()
}

func (d *Deps) limit() int {
	if d.Config.FetchConcurrency > 0 {
		return d.Config.FetchConcurrency
	}
	return DefaultFetchConcurrency
}

// group is an errgroup bounded by the fetch concurrency, every worker run through safe.Go.
type group struct {
	g   *errgroup.Group
	ctx context.Context
}

func (d *Deps) group(ctx context.Context) *group {
	g, gctx := errgroup.WithContext(ctx)
	g.SetLimit(d.limit())
	return &group{g: g, ctx: gctx}
}

func (g *group) Go(fn func(ctx context.Context) error) {
	g.g.Go(safe.Go(func() error { return fn(g.ctx) }))
}

func (g *group) Wait() error { return g.g.Wait() }

// withVersionsInput is getModelsWithVersions' input for one of the two endpoints.
type withVersionsInput struct {
	raw RawInput
	// ignoreAddons is ignoreBrowsingAddons (the `[id]` lookup): only `disablePoi` comes from the addons.
	ignoreAddons bool
	// hidePrivate is getModelsRaw's hidePrivateModels (no ids, no username): non-Public versions
	// are left out.
	hidePrivate bool
	// ownScoped is applyAddonExclusions' isOwnScoped (Config.ServeOwnUsername, ownUsername): the
	// `username` filter is the viewer's own, so the addons' excluded tags are not added to the input,
	// and so reach neither the statement's tag clause, nor the transform's excluded-tag drop, nor the
	// showcase filter's input tags (getModelsWithVersions reads the input getModelsRaw mutated).
	ownScoped bool
}

// creator is the getModelsRaw item's `user`, as far as the REST bodies read it.
type creator struct {
	username any // string or nil
	picture  superjson.Object
	// hidden: the `civitai` account, which getModelsWithVersions leaves without a user.
	hidden bool
}

// item is one getModelsWithVersions item. base is the item without `modelVersions`, `tagsOnModels`
// and `user` (what `{ modelVersions, tagsOnModels, user, ...model }` leaves), in key order.
type item struct {
	base     superjson.Object
	versions []superjson.Object
	tagNames []any
	creator  creator
	// typ and mode are the model's own, read by the shapers.
	typ  string
	mode *string
	// files, storedName and sfwName name the files (fileFace).
	files      fileFace
	storedName string
	sfwName    *string
}

// withVersions is getModelsWithVersions' answer.
type withVersions struct {
	items      []*item
	nextCursor string
	// statementRows is how many rows the model statement returned, before any was dropped (no model
	// data, no version left, an excluded tag): 0 means the statement itself found no model.
	statementRows int
}

// resolvedAddons is loadBlockedBrowsingContext's resolution: the addons at `onlySelectableLevels(level
// || PG) || PG`, for a signed-out viewer (no moderator bypass, no scope).
func (d *Deps) resolvedAddons(ctx context.Context, level int) browsing.Resolved {
	return resolveAt(d.addons(ctx), level)
}

func resolveAt(addons []browsing.Addon, level int) browsing.Resolved {
	if level == 0 {
		level = browsing.PublicLevels
	}
	l := browsing.OnlySelectable(level)
	if l == 0 {
		l = browsing.PublicLevels
	}
	return browsing.ResolveAddons(addons, l, false, "")
}

func (d *Deps) addons(ctx context.Context) []browsing.Addon {
	if d.Addons != nil {
		return d.Addons(ctx)
	}
	return browsing.DefaultAddons
}

// rawItem is a getModelsRaw item after its transform.
type rawItem struct {
	row           ModelRow
	versions      []superjson.Object
	allBaseModels []any
	tags          []modelTag
	gated         bool
	creator       creator
	// face is the face the response serves the model with (servedModelFace).
	face modelface.Face
	// files is how the model's files are named (RawInput.FileShowSfwFace).
	files fileFace
}

// fileFace is the face a model's files are named under: the download route's, which reads the model
// row (its own nsfwLevel).
type fileFace struct {
	face modelface.Face
}

// getModelsWithVersions runs getModelsRaw (include ['details']) and getModelsWithVersions.
func (d *Deps) getModelsWithVersions(ctx context.Context, in withVersionsInput) (*withVersions, error) {
	coverageNext := d.Config.CoverageNext
	if len(in.raw.BaseModels) > 0 {
		in.raw.BaseModelMetrics = d.Config.BaseModelFeedMetrics
	}
	now := d.now()
	in.raw.Now = now
	in.raw.CoverageNext = coverageNext

	// enforceBlockedBrowsingTagsForModels: the addons at the request's level. No tag filter reaches
	// here, so the blocked-tag short-circuit cannot fire.
	resolved := d.resolvedAddons(ctx, in.raw.BrowsingLevel)
	in.raw.DisablePoi = in.raw.DisablePoi || resolved.DisablePoi
	if !in.ignoreAddons {
		in.raw.DisableMinor = in.raw.DisableMinor || resolved.DisableMinor
		// isOwnScoped (a `username` filter naming the viewer): the tag exclusions stay off.
		if len(resolved.ExcludedTagIDs) > 0 && !in.ownScoped {
			in.raw.ExcludedTagIDs = uniqueInts(append(append([]int{}, in.raw.ExcludedTagIDs...), resolved.ExcludedTagIDs...))
		}
	}

	raws, nextCursor, statementRows, err := d.getModelsRaw(ctx, &in.raw, in.hidePrivate)
	if err != nil {
		return nil, err
	}
	out := &withVersions{nextCursor: nextCursor, statementRows: statementRows}
	if len(raws) == 0 {
		return out, nil
	}
	parts, err := d.versionParts(ctx, raws, in.raw, now)
	if err != nil {
		return nil, err
	}
	for _, r := range raws {
		out.items = append(out.items, parts.item(r, coverageNext))
	}
	return out, nil
}

// getModelsRaw is the model statement and its transform: each row with its model data (versions
// filtered as getModelsRaw filters them), creator and paid-access gate. statementRows is how many
// rows the statement returned (the lookahead row included), before the transform dropped any.
func (d *Deps) getModelsRaw(ctx context.Context, in *RawInput, hidePrivate bool) ([]*rawItem, string, int, error) {
	in.hidePrivate = hidePrivate
	text, args, err := RawQuery(in)
	if err != nil {
		return nil, "", 0, err
	}
	if in.IDsRefused {
		// The database refuses the statement as Node binds it: after the cursor's 400 (RawQuery), in
		// place of the statement.
		return nil, "", 0, ErrIDsRefused()
	}
	maps, err := queryRows(ctx, d.DB, text, args...)
	if err != nil {
		return nil, "", 0, err
	}
	statementRows := len(maps)
	rows := make([]ModelRow, 0, len(maps))
	for _, m := range maps {
		r, err := modelRowFrom(m)
		if err != nil {
			return nil, "", 0, err
		}
		rows = append(rows, r)
	}
	nextCursor := ""
	if in.Take > 0 && len(rows) > in.Take {
		// The popped lookahead row is the cursor (the predicate is inclusive on the last field).
		if c := rows[len(rows)-1].CursorID; c != nil {
			nextCursor = *c
		}
		rows = rows[:len(rows)-1]
	}
	if len(rows) == 0 {
		return nil, nextCursor, statementRows, nil
	}
	modelIDs := make([]int, len(rows))
	userIDs := make([]int, len(rows))
	for i, r := range rows {
		modelIDs[i] = r.ID
		userIDs[i] = r.UserID
	}

	var (
		users    map[int]hydrate.BasicUser
		pictures map[int]superjson.Object
		data     map[int]*modelData
		gated    map[int][]int
	)
	g := d.group(ctx)
	g.Go(func(ctx context.Context) (err error) { users, pictures, err = d.Sources.Users(ctx, userIDs); return })
	g.Go(func(ctx context.Context) (err error) {
		data, err = d.modelData(ctx, modelIDs, in.misses)
		return
	})
	g.Go(func(ctx context.Context) (err error) { gated, err = d.paidAccessGates(ctx, modelIDs); return })
	if err := g.Wait(); err != nil {
		return nil, "", 0, err
	}

	showSfwFace := showsSfwFace(in.BrowsingLevel)
	excluded := make(map[int]bool, len(in.ExcludedTagIDs))
	for _, id := range in.ExcludedTagIDs {
		excluded[id] = true
	}
	items := make([]*rawItem, 0, len(rows))
	for _, r := range rows {
		md := data[r.ID]
		if md == nil {
			continue
		}
		face := modelface.Model{
			Nsfw: r.Nsfw, NsfwLevel: r.ModelNsfwLevel, SfwName: r.SfwName, SfwCoverImageID: r.SfwCoverImageID,
			ComFaceRemoved: modelface.Truthy(r.Meta["comFaceRemoved"]),
		}
		// apiModelFaceSite: .red unless the request shows .com faces.
		served := modelface.Served(face, !showSfwFace, showSfwFace)
		files := fileFace{}
		if in.FileShowSfwFace {
			files.face = modelface.Served(face, false, true)
		}
		versions := make([]superjson.Object, 0, len(md.versions))
		for _, v := range md.versions {
			nv := cloneObject(v)
			flags, _ := intOf(getVal(v, "flags"))
			nv.Set("flags", int64(flags&^partnerFlags))
			if served != modelface.Own {
				// The .com face has no per-version description.
				nv.Set("description", "")
			}
			if s, _ := getVal(nv, "status").(string); s != "Published" {
				continue
			}
			lvl, _ := intOf(getVal(nv, "nsfwLevel"))
			bm, _ := getVal(nv, "baseModel").(string)
			if lvl&browsing.NSFWLevels != 0 && isMatureRestrictedForModels(bm) {
				continue
			}
			if hidePrivate {
				if a, _ := getVal(nv, "availability").(string); a != "Public" {
					continue
				}
			}
			if in.HidePaid {
				// Hide Paid: the card shows only the model's versions behind no live gate.
				if id, _ := intOf(getVal(nv, "id")); containsInt(gated[r.ID], id) {
					continue
				}
			}
			versions = append(versions, nv)
		}
		allBaseModels := []any{}
		seen := map[any]bool{}
		for _, v := range versions {
			bm := getVal(v, "baseModel")
			if !seen[bm] {
				seen[bm] = true
				allBaseModels = append(allBaseModels, bm)
			}
		}
		if len(in.BaseModels) > 0 {
			kept := versions[:0:0]
			for _, v := range versions {
				if bm, _ := getVal(v, "baseModel").(string); containsString(in.BaseModels, bm) {
					kept = append(kept, v)
				}
			}
			versions = kept
		}
		if len(in.ModelVersionIDs) > 0 {
			kept := versions[:0:0]
			for _, v := range versions {
				if id, _ := intOf(getVal(v, "id")); containsInt(in.ModelVersionIDs, id) {
					kept = append(kept, v)
				}
			}
			versions = kept
		}
		if len(versions) == 0 {
			continue
		}
		if len(excluded) > 0 {
			hit := false
			for _, t := range md.tags {
				if excluded[t.id] {
					hit = true
					break
				}
			}
			if hit {
				continue
			}
		}
		u := users[r.UserID]
		c := creator{username: u.Username, picture: pictures[r.UserID]}
		if s, ok := u.Username.(string); ok && s == "civitai" {
			c.hidden = true
		}
		items = append(items, &rawItem{
			// Under Hide Paid the model-level chip is never set (the card shows free versions only).
			row: r, versions: versions, allBaseModels: allBaseModels, tags: md.tags, gated: !in.HidePaid && gated[r.ID] != nil, creator: c,
			face: served, files: files,
		})
	}
	if err := d.filterDescriptions(ctx, items, in.ViewerID, in.BrowsingLevel); err != nil {
		return nil, "", 0, err
	}
	return items, nextCursor, statementRows, nil
}

// fileShowSfwFace is downloadNameShowsSfwFace: in a restricted region (apiBrowsingLevel shows .com
// faces), or on a request whose board color is not red.
func fileShowSfwFace(regionRestricted, redHost bool) bool {
	return regionRestricted || !redHost
}

// Port of Node showsSfwFace.
func showsSfwFace(level int) bool {
	return level != 0 && level&browsing.NSFWLevels == 0
}

func containsString(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func getVal(o superjson.Object, key string) any {
	v, _ := o.Get(key)
	return v
}

func cloneObject(o superjson.Object) superjson.Object {
	return append(make(superjson.Object, 0, len(o)+4), o...)
}

// omit is `{ k1, k2, ...rest }`: o without the keys, order kept.
func omit(o superjson.Object, keys ...string) superjson.Object {
	out := make(superjson.Object, 0, len(o))
	for _, f := range o {
		skip := false
		for _, k := range keys {
			if f.Key == k {
				skip = true
				break
			}
		}
		if !skip {
			out = append(out, f)
		}
	}
	return out
}

func nullable[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

func stringsToAny(s []string) []any {
	out := make([]any, len(s))
	for i, v := range s {
		out[i] = v
	}
	return out
}

// baseObject is the getModelsWithVersions item's own keys, in order: the getModelsRaw row (with the
// .com face applied, hasSfwFace appended) less what getModelsWithVersions destructures, then
// supportsGeneration and stats (modelVersions, tagsOnModels and user are kept apart, see item).
func baseObject(r *rawItem, supportsGeneration bool, stats superjson.Object) superjson.Object {
	row := r.row
	name := any(row.Name)
	desc := nullable(row.Description)
	if r.face == modelface.Com {
		name = *row.SfwName
		desc = nullable(row.SfwDescription)
	}
	hasSfwFace := modelface.HasComplete(row.SfwName, row.SfwCoverImageID, row.ModelNsfwLevel)
	var acu any
	if row.AllowCommercialUse != nil {
		acu = stringsToAny(row.AllowCommercialUse)
	}
	return superjson.Object{
		{Key: "id", Val: int64(row.ID)},
		{Key: "name", Val: name},
		{Key: "coverImageId", Val: nullable(row.CoverImageID)},
		{Key: "sfwCoverImageId", Val: nullable(row.SfwCoverImageID)},
		{Key: "description", Val: desc},
		{Key: "allowNoCredit", Val: row.AllowNoCredit},
		{Key: "allowCommercialUse", Val: acu},
		{Key: "allowDerivatives", Val: row.AllowDerivatives},
		{Key: "allowDifferentLicense", Val: row.AllowDifferentLicense},
		{Key: "type", Val: row.Type},
		{Key: "minor", Val: row.Minor},
		{Key: "sfwOnly", Val: row.SfwOnly},
		{Key: "poi", Val: row.Poi},
		{Key: "nsfw", Val: row.Nsfw},
		{Key: "nsfwLevel", Val: int64(row.NsfwLevel)},
		{Key: "mode", Val: nullable(row.Mode)},
		{Key: "availability", Val: row.Availability},
		{Key: "userId", Val: int64(row.UserID)},
		{Key: "hasActivePaidAccess", Val: r.gated},
		{Key: "hasSfwFace", Val: hasSfwFace},
		{Key: "baseModels", Val: r.allBaseModels},
		{Key: "cosmetic", Val: nil},
		{Key: "eventDecoration", Val: nil},
		{Key: "supportsGeneration", Val: supportsGeneration},
		{Key: "stats", Val: stats},
	}
}
