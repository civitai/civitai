// Package nodeanswer marks a fallback whose Node answer is known from the request alone.
//
// Some requests this service does not compute are answered by the Node app with a fixed response the
// request alone decides: a 405 to a method the route does not take, a CORS preflight, a 401 to a
// signed-out caller naming a signed-in-only filter, the 429 of the paging guard, the 400 a feed cursor
// that cannot be continued gets. Handing such a request back costs the app a whole request to write a
// few constant bytes. An Error carries that answer beside the fallback it would otherwise be: with the
// answer's own switch on (Kind) the public route writes the answer here; off, the request is the same
// fallback as before (Unwrap, so fallback.Reason and fallback.SafeDetail read through it), and the
// shadow, which never writes to a client, counts it as it always did.
package nodeanswer

import "errors"

// Kind names which behaviour an answer belongs to; each is behind its own default-off switch, which
// the public route reads before writing it (server.Server.fixedAnswerOn).
type Kind string

// The kinds, one per switch.
const (
	// V1ModelsMethod: `/api/v1/models` to a method other than GET (MixedAuthEndpoint: the CORS
	// preflight's 200 to OPTIONS, a 405 to anything else). FEED_GO_V1_MODELS_ANSWER_METHOD.
	V1ModelsMethod Kind = "v1-models-method"
	// V1ModelsIDMethod: the CORS preflight's 200 to OPTIONS on `/api/v1/models/{id}` (PublicEndpoint).
	// FEED_GO_V1_MODELS_ID_SERVE_METHODS, which also computes HEAD and an empty POST as a GET.
	V1ModelsIDMethod Kind = "v1-models-id-method"
	// V1ModelVersionsMethod: `/api/v1/model-versions/{id}` to a method other than GET (MixedAuthEndpoint
	// with ['GET'], as the list: the CORS preflight's 200 to OPTIONS, a 405 to anything else).
	// FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD.
	V1ModelVersionsMethod Kind = "v1-model-versions-method"
	// V1ModelsIDInvalid: the 400 `/api/v1/models/{id}` answers a path segment its schema refuses
	// (`{ error: z.prettifyError(err) }`, before the handler sets its Cache-Control).
	// FEED_GO_V1_MODELS_ID_ANSWER_ID.
	V1ModelsIDInvalid Kind = "v1-models-id-invalid"
	// V1ImagesMethod: the CORS preflight's 200 to OPTIONS on `/api/v1/images` (PublicEndpoint).
	// FEED_GO_V1_IMAGES_SERVE_METHODS, which also computes HEAD and an empty POST as a GET.
	V1ImagesMethod Kind = "v1-images-method"
	// V1ModelsAuthedOnly: the 401 `/api/v1/models` answers a signed-out caller naming `favorites` or
	// `hidden`. FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY.
	V1ModelsAuthedOnly Kind = "v1-models-authed-only"
	// V1ModelsOwnListUnauthorized: the same 401 to an API key naming `favorites` or `hidden` whose
	// request holds no session for it (a key that stands for none, or short of MODEL_VIEW_SCOPE under
	// REST_SCOPE_ENFORCE=enforce) or no CollectionsRead under REST_SCOPE_ENFORCE=enforce.
	// FEED_GO_V1_MODELS_SERVE_OWN_LIST.
	V1ModelsOwnListUnauthorized Kind = "v1-models-own-list-unauthorized"
	// V1ModelsPageLimit: the 429 of `/api/v1/models`' paging guard. FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT.
	V1ModelsPageLimit Kind = "v1-models-page-limit"
	// V1ModelsInputInvalid: the 400 `/api/v1/models` answers a query its schema rejects (`{ error:
	// ZodError }`, right after the authedOnly 401). Marked only for the issue kinds whose own switch is
	// on (v1models.Config: FEED_GO_V1_MODELS_ANSWER_INPUT_ENUM, _ANSWER_SORT, _ANSWER_INPUT_BOOL,
	// _ANSWER_IDS, _ANSWER_QUERY).
	V1ModelsInputInvalid Kind = "v1-models-input-invalid"
	// V1ModelsQueryPage: the 400 `/api/v1/models` answers a text query with `page` (`Cannot use page
	// param with query search`). FEED_GO_V1_MODELS_ANSWER_QUERY.
	V1ModelsQueryPage Kind = "v1-models-query-page"
	// V1ModelsRecentlyAdded: the 400 getModelsRaw throws for `sort=Recently Added` without a collection,
	// as handleEndpointError writes it. FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED.
	V1ModelsRecentlyAdded Kind = "v1-models-recently-added"
	// V1ModelsUserNotFound: the 404 getModelsRaw throws for a `username` neither the replica nor the
	// primary has a user for, as handleEndpointError writes it. Not decided by the request alone (both
	// databases are read). FEED_GO_V1_MODELS_SERVE_USERNAME_MISS.
	V1ModelsUserNotFound Kind = "v1-models-user-not-found"
	// V1ModelsMalformed: the 400 `/api/v1/models` answers a query its schema refuses (`{ error: ZodError
	// }`), written from the schema's projected issues when every issue the query raises is decided
	// (v1models malformed.go): a key no query-string value passes, a repeated scalar, a number or enum
	// value outside the schema. FEED_GO_V1_MODELS_ANSWER_MALFORMED.
	V1ModelsMalformed Kind = "v1-models-malformed"
	// V1ModelsCursorRefused: the 400 getModelsRaw's parseCursor throws for a cursor it certainly refuses
	// (a token count other than the sort's, a numeric token that is NaN or out of range, a Date cursor),
	// as handleEndpointError writes it (`{"message":…}` under noStore).
	// FEED_GO_V1_MODELS_ANSWER_CURSOR.
	V1ModelsCursorRefused Kind = "v1-models-cursor-refused"
	// V1ModelsIDsRefused: the 500 `/api/v1/models` answers an `ids` value the database refuses as
	// getModelsRaw binds it (a fraction, an integer outside int4), as handleEndpointError writes a
	// driver error (ServerErrorBody under noStore). Not decided by the request alone (every earlier
	// answer of getModelsRaw comes first). No switch of its own: marked only with the ids answers on
	// (FEED_GO_V1_MODELS_ANSWER_IDS).
	V1ModelsIDsRefused Kind = "v1-models-ids-refused"
	// V1ModelsAvailabilityPrivate: the 401 getModelsRaw throws (throwAuthorizationError) for
	// `availability=Private` when the listed user is not the viewer, as handleEndpointError writes it.
	// FEED_GO_V1_MODELS_SERVE_AVAILABILITY.
	V1ModelsAvailabilityPrivate Kind = "v1-models-availability-private"
	// V1ModelsSearchOverloaded: the 503 `/api/v1/models` answers a text query whose model search could
	// not be made (the handler's TextSearchError for a transient search failure: `Cache-Control:
	// no-store`, `Retry-After: 2`), here for a search this service's own guard refused before making it
	// (v1models.ErrSearchRejected). FEED_GO_V1_MODELS_ANSWER_SEARCH_BUSY.
	V1ModelsSearchOverloaded Kind = "v1-models-search-overloaded"
	// V1ImagesPageLimit: the 429 of `/api/v1/images`' paging guard. FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT.
	V1ImagesPageLimit Kind = "v1-images-page-limit"
	// V1ImagesFeedRefused: the 400 `/api/v1/images` answers a query the feed service refuses (a feed
	// cursor it cannot continue, a sort it does not serve, an offset past its bound, a cursor it cannot
	// read). FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED.
	V1ImagesFeedRefused Kind = "v1-images-feed-refused"
	// V1ImagesInputInvalid: the 400 `/api/v1/images` answers a query its schema rejects (`{ error:
	// ZodError }`, before anything else is read). Marked only for the issue kinds whose own switch is
	// on (feed.V1Ports: FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY, _ANSWER_INPUT_BOOL, _ANSWER_SORT,
	// _ANSWER_BASE_MODELS).
	V1ImagesInputInvalid Kind = "v1-images-input-invalid"
	// V1ImagesCursor: the 400 `/api/v1/images` answers a cursor that is neither the feed's own nor an
	// offset in range (runImageSearch's assertFeedOffsetCursor). FEED_GO_V1_IMAGES_ANSWER_CURSOR.
	V1ImagesCursor Kind = "v1-images-cursor"
	// V1ImagesUserNotFound: the 404 `/api/v1/images` answers on the legacy path for a `username` neither
	// the replica nor the primary has a user for (getAllImagesUncaptured), as handleEndpointError writes
	// it. Not decided by the request alone (both databases are read). FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS.
	V1ImagesUserNotFound Kind = "v1-images-user-not-found"
	// V1ImagesMetaRateLimited: the 429 `/api/v1/images` answers a `withMeta=true` request past its
	// `images-meta` window while generationDataRequiresLogin is on for the caller
	// (checkPublicApiRateLimit, sendRestRateLimited), with Retry-After (Answer.RetryAfter). Not decided
	// by the request alone: the window is the cache's count, and the body's `retryAt` is the clock's.
	// FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED.
	V1ImagesMetaRateLimited Kind = "v1-images-meta-rate-limited"
	// TRPCOrigin: the 401 a public tRPC procedure answers a request from an origin the app does not
	// accept (isAcceptableOrigin). FEED_GO_TRPC_ANSWER_ORIGIN.
	TRPCOrigin Kind = "trpc-origin"
	// GetAllInputPage: the tRPC BAD_REQUEST model.getAll answers an input naming `page` (its input
	// schema's `page: z.never()`), whose message is the ZodError's (Answer.TRPCMessage).
	// FEED_GO_GETALL_SERVE_INPUT_PAGE.
	GetAllInputPage Kind = "getall-input-page"
	// GetAllInputNull: the tRPC BAD_REQUEST model.getAll answers an input whose only schema issue is a
	// JSON null on a key that refuses it (Answer.TRPCMessage, the ZodError's). FEED_GO_GETALL_NULL_PARITY.
	GetAllInputNull Kind = "getall-input-null"
	// InfiniteNoInput: the 400 image.getInfinite answers a GET with no `input` (tRPC passes `undefined`
	// to getInfiniteImagesSchema, whose ZodError is the message). FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE.
	InfiniteNoInput Kind = "infinite-no-input"
	// TRPCMalformed: a public tRPC route's answer to a request the app certainly refuses whatever its
	// state (a malformed input envelope, an absent input, an input the schema refuses, a credentialed
	// caller from an origin the app does not accept), at the status and tRPC code the app answers it
	// with (Answer.Status, Answer.TRPCCode) and this service's own message (Answer.TRPCMessage): only
	// the message text differs from the app's (a malformed envelope is the app's 400 too, unless its
	// 403 or 429 comes first: DESIGN.md §6.3.1). FEED_GO_TRPC_ANSWER_MALFORMED.
	TRPCMalformed Kind = "trpc-malformed"
	// GallerySort: image.getImagesAsPostsInfinite's 400 to `sort: 'Random'` / `'Recently Added'` on the
	// feed path: getAllImagesIndex's answerWithoutFeed (`Sort "<sort>" is not supported`) where the
	// mapper reaches the sort (no earlier refusal), or on a version's first page getAllImages' own
	// refusal (`<sort> sort requires a collectionId`) in the pinned or sponsored fetch that runs first.
	// FEED_GO_GALLERY_ANSWER_UNMAPPED_SORTS.
	GallerySort Kind = "gallery-sort"
	// SearchProfanity: the 422 `/api/search/*` answers on the SFW site to a search its profanity check
	// refuses (src/pages/api/search/[...path].ts, after the rate limit). Not decided by the request
	// alone: the verdict reads the moderators' lists (internal/profanity), and only a `profane`
	// verdict carries it. FEED_GO_SEARCH_SERVE_PROFANITY.
	SearchProfanity Kind = "search-profanity"
	// SearchMethod: `/api/search/*` (MixedAuthEndpoint, ['POST']) to a method other than POST: the CORS
	// preflight's 200 to OPTIONS, the wrapper's 405 to anything else, both before the handler (and so
	// before its API policy and Cache-Control). FEED_GO_SEARCH_ANSWER_METHOD.
	SearchMethod Kind = "search-method"
	// SearchInvalid: `/api/search/*`'s refusal of a request after its rate limit and profanity check:
	// the 400 `invalid_search_request` to a body its zod schema refuses, the 404 `not_found` to a path
	// the catch-all receives but does not route, the 403 `index_not_accessible` to an index it does not
	// search, each in SiteSearchError's body with this service's message. FEED_GO_SEARCH_ANSWER_INVALID.
	SearchInvalid Kind = "search-invalid"
	// SearchUpstreamRejection: the search backend's 4xx (but 401 and 403), passed through by
	// `/api/search/*` at its status with the backend's error object (postToSearch).
	// FEED_GO_SEARCH_ANSWER_UPSTREAM_REJECTION.
	SearchUpstreamRejection Kind = "search-upstream-rejection"
	// SearchRateLimited: `/api/search/*`'s 429 past its rate limit (checkSiteSearchRateLimit), with
	// Retry-After (Answer.RetryAfter). Not decided by the request alone: the window is the cache's
	// count. FEED_GO_SEARCH_ANSWER_RATE_LIMITED.
	SearchRateLimited Kind = "search-rate-limited"
	// SearchBodyParser: Next's API body parser's refusal on `/api/search/*`, before the route runs
	// (api-utils parseBody, sendError): 413 `Body exceeded 1mb limit`, 400 `Invalid JSON`, as text.
	// FEED_GO_SEARCH_ANSWER_BODY_PARSER.
	SearchBodyParser Kind = "search-body-parser"
	// SearchBanned: MixedAuthEndpoint's 403 to a banned session on `/api/search/*` (getApiAuthSession,
	// whenBanned 'refuse'). FEED_GO_SEARCH_ANSWER_BANNED.
	SearchBanned Kind = "search-banned"
	// InfiniteFeedRefused: image.getInfinite's BAD_REQUEST to a feed query the mapper rejects
	// (answerWithoutFeed: `Sort "<sort>" is not supported`, a page past the deep offset, an unparsed
	// cursor), its own message. FEED_GO_INFINITE_ANSWER_FEED_REFUSED.
	InfiniteFeedRefused Kind = "infinite-feed-refused"
	// InfiniteUserNotFound: image.getInfinite's NOT_FOUND to a `username` neither the replica nor the
	// primary has a user for, on the feed path (getAllImagesIndex). Not decided by the request alone
	// (both databases are read). FEED_GO_INFINITE_SERVE_USERNAME_MISS.
	InfiniteUserNotFound Kind = "infinite-user-not-found"
	// GetAllUserNotFound: model.getAll's NOT_FOUND `User not found` to a creator name (`username ||
	// user`) neither the replica nor the primary has a user for (getModelsRaw). Not decided by the
	// request alone (both databases are read). FEED_GO_GETALL_SERVE_USERNAME_MISS.
	GetAllUserNotFound Kind = "getall-user-not-found"
	// GetAllPublishedBoundRefused: model.getAll's 500 INTERNAL_SERVER_ERROR to a published range whose
	// bound Postgres refuses as Node binds it (a gte in year 0, an lt in year 10000;
	// modelfeed.publishedBoundRefused), written client-safe as errorFormatter writes it. Not decided by
	// the request alone (an early empty page or a cursor's 400 answers first). No switch of its own: marked only with the published-range port on
	// (modelfeed.Ports.PublishedRange, FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE).
	GetAllPublishedBoundRefused Kind = "getall-published-bound-refused"
	// InfiniteInputSort: image.getInfinite's BAD_REQUEST to a `sort` outside ImageSort (the input
	// schema's refusal), this service's message. FEED_GO_INFINITE_ANSWER_INPUT_SORT.
	InfiniteInputSort Kind = "infinite-input-sort"
	// InfiniteInputNull: image.getInfinite's BAD_REQUEST to an input holding a JSON null its schema
	// refuses (every key but the coerced booleans; a level key only where nothing is capped), this
	// service's message. FEED_GO_INFINITE_NULL_PARITY.
	InfiniteInputNull Kind = "infinite-input-null"
	// InfiniteKeyScope: image.getInfinite's 403 FORBIDDEN to an API key that holds neither TokenScope.Full
	// nor MediaRead (enforceTokenScope, the procedure's `requiredScope`), the app's own message.
	// FEED_GO_INFINITE_SERVE_CREDENTIAL.
	InfiniteKeyScope Kind = "infinite-key-scope"
	// GetAllKeyScope: model.getAll's 403 FORBIDDEN to an API key that holds neither TokenScope.Full nor
	// ModelsRead (enforceTokenScope, the procedure's `requiredScope`), the app's own message.
	// FEED_GO_GETALL_SERVE_CREDENTIAL.
	GetAllKeyScope Kind = "getall-key-scope"
	// GenerationDataKeyScope: image.getGenerationData's 403 FORBIDDEN to an API key that holds neither
	// TokenScope.Full nor MediaRead (enforceTokenScope, the procedure's `requiredScope`), the app's own
	// message. FEED_GO_GENERATION_DATA_SERVE_API_KEY.
	GenerationDataKeyScope Kind = "generation-data-key-scope"
)

// The JSON bodies the REST handlers write with these answers (res.json over the literal object).
const (
	// PageLimitBody is both REST paging guards' 429 (src/pages/api/v1/models/index.ts and
	// src/pages/api/v1/images/index.ts: "Enforce new paging limit").
	PageLimitBody = `{"error":"You've requested too many pages, please use cursors instead"}`
	// QueryPageBody is `/api/v1/models`' 400 to a text query with `page`.
	QueryPageBody = `{"error":"Cannot use page param with query search. Use cursor-based pagination."}`
	// SearchOverloadedBody is `/api/v1/models`' 503 to a text query whose search failed transiently
	// (src/pages/api/v1/models/index.ts before civitai#11218: `{ error: 'Model search is temporarily
	// overloaded — please retry.' }`, written by res.json: the em dash as UTF-8, not escaped).
	SearchOverloadedBody = `{"error":"Model search is temporarily overloaded — please retry."}`
	// UnauthorizedBody is `/api/v1/models`' authedOnlyOptions 401.
	UnauthorizedBody = `{"error":"Unauthorized"}`
	// ServerErrorBody is handleEndpointError's genericized 500 (src/server/utils/endpoint-helpers.ts:
	// restErrorBody(REST_ERROR_CODE.INTERNAL_SERVER_ERROR, GENERIC_SERVER_ERROR_MESSAGE), the error
	// value defaulting to the message; src/server/utils/rest-error-envelope.ts).
	ServerErrorBody = `{"error":"An unexpected error occurred","message":"An unexpected error occurred","code":"INTERNAL_SERVER_ERROR"}`
	// MethodNotAllowedBody is MixedAuthEndpoint's 405 (src/server/utils/endpoint-helpers.ts).
	MethodNotAllowedBody = `{"error":"Method not allowed"}`
	// SearchRefusedBody is the site-search profanity refusal's 422 (src/pages/api/search/[...path].ts,
	// `code` SEARCH_REFUSED_CODE). Held to the real handler through
	// testdata/golden/site-search-refusal/refused.json.
	SearchRefusedBody = `{"message":"This search is not allowed.","code":"search_refused","type":"invalid_request"}`
	// SearchRateLimitedBody is the site-search route's 429 (src/pages/api/search/[...path].ts).
	SearchRateLimitedBody = `{"message":"Too many searches. Try again in a moment.","code":"too_many_requests","type":"invalid_request"}`
	// SearchNotFoundBody is the site-search route's 404 to a path it does not route (`route`'s
	// SiteSearchError(404, 'not_found', 'Not found')).
	SearchNotFoundBody = `{"message":"Not found","code":"not_found","type":"invalid_request"}`
	// SearchInvalidBody is the site-search route's 400 to a body its schema refuses, with this service's
	// message (Node's is the first zod issue's).
	SearchInvalidBody = `{"message":"Invalid search request: the body does not match the search schema","code":"invalid_search_request","type":"invalid_request"}`
	// SearchIndexBody is the site-search route's 403 to an index it does not search, with this service's
	// message (Node's names the index).
	SearchIndexBody = `{"message":"Index is not searchable","code":"index_not_accessible","type":"invalid_request"}`
	// BannedBody is getApiAuthSession's 403 to a banned session (BANNED_ACCOUNT_MESSAGE,
	// src/server/utils/errorHandling.ts).
	BannedBody = `{"error":"You cannot perform this action because your account has been banned"}`
	// BodyTooLargeText and InvalidJSONText are Next's body-parser refusals (sendError: `res.end(message)`).
	BodyTooLargeText = "Body exceeded 1mb limit"
	InvalidJSONText  = "Invalid JSON"
)

// Answer is the response, as the Node route writes it, less the headers every answer of that route
// carries (the writer adds those: server.writeFixedAnswer).
type Answer struct {
	Kind Kind
	// Status is the HTTP status.
	Status int
	// Body is the JSON text res.json writes (JSON.stringify's bytes); nil for a body-less answer (the
	// CORS preflight's `res.status(200).end()`).
	Body []byte
	// CacheControl is the Cache-Control the route ends with when it is not the endpoint wrapper's own
	// (a handler's, or the API policy's default an answer written before the wrapper's own write
	// keeps); "" = the wrapper's.
	CacheControl string
	// Preflight: the CORS preflight answer (addCorsHeaders' OPTIONS arm): Access-Control-Max-Age, and
	// no ETag (`end()` is not res.send, so Next computes none).
	Preflight bool
	// TRPCCode and TRPCMessage are a tRPC answer's error key (e.g. BAD_REQUEST) and message, for a kind
	// whose error the request decides (GetAllInputPage); the route writes the error envelope of them
	// at Status. Empty for every other kind.
	TRPCCode    string
	TRPCMessage string
	// BlockCORS: the request's Origin is on the block-app allow-list, so withBlockScope's setBlockCors
	// ran before the handler and the answer carries its Access-Control-Expose-Headers (an `[id]` answer).
	BlockCORS bool
	// RetryAfter is the Retry-After header the answer carries ("" = none): SearchRateLimited's and
	// V1ImagesMetaRateLimited's.
	RetryAfter string
	// Ports names the switches whose port this answer took, for their answered count (fixed strings,
	// safe as metric labels; nil = none counted): `/api/v1/images`' input ports (feed.V1InputPorts).
	Ports []string
}

// Error is a fallback (Fallback) whose Node answer is Answer.
type Error struct {
	Answer   Answer
	Fallback error
}

func (e *Error) Error() string { return e.Fallback.Error() }

// Unwrap is Fallback, so errors.As finds the *fallback.Error (its reason and safe detail) through it.
func (e *Error) Unwrap() error { return e.Fallback }

// Wrap marks fb with its Node answer a.
func Wrap(fb error, a Answer) error { return &Error{Answer: a, Fallback: fb} }

// WithBlockCORS marks the answer err carries, if any, as written to an allowed block-app origin
// (Answer.BlockCORS); err is returned either way.
func WithBlockCORS(err error) error {
	var e *Error
	if errors.As(err, &e) {
		e.Answer.BlockCORS = true
	}
	return err
}

// From returns the answer err carries, if any.
func From(err error) (Answer, bool) {
	var e *Error
	if errors.As(err, &e) {
		return e.Answer, true
	}
	return Answer{}, false
}
