# feed-go (apps/feed-go)

A Go port of the tRPC procedure `image.getImagesAsPostsInfinite` (the model / Model3D gallery feed)
and, in shadow only, of the tRPC procedures `image.getInfinite` (the flat image feed; also servable
behind `FEED_GO_SERVE_INFINITE`, default off) and `model.getAll` (the model browse feed; also servable
behind `FEED_GO_SERVE_MODEL_GETALL`, default off) and the public
REST endpoints `GET /api/v1/images` and `GET /api/v1/models` / `/api/v1/models/{id}` (the model ones
also servable behind `FEED_GO_SERVE_V1_MODELS`, the images one behind `FEED_GO_SERVE_V1_IMAGES`, both
default off), built to measure CPU per
request against the Node path on the same traffic. It answers the request shapes it has ported and
proxies everything else to the Node app unchanged. **Read
[DESIGN.md](DESIGN.md) first** — it covers scope, auth, wire format, routing, shadow comparison, the
measurement plan, the parity gaps and deploy prerequisites.

This is the repo's only Go module. It is not a pnpm workspace member and none of the Node suites or
scripts touch it; its CI is `.github/workflows/feed-go.yml`.

## Endpoints

| Listener                          | Path                                                   | Purpose                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `FEED_GO_ADDR` (`:8080`)          | `GET /api/trpc/image.getImagesAsPostsInfinite`         | the procedure; only listens when `FEED_GO_FALLBACK_URL` is set                                                                                  |
|                                   | `GET /api/trpc/model.getAll`                           | computed only with `FEED_GO_SERVE_MODEL_GETALL=true` (default off: proxied to the Node app as the `model-getall-off` fallback; DESIGN.md §15.8) |
|                                   | `GET /api/trpc/homeBlock.getHomeBlock`                 | computed only with `FEED_GO_SERVE_HOME_BLOCK=true` (default off: proxied to the Node app as the `home-block-off` fallback); answers only the shared cache entry's hit for an ungated, shared block, never writes the cache, and hands everything else back under its own reason (DESIGN.md §21); a user's own shared Collection block only with `FEED_GO_HOME_BLOCK_SERVE_USER_COLLECTIONS=true` (default off, §21.5); a `featureFlag` block is handed back for every viewer (`home-block-gated`) |
|                                   | `GET /api/trpc/placement.getRemixGalleryCardSummaries` | computed only with `FEED_GO_REMIX_GALLERY_SERVE_CARDS=true` (default off: proxied to the Node app as the `remix-gallery-cards-off` fallback); signed out and signed-in sessions (not moderators, API keys or banned sessions), the storylines flags read per viewer from Flipt; reads the replica and the shared caches, writes nothing (DESIGN.md §22) |
|                                   | `GET /api/trpc/placement.getRemixGalleryVisibility`     | computed only with `FEED_GO_REMIX_GALLERY_SERVE_VISIBILITY=true` (default off: proxied to the Node app as the `remix-gallery-visibility-off` fallback); the host's owner and a viewer with a pending submission are handed back, and an answer the gallery owner's cap tier changes unless `FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER=true` (DESIGN.md §25) |
|                                   | `GET /api/trpc/commentv3.getSection`                   | computed only with `FEED_GO_SERVE_COMMENT_SECTION=true` (default off: proxied to the Node app as the `comment-section-off` fallback); image and model sections for signed-in sessions (not moderators, API keys or banned sessions; the viewer's own section only with `FEED_GO_COMMENT_SECTION_SERVE_OWNER_VIEW=true`); reads the replica and the shared caches, writes nothing (DESIGN.md §24) |
|                                   | `GET /api/trpc/user.getCreator`                        | computed only with `FEED_GO_SERVE_USER_CREATOR=true` (default off: proxied to the Node app as the `user-creator-off` fallback); an id lookup by a signed-in session (not moderators, API keys or banned sessions), answered from the creator-card cache entry with the private Cache-Control; a username, a miss and every other entry state handed back; reads the cache cluster, writes nothing (DESIGN.md §26) |
|                                   | `GET /api/trpc/model.getActiveSales`                   | computed only with `FEED_GO_SERVE_ACTIVE_SALES=true` (default off: proxied to the Node app as the `active-sales-off` fallback); a signed-in session (not API keys or banned sessions), answered from the sale-window cache and, for its misses, the replica with Node's lookup statement; an id that is not a positive int4 and every entry this port does not read as Node does handed back; writes nothing (DESIGN.md §28) |
|                                   | `GET /api/trpc/storyline.getForPosts`                  | computed only with `FEED_GO_SERVE_STORYLINE_POSTS=true` (default off: proxied to the Node app as the `storyline-posts-off` fallback); a signed-in session (not moderators, API keys or banned sessions) with the `storylines` flag on; reads the replica with Node's statements and the viewer's hidden-preferences hash, writes nothing (DESIGN.md §29) |
|                                   | `GET /api/trpc/placement.getStickerPlacementsAndCounts` | computed only with `FEED_GO_SERVE_STICKER_PLACEMENTS=true` (default off: proxied to the Node app as the `sticker-placements-off` fallback); a signed-in session (not moderators, API keys or banned sessions), the listing read on the replica with Node's statement and the kept-off check from the cosmetic cache and the replica; an image id past int4 and every value this port does not read as Node does handed back; writes nothing (DESIGN.md §30) |
|                                   | `GET /api/trpc/tag.getVotableTags`                     | computed only with `FEED_GO_SERVE_VOTABLE_TAGS=true` (default off: proxied to the Node app as the `votable-tags-off` fallback); an image's tags for a signed-in session (not moderators, API keys or banned sessions): the image's visibility statement and owner block check, the image-tags cache and, for a miss, the replica with Node's lookup statement, the viewer's votes; the model type, a `take` and every entry this port does not read as Node does handed back; writes nothing (DESIGN.md §31) |
|                                   | `GET /api/trpc/user.getEngagedModelsByIds`             | computed only with `FEED_GO_SERVE_ENGAGED_MODELS=true` (default off: proxied to the Node app as the `engaged-models-off` fallback); a signed-in session (not API keys, banned or deleted sessions), answered from the replica with Node's two statements (the viewer's engagements and recommended reviews among the ids) with the private Cache-Control; an id that is not an int4 and an engagement type outside the enum handed back; writes nothing (DESIGN.md §33) |
|                                   | `GET /api/trpc/modelVersion.donationGoal`              | computed only with `FEED_GO_SERVE_DONATION_GOAL=true` (default off: proxied to the Node app as the `donation-goal-off` fallback); a signed-in session that neither owns the version's model nor moderates (not API keys or banned sessions), answered from the public donation-goal cache and, for its misses, the replica with the cache's own lookup statements; behind a goal, the paid-access entry, the goal owner's settings and membership entry; every shape this port does not read as Node does handed back under its own reason; writes nothing (DESIGN.md §34) |
|                                   | `GET /api/trpc/placement.getSpace`                     | computed only with `FEED_GO_SERVE_PLACEMENT_SPACE=true` (default off: proxied to the Node app as the `placement-space-off` fallback); a sticker space on an image, signed out and signed in (not API keys or banned sessions), while Flipt `placement-space-read-cache` is known off: the target, space rows and owner's subscriptions on the primary, the config, score and reserved count on the replica; every other surface or target, and every settings value this port does not write as Node does, handed back; writes nothing (DESIGN.md §32) |
|                                   | `GET /api/trpc/user.checkNotifications`                | computed only with `FEED_GO_SERVE_CHECK_NOTIFICATIONS=true` (default off: proxied to the Node app as the `check-notifications-off` fallback); a signed-in session (not moderators, API keys or banned sessions), the `mystery-box` and `user-menu-v2` flags read per viewer from Flipt: the unread counts from the notification service (`POST /notifications/count` only, its own timeout and retry) and the menu's box, prize, placement and review counts from the replica with Node's statements, each degraded to zero as Node degrades it; an event's box and every answer this port does not read as Node does handed back; writes nothing (DESIGN.md §35) |
|                                   | `GET /api/trpc/system.getLiveNow`, `GET /api/trpc/system.getSiteStatus`, `GET /api/trpc/bug.getLatest` | computed only with `FEED_GO_SERVE_LIVE_NOW=true` / `FEED_GO_SERVE_SITE_STATUS=true` / `FEED_GO_SERVE_BUG_LATEST=true` (each default off: proxied to the Node app as the `live-now-off` / `site-status-off` fallback); signed out and signed in (not API keys or banned sessions), one GET of the `live-now` / `site-status` cache key, the edge-cacheable Cache-Control Node sets; an unreadable status value handed back; writes nothing (DESIGN.md §39) |
|                                   | `GET /api/trpc/cosmetic.getSticker` | computed only with `FEED_GO_SERVE_STICKER_COSMETICS=true` (default off: proxied to the Node app as the `sticker-cosmetics-off` fallback); a signed-in session (not API keys or banned sessions), answered from the cosmetic cache only, every id the cache does not answer handed back with the whole call; the private Cache-Control; writes nothing (DESIGN.md §40) |
|                                   | `GET /api/trpc/chat.getUnreadCount`, `GET /api/trpc/announcement.getDismissedAnnouncements` | computed only with `FEED_GO_SERVE_CHAT_UNREAD_COUNT=true` / `FEED_GO_SERVE_DISMISSED_ANNOUNCEMENTS=true` (each default off: proxied to the Node app as the `chat-unread-count-off` / `dismissed-announcements-off` fallback); a signed-in session (not API keys, banned or deleted sessions; signed out is handed back, Node's 401), the viewer's statements on the replica on every call, Node's exact statement text; the private Cache-Control; writes nothing (DESIGN.md §41) |
|                                   | `GET /api/trpc/placement.getFreeStanding`, `GET /api/trpc/user.getSearchHydration` | computed only with `FEED_GO_SERVE_FREE_STANDING=true` / `FEED_GO_SERVE_SEARCH_HYDRATION=true` (each default off: proxied to the Node app as the `free-standing-off` / `search-hydration-off` fallback); getFreeStanding for a signed-in session (not API keys, banned or deleted sessions) on a sticker or remix-gallery surface, Node's count statements on the replica, the private Cache-Control; getSearchHydration for a signed-in session (signed out handed back), from the profile-pictures cache only, a miss handed back, the private Cache-Control; writes nothing (DESIGN.md §42) |
|                                   | `GET /api/trpc/announcement.getFollowedAnnouncements`, `GET /api/trpc/image.getContestCollectionDetails` | computed only with `FEED_GO_SERVE_FOLLOWED_ANNOUNCEMENTS=true` / `FEED_GO_SERVE_CONTEST_DETAILS=true` (each default off: proxied to the Node app as the `followed-announcements-off` / `contest-details-off` fallback); the empty answer only, every other request handed back; a signed-in session (not API keys or banned sessions; signed out handed back); getFollowedAnnouncements also not moderators or deleted sessions, its `creator-announcements` flag read per viewer from Flipt, one replica statement (a live, feedable announcement by a followed author in the request's domain) whose `false` is `{ items: [], nextCursor: undefined }`; getContestCollectionDetails sends Node's contest-entries statement on the replica, no row is `{ collectionItems: [], post: null }`; the private Cache-Control; writes nothing (DESIGN.md §44) |
|                                   | `GET /api/trpc/entityCollaborator.get`, `GET /api/trpc/auction.getAll` | computed only with `FEED_GO_SERVE_ENTITY_COLLABORATORS=true` / `FEED_GO_SERVE_AUCTIONS=true` (each default off: proxied to the Node app as the `entity-collaborators-off` / `auctions-off` fallback); a signed-in session (not API keys or banned sessions; signed out handed back); entityCollaborator.get answers `[]` for a non-post and for a post with no collaborator row (Node's statement on the replica), a post with collaborators handed back; auction.getAll answers the fresh fetchThroughCache entry only, a missing or stale one handed back; the private Cache-Control; writes nothing (DESIGN.md §43) |
|                                   | `GET /api/trpc/image.getGenerationData`                | computed only with `FEED_GO_SERVE_GENERATION_DATA=true` (default off: proxied to the Node app as the `generation-data-off` fallback); an image's generation data for a signed-in session (not moderators or banned sessions; API keys and OAuth tokens decided as the app decides them only with `FEED_GO_GENERATION_DATA_SERVE_API_KEY=true` / `FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY=true`, default off, DESIGN.md §36.5): the image's visibility statement and owner block check, the image-resources cache, the generation fields and the model faces with Node's statements; on-site generations (served instead with `displayKeys` left out, for the browser to compute, with `FEED_GO_GENERATION_DATA_ON_SITE=true`, default off, DESIGN.md §36.7), ComfyUI meta (served instead with `FEED_GO_GENERATION_DATA_COMFY=true`, default off), an external source, recorded source images, songs, an image whose media a block withholds, one rated outside the domain cap (answered as Node answers it instead with `FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED=true`, default off), a resources-cache miss (looked up on the replica instead with `FEED_GO_GENERATION_DATA_RESOURCES_LOOKUP=true`, default off) and every meta value this port does not read as Node does handed back; writes nothing (DESIGN.md §36) |
|                                   | `GET /api/trpc/model.getAssociatedResourcesCardData`   | computed only with `FEED_GO_SERVE_ASSOCIATED=true` (default off: proxied to the Node app as the `model-associated-off` fallback; the shadow compares it either way); a model page's Suggested Resources cards, signed out only (a request with a session is the `model-associated-signed-in` hand-back unless `FEED_GO_SERVE_ASSOCIATED_SIGNED_IN=true`, default off; never API keys, banned sessions or verified crawlers): the source's visibility, the associations, model.getAll's page query and hydration, the versions' images, metric privacy and canGenerate (a Wildcards card's from the `wildcards` flag, read per viewer from Flipt, and its visible System wildcard set); an article card, a sponsored run and every case DESIGN.md §17.2 lists handed back; writes nothing (DESIGN.md §17) |
|                                   | `GET /api/trpc/model.getResourceSelect`                | computed only with `FEED_GO_RESOURCE_SELECT_SERVE=true` (default off: proxied to the Node app as the `resource-select-off` fallback); the `all`, `official` and `mine` tabs and lookups, signed out and signed in, the search call Node makes; the pinned first page served only with `FEED_GO_RESOURCE_SELECT_SERVE_OFFICIAL_PIN=true` (default off), from Node's 60 s record cache; the featured tab and the other recent tabs handed back (DESIGN.md §23) |
|                                   | `GET /api/trpc/image.getInfinite`                      | computed only with `FEED_GO_SERVE_INFINITE=true` (default off: proxied to the Node app as the `infinite-off` fallback; DESIGN.md §14.8); a collection's Random sort only with `FEED_GO_INFINITE_SERVE_SORT_RANDOM=true` too (default off, §14.9) |
|                                   | `GET /api/v1/models`, `GET /api/v1/models/{id}`        | mounted only with `FEED_GO_V1_FALLBACK_URL`; computed only with `FEED_GO_SERVE_V1_MODELS=true` (default off: proxied as `v1-models-off`; §16.8) |
|                                   | `GET /api/v1/model-versions/{id}`                      | mounted only with `FEED_GO_V1_FALLBACK_URL`; computed only with `FEED_GO_SERVE_V1_MODEL_VERSIONS=true` (default off: proxied as `v1-model-versions-off`); a signed-out caller (no API credential, no session cookie, no `etag` query) outside a restricted region (with `FEED_GO_V1_MODEL_VERSIONS_SERVE_REGION_ETAG=true` also a restricted region, an `etag` query with its `X-Expires` read on the primary, and every conditional request), or with `FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL=true` any caller (key, `?token=`, session) with its owner/moderator visibility (`FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD=true`: the wrapper's preflight and 405 too), from the handler's statement and its reads on the replica and caches; every other shape handed back under its own reason; not replayed for parity (its Node implementation is deleted, DESIGN.md §20.8: `FEED_GO_SERVE_PARITY_ENDPOINT_RATES` must not name it, and `FEED_GO_V1_MODEL_VERSIONS_PARITY_KEYS` does nothing); a cache miss it computes is written back only as `FEED_GO_CACHE_WRITEBACK` says (DESIGN.md §37) |
|                                   | `GET /api/v1/images`                                   | mounted only with `FEED_GO_V1_IMAGES_FALLBACK_URL`, its one fallback upstream; computed only with `FEED_GO_SERVE_V1_IMAGES=true` (default off: proxied as `v1-images-off`; §13.8); an `imageId` only with `FEED_GO_V1_IMAGES_SERVE_IMAGE_ID=true` too, a `modelId` without a version only with `FEED_GO_V1_IMAGES_SERVE_MODEL_ONLY=true` too, `tags` / `baseModels` / `withTags=true` only with `FEED_GO_V1_IMAGES_SERVE_TAGS` / `FEED_GO_V1_IMAGES_SERVE_BASE_MODELS` / `FEED_GO_V1_IMAGES_SERVE_WITH_TAGS=true` too (§13.2.2) (each default off, §13.2.1; the model one reads its page per version of the model, so its cost is the page's, §13.2.1 Cost); a query key outside the schema is the `input-unknown-key` fallback unless `FEED_GO_V1_IMAGES_IGNORE_UNKNOWN_KEYS=true` (default off: then ignored and kept in `nextPage`, v1-models' policy, §5.1); a repeated `tags` / `ids` / `baseModels` only with `FEED_GO_V1_IMAGES_SERVE_REPEATED_FILTERS=true`, `sort=Random` / `Recently Added` handed to the feed mapper only with `FEED_GO_V1_IMAGES_SERVE_UNMAPPED_SORTS=true`, `sort=Hot` answered as Most Reactions only with `FEED_GO_V1_IMAGES_SERVE_HOT_AS_REACTIONS=true` and the app's `imageHotSort` flag read off for the caller (on: `v1-sort`; unread: `v1-sort-hot-flag`; DESIGN.md §13.2.3), and the schema's and the cursor's 400s only with `FEED_GO_V1_IMAGES_ANSWER_REPEATED_KEY` / `_INPUT_BOOL` / `_SORT` / `_BASE_MODELS` / `_CURSOR=true` (each default off, DESIGN.md §6.3) |
| `FEED_GO_INTERNAL_ADDR` (`:9090`) | `GET /healthz`                                         | liveness (200 while the process runs, draining included)                                                                                        |
|                                   | `GET /readyz`                                          | readiness: 503 from SIGTERM on, for `FEED_GO_SHUTDOWN_DELAY_MS` (default 10 s) before the listeners close (DESIGN.md §6.1 Shutdown)           |
|                                   | `GET /metrics`                                         | Prometheus (`feed_go_*`, Go runtime, process CPU)                                                                                               |
|                                   | `POST /internal/shadow/image.getImagesAsPostsInfinite` | not mounted: Node's implementation is deleted (DESIGN.md §20.1); was the shadow comparison (DESIGN.md §7) |
|                                   | `POST /internal/shadow/api/v1/images`                  | not mounted: Node's implementation is deleted (DESIGN.md §20.5); was the shadow comparison of the REST images endpoint, body and response headers (DESIGN.md §13) |
|                                   | `POST /internal/shadow/image.getInfinite`              | shadow comparison of `image.getInfinite` (DESIGN.md §14); a sample with `"source": "ssr"` (a page prefetch) is counted in the `feed_go_ssr_shadow_*` families instead (§14.12) |
|                                   | `POST /internal/serve/image.getInfinite`               | SSR serve: a page prefetch (the shadow sample's body) answered with the superjson envelope, or handed back with its reason; no switch here, the Node app's flag gates it: `FEED_GO_SERVE_INFINITE` off does not stop it (DESIGN.md §14.12) |
|                                   | `POST /internal/serve/user.getCreator`                 | SSR serve: the model page's creator-card prefetch, signed-out pages included, answered from the creator-card entry with the superjson envelope, or handed back with its reason; computed only with `FEED_GO_USER_CREATOR_SERVE_SSR=true` (default off: `user-creator-ssr-off`), and the Node app's flag gates it too (DESIGN.md §26.5) |
|                                   | `POST /internal/serve/hiddenPreferences.getHidden`     | SSR serve: the pages' hidden-preferences prefetch (signed out and in), answered from the viewer's hidden-preferences hash and the moderated-tags entry, or handed back with its reason; computed only with `FEED_GO_HIDDEN_PREFS_SERVE_SSR=true` (default off: `hidden-prefs-ssr-off`), and the Node app's flag gates it too; a missing hash field is read from the database only with `FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS=true` (default off: `hidden-prefs-field-miss`) (DESIGN.md §27) |
|                                   | `POST /internal/serve/image.getGenerationData`         | SSR serve: the image page's generation-data prefetch for a signed-in session (not moderators, API keys or banned sessions) whose page names it as its viewer, computed as the public route computes it, or handed back with its reason; computed only with `FEED_GO_GENERATION_DATA_SERVE_SSR=true` (default off: `generation-data-ssr-off`), and no longer called by the Node app, whose generation-data SSR prefetch was removed (DESIGN.md §36.6) |
|                                   | `POST /internal/shadow/model.getAll`                   | not mounted: Node's implementation is deleted (DESIGN.md §20.2); was the shadow comparison of `model.getAll` (DESIGN.md §15)                                                                                             |
|                                   | `POST /internal/shadow/api/v1/models`, `…/models/id`   | not mounted: the shadow comparison of the REST model endpoints (DESIGN.md §16) has no Node answer to post, the Node implementation of the list (§20.6) and of `[id]` (§20.7) being deleted                                                        |
|                                   | `GET /debug/pprof/…`                                   | `net/http/pprof`, only with `FEED_GO_PPROF=true` (default off; DESIGN.md §10.2)                                                                 |
|                                   | `GET /debug/heapdump/latest[/goroutine]`               | the heap-threshold dump's last heap (or goroutine) profile, only with `FEED_GO_HEAP_DUMP=true` (default off; 404 until a dump; "Heap-threshold dump" below, DESIGN.md §10.2) |

A public route named in `FEED_GO_HANDBACK_OFF` (comma-separated endpoint labels: `as-posts`,
`model-getall`, `infinite`, `v1-images`, `v1-models`, `v1-models-id`, `site-search`; default empty; set
only once that route's Node implementation is deleted), or one request carrying `X-Feed-Go-No-Handback`,
never hands back: a request it does not compute is answered here with an explicit 503 (the tRPC error
envelope, or a REST JSON body) carrying `X-Feed-Go-Served: go` and the reason in
`X-Feed-Go-Handback-Reason`; the fallback is counted as before (DESIGN.md §20). A listed route still
needs its `FEED_GO_*_FALLBACK_URL` set (startup refuses it otherwise): the URL decides that the route
is mounted, and it is still dialled for the routes the Node app keeps under that prefix
(`/api/search/token`, `/api/v1/models/com-face`), so it must point at the live Node app.

A request from a blocked region (`REGION_BLOCK_CONFIG`) is handed to the Node app, which answers its
451, unless `FEED_GO_ANSWER_REGION_BLOCKED=true` (default off): then every public route writes that
same 451 here (outcome `region_blocked`; DESIGN.md §6.2). Likewise an `image.getInfinite` request
whose feed-service call failed is handed back (`feed-unavailable` / `feed-status`), unless
`FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE=true` (default off): then the route writes the app's own 503
here for the requests the app answers with it whatever `feed-service-degrade` says, a signed-in viewer
or a paged query (outcome `feed_unavailable`; DESIGN.md §14.11), after one retry of the feed call,
the second call the app would have made after a hand-back (`feed_go_feed_retry_total`). When the
request budget leaves no time for that retry, the request is still handed back (`handed_back`) unless
`FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME=true` too (default off): then a short second call
is made first with the time left, when at least 500 ms is (`short_recovered`), and a failure of it is
handed back as before (`short_handed_back`; DESIGN.md §14.11). On the gallery route a feed page
whose ids the replica hydrates none of is the `feed-hydrate-empty` fallback unless
`FEED_GO_AS_POSTS_FEED_HYDRATE_RETRY=true` (default off): then the same replica is read once more after
a 150 ms pause, and a second empty read is the empty page with the feed's cursor Node answers after its
own rescue read (`feed_go_feed_hydrate_retry_total`: `rescued`, `still_empty`, `error`). With
`FEED_GO_V1_IMAGES_SERVE_CRAWLERS=true` (default off) `GET /api/v1/images` makes the decision described
next, where it changes only the private Cache-Control (DESIGN.md §6.2). With
`FEED_GO_SERVE_CRAWLERS=true` (default off) the three tRPC feed routes decide a crawler user agent's
verified-crawler header as the app does (the user agent, the client address, the crawlers' published
ranges) and compute a verified crawler's answer, instead of handing it to the app
(`crawler-user-agent`); a crawler request only the app reads exactly falls back as
`crawler-unreadable` (DESIGN.md §6.2). With
`FEED_GO_NODE_TIMEOUT_PARITY=true` (default off) the two routes time out as the app's procedures do:
`image.getInfinite` makes the app's one 5 s feed call and answers its failure with the 503, never
retried or handed back for time, and `image.getInfinite` and `model.getAll` compute under a 90 s
budget instead of the request budget (DESIGN.md §14.11); with
`FEED_GO_V1_NODE_TIMEOUT_PARITY=true` (default off) the `GET /api/v1/models` list and
`GET /api/v1/images` compute under that 90 s budget too, as the app's handlers have no request
deadline (DESIGN.md §14.11). An
`image.getImagesAsPostsInfinite` page whose stats another process is still computing falls back
(`metrics-miss-failed`) after the 500 ms lock wait, unless `FEED_GO_AS_POSTS_METRICS_FULL_WAIT=true`
(default off): then it waits to the app's own 3 s budget and answers as the app does, an image whose
stats never landed `statsUnknown` (`feed_go_metrics_full_wait_total`; at most
`FEED_GO_METRICS_FULL_WAIT_MAX` such waits per pod, default 4; DESIGN.md §3.1). Likewise,
a response the app gives on the request alone (a 405 or CORS preflight on the REST routes, their 401
and paging 429s, the images route's refused-feed 400, the tRPC routes' origin 401) can be written here,
each behind its own default-off switch (`FEED_GO_V1_MODELS_ANSWER_METHOD`,
`FEED_GO_V1_MODELS_ID_SERVE_METHODS`, `FEED_GO_V1_IMAGES_SERVE_METHODS`,
`FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY`, `FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT`,
`FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT`, `FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED`,
`FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED` (the `withMeta=true` images-meta 429),
`FEED_GO_V1_IMAGES_SERVE_OTHER_METHODS` (a bodyless PUT, PATCH or DELETE as a GET), the images route's
schema 400s per kind of issue (`FEED_GO_V1_IMAGES_ANSWER_INPUT_NUMBER`, `_INPUT_USERNAME`,
`_INPUT_PERIOD`, `_INPUT_TYPE`, `_INPUT_IDS`, `_TAGS`, `_DATE_CURSOR` for a cursor in the Date
spelling, and `_INPUT_FRACTION` / `_INPUT_SPELLING`, which widen the number and ids answers to a
decimal fraction and to Infinity, an exponent or a 0x / 0o / 0b literal, and `_INPUT_ROUTING`, which
lets a query that also takes a routing check (a `userId` / `imageId` reading as 0, NaN included)
carry the 400;
`feed_go_v1_images_input_port_total`),
`FEED_GO_TRPC_ANSWER_ORIGIN`, and image.getInfinite's 400 to a GET with no input,
`FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE`; outcome `fixed_answer`; DESIGN.md §6.3), image.getInfinite's
tRPC batch of one call computed as that call and, served, written as the app writes a batch (anything
else about it handed back as it came), `FEED_GO_INFINITE_SERVE_BATCH` (default off: the `input-envelope`
fallback; DESIGN.md §14.13), a tRPC batch of several batch-served procedures (`/api/trpc/<p1>,<p2>`)
served when every call in it is, else handed back whole (`batch-partial`), `FEED_GO_SERVE_TRPC_BATCH`
(default off: `trpc-batch-off`; DESIGN.md §38), and the tRPC routes'
answer to a request the app certainly refuses, `FEED_GO_TRPC_ANSWER_MALFORMED` (the app's status and
code, this service's message; a malformed envelope 400, as the app; DESIGN.md §6.3.1).
`FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED` (default off) hands back, on every tRPC route, an input whose
nested superjson `undefined` annotation lies over a value that is not null (the `input-envelope`
fallback); off, a nested annotation is not applied and the value is read as it is
(DESIGN.md §6.3.1).
`FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS` (default off; needs the primary open) reads a
`GET /api/v1/images` `username` the replica misses on the primary, as Node reads dbWrite next: a user
there is the creator scope, none is the feed path's empty page and the legacy path's 404 `User not
found`, instead of the `v1-username-miss` hand-back (DESIGN.md §6.3; `feed_go_v1_images_username_miss_total`).

Every answer on the public routes carries `X-Feed-Go-Served`: `go` when this service computed it
(or answered the error itself), `node` when it was proxied to the Node app, including the proxy's own 502. The browser's shadow compare (`src/utils/faro/shadowCompare.ts`) reads it, so a proxied answer,
which is Node's own bytes, is never counted as Go matching Node. Same-origin, so no CORS
`Access-Control-Expose-Headers` is needed for the browser to read it.

Answers are superjson unless `TRPC_WRITE_DEVALUE=true` (the Node app's own switch, read the same way):
then an answer this service computes for a web bundle new enough to read devalue, and not
edge-cacheable, is devalue, byte for byte the body the Node app writes (DESIGN.md §5.2). Proxied
answers and shadow comparisons are unchanged either way.

## Run locally

**It just works with `pnpm dev`.** The root `dev` script (`scripts/dev-feed-go/launcher.mjs`) starts
`next dev` and, next to it, feed-go at the version pinned in `package.json`: the release binary for
your platform (linux/darwin, amd64/arm64), downloaded once from the `feed-go-v<x.y.z>` GitHub Release
into `node_modules/.cache/feed-go/` and checked against that release's `SHA256SUMS` (a mismatch is
refused, never run), or, when no binary can be had and Go is installed, a `go build` of this directory.
feed-go gets only the variables it reads from the app's own `.env` chain (database replica, both
Redis URLs, the auth hub's issuer and JWKS, the domain and region settings and any `FEED_GO_*` you
set), loopback listeners on free ports, and the local Next as its fallback. Next's
`/api/trpc-go/<procedure>` rewrite then points at a loopback proxy that hands each request to feed-go
while its `/healthz` answers (re-checked for as long as it runs, so a recovered feed-go is used
again), and to Next's own `/api/trpc/<procedure>` otherwise; a GET feed-go answers with a 5xx is
re-sent to Next too. So with feed-go missing, broken or exited the app behaves exactly as it did
without it. In dev the launcher also
switches the client's Go-transport flags on (`FLIPT_LOCAL_OVERRIDES` gets
`feed-go-transport=on,feed-go-transport-model-getall=on` unless you name either key yourself), so a
signed-in gallery feed actually reaches feed-go. It also turns on feed-go's `model.getAll` (the
`MODEL_FEED_VARS` in `scripts/dev-feed-go/lib.mjs`, production's switches less the ones that need a
primary pool or API-key auth), because Node no longer computes it: without them every model listing
answers 503. A `FEED_GO_*` you set yourself still wins. Two shapes are handed back and fail all the
same: a text `query` (the search backend) and the signed-in Hot sort (a Flipt flag). feed-go is
read-only here (write-back off) and answers nothing else it has not ported, so what you see is still
Node's answer for everything else.

`FEED_GO_LOCAL` (real env or `.env`) picks the mode: unset or `auto` (release binary, else
`go build`), `source` (always build this directory: use it when changing the Go code), or `off`
(`next dev` alone, today's behaviour; a `FEED_GO_LOCAL_URL` you set yourself, e.g. to a feed-go in
Docker, is then left in place). If Next's port (`-p`, `PORT`, else 3000) is already taken, feed-go
is skipped for that run, since Next would move to another port.

Troubleshooting: every launcher line starts with `[feed-go]`.

| Line                                            | Meaning                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `… ready; /api/trpc-go → feed-go`               | serving                                                                                                                                       |
| `download of feed-go-v<x.y.z> failed: HTTP 404` | no release binaries for that tag yet (a maintainer runs the `feed-go release binaries` workflow on it); install Go or set `FEED_GO_LOCAL=off` |
| `checksum mismatch …; refusing to run it`       | the download does not match `SHA256SUMS`; nothing was written. Retry; if it persists, report it                                               |
| `not started: port <n> is in use …`             | something already listens on Next's port; free it or pass `-p <port>` (or use the dev-server daemon, which picks a free one)                  |
| `not started: the app env has no …`             | the named variables are missing from your `.env` (values are never printed)                                                                   |
| `unhealthy; … until it recovers`                | `/api/trpc-go` is served by Next until `/healthz` answers again                                                                               |
| `exited (…)`                                    | feed-go stopped; `/api/trpc-go` is served by Next until `pnpm dev` restarts                                                                   |
| `answered 5xx; re-sent to Next`                 | feed-go failed one request; Next answered it                                                                                                  |

You are editing Node's `image.getImagesAsPostsInfinite` and see no change while signed in? That
request is answered by feed-go: run with `FEED_GO_LOCAL=off`, or set
`FLIPT_LOCAL_OVERRIDES=feed-go-transport=off`.

To run it by hand instead (needs Go, the version in `go.mod`, a Postgres with the app schema, a Redis
for the cache and one for the system keys, and the auth hub's JWKS), copy `.env.example`, fill it in,
then:

```bash
cd apps/feed-go
set -a; . ./.env; set +a
go run ./cmd/feed-go
```

Tests run in CI (`feed-go vet + test + build`). Unit tests sit next to the code and need no services
(`internal/testkit` holds the in-memory Redis and `pgx.Rows` fakes); the golden tests compare whole
answers with Node's for fixed inputs (`testdata/golden/`). The integration tier carries the
`integration` build tag and runs only in CI, against a real Redis Cluster and Postgres
(`testdata/integration/schema.sql`); under the tag a missing `FEED_GO_TEST_REDIS_CLUSTER` /
`FEED_GO_TEST_PG_URL` fails the run.

## Config

See `.env.example`. Variable names match the main app's where the value is the same thing. The
`FEED_GO_*` flag mirrors default to ON (`FEED_GO_FRAME_CACHE_NEGATIVE` and `FEED_GO_PRIORITIZED_VERSION_CACHE` to off); set each to its Flipt flag's real value (DESIGN.md §8).
The per-entity cache misses of DESIGN.md §3.1 (and model.getAll's official-models entry, §15.2.2)
are computed with the Node lookup's own query (`FEED_GO_COMPUTE_MISSES`, default on) and written back only for the
caches `FEED_GO_CACHE_WRITEBACK` lists (default none), e.g. `FEED_GO_CACHE_WRITEBACK=metrics,tag-ids`; the names
are the `cache` labels of `feed_go_cache_miss_total` (`user-cosmetics`, `image-frames`, `event-decorations`,
`tag-ids`, `model-frames`, `model-decorations`, `version-images`, `model-data`, `model-tags`,
`official-models`, `metrics`, `creator-memberships`, `gallery-settings`), and an unknown name, the old `true`/`false` included, fails startup. Listing a frame, decoration, `version-images`,
`model-data` or `gallery-settings` cache also needs `DATABASE_URL`, the primary. Each write is counted in
`feed_go_cache_writes_total{cache,result}` (`written` | `nx_lost` | `error`; not per endpoint), and
`FEED_GO_CACHE_WRITE_LOG_PER_MIN` (default 0) logs each written key, rate-limited, never its value
(DESIGN.md §3.1). `FEED_GO_IMAGE_INDEX_FEED` (on by default, as in production) also needs
`FEED_SERVICE_URL`, the image feed service the Node app reads its pages from; without it every request
falls back (`index-feed-unconfigured`). `FEED_GO_INFINITE_SERVE_GALLERY_SETTINGS_MISS` and
`FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS` (each default off) answer an `image.getInfinite` /
`GET /api/v1/images` gallery-settings miss from the model's row (its hold only, lag-aware; DESIGN.md
§14.10) instead of the `gallery-settings-miss` fallback; the computed misses are counted as
`feed_go_cache_miss_total{cache="gallery-hold"}`. With `gallery-settings` in `FEED_GO_CACHE_WRITEBACK`
the miss is instead rebuilt in full and written back as Node writes it (counted under
`cache="gallery-settings"`), so the next read of that model is a hit. The v1 switch requires that
write-back (startup fails without it): Node's fallback writes the key, so serving without writing it
would leave it cold for every other reader. The public `/api/v1/models` routes hand their fallbacks to
`FEED_GO_V1_FALLBACK_URL`, the Node app that serves `/api/v1` (a different upstream from
`FEED_GO_FALLBACK_URL`'s; deployment config, not set here); `FEED_GO_SERVE_V1_MODELS=true` without it
fails startup. The kill is the switch: off, every request there is proxied (DESIGN.md §16.8). Both
routes hand every API credential to the Node app (`bearer-token`); `GET /api/v1/models/{id}` stops
doing so with `FEED_GO_V1_BEARER_AUTH` on (default off; needs `FEED_GO_BEARER_AUTH`): a credential
Node answers with the body any caller gets is computed here, and every other one falls back with
its own reason (DESIGN.md §16.10). The public list does so with `FEED_GO_V1_MODELS_SERVE_CREDENTIAL`
on (default off; needs `FEED_GO_BEARER_AUTH` and `FEED_GO_SERVE_V1_MODELS`): a key Node searches for
signed out is answered here, and a full-scope key, a principal-cache miss and every other shape fall
back with its own reason (DESIGN.md §16.12). A list session cookie is handed back
(`v1-models-session-cookie`) unless `FEED_GO_V1_MODELS_SERVE_SESSION_ANON` is on (default off; needs
`FEED_GO_SERVE_V1_MODELS`): then a cookie that resolves to nobody is answered here with the signed-out
body, and a user (`v1-models-session`) or a banned user (`v1-models-session-banned`) is handed back
(DESIGN.md §16.13; `feed_go_v1_models_list_session_total` splits them). With
`FEED_GO_V1_MODELS_SERVE_SIGNED_IN` on as well (default off; needs `FEED_GO_SERVE_V1_MODELS` and
`FEED_GO_V1_MODELS_SERVE_SESSION_ANON` or `FEED_GO_V1_MODELS_SERVE_CREDENTIAL`), a session user and a
full-scope personal key's user are answered here as the viewer; a moderator, an own list, a `username`
filter that may name the viewer and file preferences not read here are handed back under their own
`v1-models-signed-in-*` reasons (DESIGN.md §16.14). `FEED_GO_V1_MODELS_SERVE_OWN_USERNAME` (default off;
needs `FEED_GO_V1_MODELS_SERVE_SIGNED_IN`) answers a viewer whose `username` filter is their own, with
the addons' tag exclusions left out as Node leaves them out, instead of handing it back
(`v1-models-signed-in-own-username`). `FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER` and `_SERVE_KEY_NONE`
(default off) answer a list bearer that stands for no session, and a credential with no token, as the
app does (DESIGN.md §16.12); `FEED_GO_V1_MODELS_SERVE_TAG_UNICODE` makes the `tag` filter's blocked-name
test with JS's lowercasing. `FEED_GO_V1_MODELS_SERVE_OAUTH_KEY` (default
off; needs `FEED_GO_V1_MODELS_SERVE_CREDENTIAL` and `FEED_GO_BEARER_KEY_MISS_FILL`) answers a list key
the app never caches (an OAuth client's key, an `Access` token) with the signed-out body, its row read
from the primary as the app reads it, instead of handing it back `bearer-key-uncacheable` (DESIGN.md
§16.12, "OAuth keys"; class `uncacheable`). `FEED_GO_V1_MODELS_SERVE_OWN_LIST` (default off; needs
`FEED_GO_V1_MODELS_SERVE_SIGNED_IN` and the app's `REST_SCOPE_ENFORCE` set) answers the caller's own
`hidden`, `followed` and `favorites` lists for a session, a full-scope key and a scoped key, the scoped
key's 401 following `REST_SCOPE_ENFORCE` as the app's does; a favorites request whose bookmark
collection the app would create first is handed back `v1-models-own-list-favorites-missing`
(DESIGN.md §16.16; `feed_go_v1_models_own_list_total`, whose `reason` label names each hand-back's
fallback reason). `FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT` (default off; needs
`FEED_GO_V1_MODELS_SERVE_OWN_LIST` and `FEED_GO_V1_MODELS_ANSWER_SORT_RECENTLY_ADDED`) also answers a
favorites list sorted Recently Added (the CollectionItem join, ordered and paged by the item id) instead
of handing it back `v1-models-own-list-favorites-recently-added`. `FEED_GO_V1_MODELS_ANSWER_MALFORMED` and
`FEED_GO_V1_MODELS_ANSWER_CURSOR` (default off) answer a list query the schema certainly refuses, and a
cursor parseCursor certainly refuses, with the app's own 400 body, byte for byte, instead of handing
them back (DESIGN.md §16.3). `FEED_GO_V1_MODELS_SERVE_FILTERS`,
`_SERVE_AVAILABILITY` and `_SERVE_USER` (default off) compute the list's `hidePaid`, `onSale`,
`checkpointType`, `fileFormats`, `modelVersionIds`, `rating`, `availability` and `user` filters as the app
computes them instead of handing them back (DESIGN.md §16.3). `FEED_GO_V1_MODELS_SERVE_TAGNAME` (default
off) reads the list's `tagname` as the app does (a present `tagname` replaces `tag`) instead of handing it
back. `FEED_GO_V1_MODELS_SERVE_PRICE` and `_SERVE_DOWNLOADABLE` (default off) compute the list's price range
(`priceMin` / `priceMax`) and `downloadable` filters as the app computes them, and
`FEED_GO_V1_MODELS_SERVE_DESCRIPTION_OWNER` (default off) answers a signed-in viewer's page holding their own
model with the owner view of its description, instead of handing each back (DESIGN.md §16.3, §16.14).
`FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY`, `_SERVE_FOLLOWED_SIGNED_OUT` and `_SERVE_FROM_PLATFORM` (default
off) read a lone empty `baseModels` as no filter, answer `followed` from a caller with no user as the
signed-out search, and compute `fromPlatform`, as the app does (DESIGN.md §16.3).
`FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION` (default off) answers an own list named by a credential
that stands for no session as the app's handler does with no user (DESIGN.md §16.16).
`FEED_GO_V1_MODELS_SERVE_FAVORITES_MISSING`, `_ANSWER_SEARCH_BUSY` and `_ANSWER_MALFORMED_KEY` (default off)
answer three hand-backs left after the list's Node deletion as the deleted handler did: a `favorites` list
whose bookmark collections do not exist yet (without the app's write), a text query the search guard
refused (the app's transient-search 503), and a header bearer still holding a tab or non-ASCII byte once JS-trimmed (an unknown key)
(DESIGN.md §16.16).
`FEED_GO_V1_MODELS_SERVE_IDS_NUMBER` and
`FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING` (default off) read an `ids` part spelled as Number() spells an
int4 integer, and a `%` not followed by two hex digits, as the app reads them, and
`FEED_GO_V1_MODELS_SERVE_QUERY_UTF8` (default off; needs `_SERVE_QUERY_ENCODING`) escaped bytes that are
not UTF-8, each maximal invalid subpart one U+FFFD as URLSearchParams reads it; on `[id]`,
`FEED_GO_V1_MODELS_ID_ANSWER_LAG_FLAGGED` (default off) answers the not-found 404 for a model whose lag flag is set too, as the app does; `FEED_GO_V1_MODELS_ID_ANSWER_ROWS_DROPPED` (default off) answers it for a model the statement finds but whose row is then dropped (no model data, no Published version it may show), as the app's handler did; `FEED_GO_V1_MODELS_TRAINING_DATA_DRIFT_OMIT` (default off) answers a Training Data rules drift on a hand-back-off route with every Training Data file left out (outcome `training_data_omitted`) instead of the hand-back-off 503 (DESIGN.md §16.8); `FEED_GO_V1_MODELS_ID_ANSWER_ID` (default off) reads the path segment as its schema does and answers a
refused one with the app's own 400 body (DESIGN.md §16.3). On `GET /api/v1/images`,
`FEED_GO_V1_IMAGES_SERVE_BEARER` answers an Authorization key, and `FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN`
(default off; needs `FEED_GO_V1_IMAGES_SERVE_BEARER` and `FEED_GO_BEARER_AUTH`) a `?token=` sent with
no Authorization header: a principal-cache hit is decided as the same key in the header, a provider
or service token is answered signed out, a miss is filled from the primary as the header key's miss is
(`FEED_GO_BEARER_KEY_MISS_FILL`), and a value with no ApiKey row (it may be the webhook token, a secret
this service does not hold), a failed read and every other shape are handed back under a
`v1-images-query-token-*` reason
(DESIGN.md §13.8.1; `feed_go_v1_images_query_token_total` counts the classes).
Three more images key ports, each default off and needing `FEED_GO_V1_IMAGES_SERVE_BEARER`:
`FEED_GO_V1_IMAGES_SERVE_KEY_NONE` reads an Authorization header with no token part as no credential
(the cookies decide, as Node's `resolveSession`), `FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE` (needs
`REST_SCOPE_ENFORCE` mirrored from the app) answers a key short of MediaRead and AIServicesRead as
`applySessionScope` does (signed out under `enforce`, the key's user with neither view otherwise), and
`FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY` (needs `FEED_GO_BEARER_KEY_MISS_FILL`) reads a key the app never
caches from the primary and decides it as any non-full key (DESIGN.md §13.8.1, "Key ports";
`feed_go_v1_images_key_port_total`).
`FEED_GO_V1_ANSWER_UNKNOWN_KEY` (default off; needs `FEED_GO_BEARER_AUTH`, and acts only with
`FEED_GO_BEARER_KEY_MISS_FILL`) answers an API key the primary has no ApiKey row for on all three v1
routes as Node does, with the signed-out body and the credentialed headers, instead of handing it back
(`bearer-key-unknown`); a `?token=` sent with a session cookie is still handed back
(`v1-unknown-key-cookie`, it may be the webhook token) (DESIGN.md §16.15;
`feed_go_v1_unknown_key_total`). `FEED_GO_SEARCH_ANSWER_UNKNOWN_KEY` (default off; needs
`FEED_GO_BEARER_AUTH` and `FEED_GO_SEARCH_SERVE_CREDENTIAL`, and acts only with
`FEED_GO_BEARER_KEY_MISS_FILL`) does the same on `POST /api/search/*`: the signed-out search with the
credentialed headers, or a blocked region's 451 with them with `FEED_GO_SEARCH_ANSWER_REGION_BLOCKED`,
instead of `bearer-key-unknown`; a `?token=` stays `bearer-query-token` (DESIGN.md §16.15). A refused
key's fallback log line carries `key_hash8`, the first 8 hex characters of its hash, never the key. A list request
with a text `query` is answered from the search index the Node app reads (`SEARCH_HOST`,
`SEARCH_API_KEY`, `MEILI_CALL_TIMEOUT_MS` capped at 2.5 s, the `MEILI_CIRCUIT_*` breaker settings)
only with `FEED_GO_V1_MODELS_SERVE_QUERY` on (default off: `v1-models-query`; DESIGN.md §16.11); a
search the breaker or the 4-call cap rejects is handed back as `v1-models-query`. A
`GET /api/v1/models/{id}` request for a model the statement finds no row for is answered with Node's
404 here only with `FEED_GO_V1_MODELS_ANSWER_NOT_FOUND` on (default off: `v1-models-not-found`;
outcome `not_found`; DESIGN.md §16.8). A `GET /api/v1/models/{id}` request with an `Origin` is
answered here, with the app's block-app CORS decision (`BLOCK_ALLOWED_ORIGINS`, the OauthClient
allowed origins, `APPS_DOMAIN`, `APP_ASSISTANT_PREVIEW_DOMAIN`), only with
`FEED_GO_V1_MODELS_SERVE_ORIGIN` on (default off: `v1-models-origin`; DESIGN.md §16.8); a CORS
preflight (`OPTIONS`) with an `Origin` that decision does not accept gets the preflight's 200 only with
`FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT` on too (default off: `method`). Credentialed
requests reach this service only once the deployment's routing sends them here: the bypass that
sends them to the Node app is narrowed to the list path (not removed) when `[id]` serves them. The
REST endpoint's shadow also needs
`NEXT_PUBLIC_IMAGE_LOCATION` (the same edge URL prefix the Node app publishes); it builds
`metadata.nextPage` as the production Node app does (`https://<host>`).

The site search's serve-side parity replay and shadow are deleted with its Node implementation
(DESIGN.md §20.3): `site-search` is not in `ParityEndpoints`, `/internal/shadow/api/search` is not
mounted, and `FEED_GO_SEARCH_PARITY_FACET_COUNTS` and `FEED_GO_SEARCH_METADATA_API_KEY` are read by
nothing (a deployment that still sets them starts as before).

The Node app counts every serve-side parity replay (it carries `X-Feed-Go-Parity-Replay`) in
`civitai_app_api_route_requests_total` with `parity_replay="true"`, so a read of direct traffic to
Node filters `parity_replay="false"` (its tRPC procedure and caller metrics skip replays entirely).

Every `feed_go_*` series carries `feed_endpoint` (`as-posts` | `v1-images` | `infinite` |
`model-getall` | `v1-models` | `v1-models-id` | `v1-model-versions` | `model-associated`), so parity and CPU per call read per endpoint (DESIGN.md §10, §13, §14, §15). The Node
samplers for `image.getInfinite` and `model.getAll` are their own Flipt flags,
`feed-go-shadow-infinite` and `feed-go-shadow-model-getall` (both default off), sharing
`FEED_GO_SHADOW_URL` and the rate and in-flight knobs with the other routes; `model.getAll`'s own flags
are mirrored by the `FEED_GO_*` variables in `.env.example` (DESIGN.md §15.3). Its `ids` and `followed` input shapes are
computed only behind `FEED_GO_GETALL_SERVE_INPUT_IDS` / `FEED_GO_GETALL_SERVE_INPUT_FOLLOWED` (both
default off: the `input-ids` / `input-followed` fallbacks; DESIGN.md §15.2.4), its `newCreators` input
only behind `FEED_GO_GETALL_SERVE_INPUT_NEW_CREATORS` (default off: the `input-newCreators` fallback;
DESIGN.md §15.2.8), and `publishedFrom` / `publishedTo` only behind
`FEED_GO_GETALL_SERVE_INPUT_PUBLISHED_RANGE` (default off: the `input-publishedFrom` /
`input-publishedTo` fallbacks; DESIGN.md §15.2.9). An owner's user-cosmetics miss on a
`model.getAll` page is computed only with `FEED_GO_GETALL_SERVE_USER_COSMETICS_MISS` (default off: the
`user-cosmetics-miss` fallback; DESIGN.md §15.2.5), and an owner's creator-membership miss only with
`FEED_GO_GETALL_SERVE_MEMBERSHIP_MISS` (default off: the `membership-miss` fallback; DESIGN.md §15.2.6),
reading the tier under the app's own `TIER_METADATA_KEY`. A later page (a cursor) of the Hot feed of a
viewer the `personal-hot-lead` flag is on for is computed only with
`FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CURSOR` (default off: the `model-getall-personal-hot-lead` fallback;
DESIGN.md §15.2.3), with the viewer's cached lead excluded; their page 1 only with
`FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1` (default off: the same fallback), led by the viewer's lead
(the cached entry, else computed under Node's 150 ms budget and cached for the later pages). A text `query`, `hidden` and Recently Added
beside a collection are computed only behind `FEED_GO_GETALL_SERVE_INPUT_QUERY`,
`FEED_GO_GETALL_SERVE_INPUT_HIDDEN` and `FEED_GO_GETALL_SERVE_SORT_RECENTLY_ADDED` (each default off:
the `input-query`, `input-hidden`, `model-sort-recently-added` fallbacks; DESIGN.md §15.2.10–§15.2.12),
and a gallery-settings miss on the showcase hold only with `FEED_GO_GETALL_SERVE_GALLERY_SETTINGS_MISS`
(default off: the `gallery-settings-miss` fallback; DESIGN.md §15.2.13). `supportsGeneration`,
`isFeatured` and `availability` are computed only behind `FEED_GO_GETALL_SERVE_INPUT_SUPPORTS_GENERATION`,
`FEED_GO_GETALL_SERVE_INPUT_IS_FEATURED` and `FEED_GO_GETALL_SERVE_INPUT_AVAILABILITY` (each default
off: the `input-supportsGeneration`, `input-isFeatured`, `input-availability` fallbacks; DESIGN.md
§15.2.14–§15.2.16); a request naming `page` is answered with the app's ZodError 400 only behind
`FEED_GO_GETALL_SERVE_INPUT_PAGE` (default off: the `input-page` fallback; DESIGN.md §15.2.17), and an
input key outside the schema is read as zod strips it only behind
`FEED_GO_GETALL_SERVE_INPUT_UNKNOWN_KEY` (default off: the `input-unknown-key` fallback; DESIGN.md
§15.2.18). `pending` is computed only behind `FEED_GO_GETALL_SERVE_INPUT_PENDING` (default off: the
`input-pending` fallback; DESIGN.md §15.2.19). A JSON null is read as the app's schema reads it only
behind `FEED_GO_GETALL_NULL_PARITY` (default off: a null reads as an absent key; DESIGN.md §15.2.20).
`poiOnly` / `minorOnly` (a moderator's filter) are computed only behind
`FEED_GO_GETALL_SERVE_INPUT_POI_MINOR_ONLY` (default off: the `input-poiOnly` / `input-minorOnly`
fallbacks; DESIGN.md §15.2.21), and a signed-in request with no `browsingLevel` is read at the
viewer's saved level only behind `FEED_GO_GETALL_SERVE_LEVEL_ABSENT` (default off: the
`model-level-absent` fallback; DESIGN.md §15.2.22). The price range (`priceMin` / `priceMax`) is
computed only behind `FEED_GO_GETALL_SERVE_PRICE` (default off: the `input-priceMin` /
`input-priceMax` fallbacks; DESIGN.md §15.2.23), and the Download Available filter (`downloadable`)
only behind `FEED_GO_GETALL_SERVE_INPUT_DOWNLOADABLE` (default off: the `input-downloadable`
fallback; DESIGN.md §15.2.25). A creator's name query, a creator name only the primary has, and an
API key with no ApiKey row are each answered only behind their own switch
(`FEED_GO_GETALL_SERVE_INPUT_CREATOR_QUERY`, `FEED_GO_GETALL_SERVE_USERNAME_MISS`,
`FEED_GO_GETALL_ANSWER_UNKNOWN_KEY`; default off: the `input-query`, `model-username-miss` and
`bearer-key-unknown` fallbacks; DESIGN.md §15.2.26–§15.2.28), and a collection's name query only
behind `FEED_GO_GETALL_SERVE_INPUT_COLLECTION_QUERY` (default off: the `input-query` fallback, detail
`collection`; DESIGN.md §15.2.29). A `pending` page's showcase images are read with
the app's review-hold rule only behind `FEED_GO_GETALL_SERVE_PENDING_HELD` (default off). With it off,
`FEED_GO_GETALL_HANDBACK_PENDING_HELD` (default off) hands back a page that the rule changes
(`model-getall-pending-held`; DESIGN.md §15.2.24). `image.getInfinite`'s
`publishedOnly` input is computed only behind `FEED_GO_INFINITE_SERVE_INPUT_PUBLISHED_ONLY` (default
off: the `input-publishedOnly` fallback; DESIGN.md §14.2.1), and its `postIds` input only behind `FEED_GO_INFINITE_SERVE_INPUT_POST_IDS`
(default off: the `input-postIds` fallback; DESIGN.md §14.2.2), and its `hubId` input (a
user-composed hub, read with the `user-hubs` flag per viewer from `FLIPT_URL`) only behind
`FEED_GO_INFINITE_SERVE_INPUT_HUB_ID` (default off: the `input-hubId` fallback; DESIGN.md §14.2.3). A
collection item's judge score is answered only behind `FEED_GO_INFINITE_SERVE_JUDGE_SCORE` (default
off: the `collection-judge-score` fallback; DESIGN.md §14.2.4), and the Hat Turf keys where the app
ignores them (no session user, or a scoped feed) only behind `FEED_GO_INFINITE_SERVE_HAT_TURF_IGNORED`
(default off: the `infinite-hat-turf` fallback; DESIGN.md §14.2.5), and with it a signed-in viewer's
main feed carrying them while no turf event can be running only behind
`FEED_GO_INFINITE_SERVE_HAT_TURF` (default off: the `infinite-hat-turf` fallback; DESIGN.md §14.2.6). Its
`notPublished`, `scheduled`, `jumpTo`, `includeBaseModel`, `hidden` and `imageId` inputs, and the five
keys outside its schema production sends (`deleted`, `id`, `imageIds`, `includeMeta`, `nsfw`; any other
still falls back), are computed only behind `FEED_GO_INFINITE_SERVE_INPUT_NOT_PUBLISHED`,
`_SCHEDULED`, `_JUMP_TO`, `_INCLUDE_BASE_MODEL`, `_HIDDEN`, `_IMAGE_ID` and `_UNKNOWN_KEY` (each default
off: the `input-<key>` / `input-unknown-key` fallback; DESIGN.md §14.2.7). A `nextCursor` key (outside
the schema) is read as absent only behind `FEED_GO_INFINITE_SERVE_INPUT_NEXT_CURSOR` (default off: the
`input-unknown-key` fallback), and `withTags` computed only behind
`FEED_GO_INFINITE_SERVE_INPUT_WITH_TAGS` (default off: the `input-withTags` fallback; DESIGN.md §14.2.8).
The `accept_types` and `deletedUser` keys (outside the schema, sent by a client outside this repo) are
read as absent only behind `FEED_GO_INFINITE_SERVE_INPUT_CLIENT_KEYS` (default off: the
`input-unknown-key` fallback; DESIGN.md §14.2.9).
The signed-in viewer's own media tab in Newest or Oldest order (the app's `isOwnMediaTabRead`) is
computed only behind `FEED_GO_INFINITE_SERVE_OWN_MEDIA_TAB` (default off: the `infinite-own-media-tab`
fallback; DESIGN.md §14.2.11).
A JSON null is read as the schema reads it (its 400 where refused) only behind
`FEED_GO_INFINITE_NULL_PARITY` (default off: a null reads as an absent key; DESIGN.md §14.2.10).
On the model page's carousel
(`prioritizedUserIds` with a `modelVersionId`) a version-showcase miss that is a bust's debounce marker
or a lag-flagged version is decided as the app's lookup decides it (the flagged version on the primary)
only behind `FEED_GO_INFINITE_SERVE_SHOWCASE_MISS` (default off: the `prioritized-showcase-miss`
fallback; DESIGN.md §16.9). A private collection read only through a
contributor row holding VIEW is answered only behind `FEED_GO_INFINITE_SERVE_COLLECTION_CONTRIBUTOR`
(default off: the `collection-contributor` fallback). The `feed_endpoint`
label is not called `endpoint` because that is a reserved scrape target label: the scraper's own
`endpoint` would overwrite it.

Traces, exemplars and the fallback log lines are off by default (DESIGN.md §10.3); the compute- and
proxy-error lines log the error's class and type (not its text), capped per minute, and
`feed_go_errors_total{feed_endpoint,mode,class}` counts every error. Tracing
reads the Node app's variables where they mean the same thing — `OTEL_EXPORTER_OTLP_ENDPOINT`
(OTLP/HTTP, `<it>/v1/traces`), `OTEL_SERVICE_NAME` (default `feed-go`), `OTEL_TRACES_SAMPLE_RATIO`
(default 0.1, the same ParentBased trace-id-ratio sampling, so a trace continues browser → feed-go →
Node) — and is switched on by feed-go's own `FEED_GO_OTEL_ENABLED=true`, not the app's
`OTEL_ENABLED` (the shared app config is in feed-go's environment). Set `OTEL_SERVICE_NAME=feed-go`
explicitly on the deployment when enabling it, for the same reason. With tracing on, the fallback
proxy hands feed-go's sampling decision to Node (its `traceparent`), so Node's traces of proxied
requests are capped at min(feed-go ratio, Node ratio): keep feed-go's `OTEL_TRACES_SAMPLE_RATIO` at or
above Node's (normally equal; DESIGN.md §10.3). With it on, `/metrics` serves
OpenMetrics to a scrape that asks, carrying trace-id exemplars on `feed_go_request_duration_seconds`
and `feed_go_shadow_phase_seconds`. `FEED_GO_FALLBACK_LOG_PER_MIN` (default 0) logs one line per
fallback with its reason and safe detail, rate-limited per endpoint and reason;
`FEED_GO_ERROR_LOG_PER_MIN` (default 60) bounds the error lines the same way.

## Profiling

`FEED_GO_PPROF=true` (default off) mounts `net/http/pprof` under `/debug/pprof/` on the internal
listener (`FEED_GO_INTERNAL_ADDR`) only; the public listener never routes it, whatever the toggle
says, and nothing serves `http.DefaultServeMux` (`internal/server/mux_test.go` pins both). Pull a CPU
profile through a port-forward to the internal port:

```bash
go tool pprof -http=:0 'http://localhost:9090/debug/pprof/profile?seconds=30'
```

Every public, shadow and probe handler runs under two pprof labels, `feed_endpoint` (the endpoint
label of the metrics) and `mode` (`serve` | `shadow` | `probe`), inherited by every goroutine the
request starts, so one profile splits per route and per mode: `-tagfocus feed_endpoint=infinite
-tagfocus mode=serve` keeps one, `-tags` lists the split (`internal/server/labels.go`). The CPU
phases of a served answer add a third label, `phase`: `decode hydrate` (a page's cache reads and
their decode), `build page` (the per-item build) and `encode devalue` / `encode superjson` (the
payload write). On a sampled request (tracing on) each phase is also a child span of that name in the
request's trace, with `feed_go.items` (ids hydrated, rows built) or `feed_go.response.bytes`; an
unsampled request starts no span (`internal/tracing/phase.go`). A phase span's duration is wall time,
I/O waits included (`decode hydrate` covers its Redis and Postgres round trips), so rank CPU by the
`phase` pprof label and wall time by the spans.

`/metrics` carries, next to `process_cpu_seconds_total` and the default Go series, the runtime's CPU
classes and GC families (`go_cpu_classes_*`: GC, scavenger, idle and user CPU seconds; `go_gc_*`), a
fixed set the runtime defines.

### Heap-threshold dump

A transient live-heap spike is gone before anyone can pull `/debug/pprof/heap` by hand.
`FEED_GO_HEAP_DUMP=true` (default off) starts a watcher that samples the live heap once a second
(runtime/metrics `/gc/heap/live:bytes`, the series behind `go_gc_heap_live_bytes`, and the GC cycle
count; no stop-the-world). The first time the live heap is above `FEED_GO_HEAP_DUMP_THRESHOLD_MIB`
(default 250; with the switch on it must be an integer from 1 to 1048576 or startup refuses it), it
arms a dump on that GC cycle and captures the heap profile and the goroutine profile (`debug=0`) in
memory as soon as the NEXT cycle completes: the runtime publishes a cycle's heap profile one cycle
late, so a capture on the triggering sample would show the heap from before the spike. With no GC
within a minute it forces one and captures the heap at that moment. At most one dump per process per
hour; a later dump replaces the earlier one (`internal/heapdump`). Off, no goroutine, no series and no
route exist.

Each dump is read two ways, neither needing an exec into the pod nor any credential:

- **Endpoint** (internal listener only; the public listener never routes it, `internal/server/heapdump_mux_test.go`):

  ```bash
  kubectl -n <ns> port-forward pod/<pod> 9090:9090
  curl -sSfo heap.pb.gz http://localhost:9090/debug/heapdump/latest            # 404 until a dump
  curl -sSfo goroutine.pb.gz http://localhost:9090/debug/heapdump/latest/goroutine
  go tool pprof -sample_index=inuse_space -top heap.pb.gz
  go tool pprof -http=:0 heap.pb.gz
  ```

  The response headers `X-Heap-Dump-At` and `X-Heap-Dump-Live-Bytes` say when and at what live heap
  it fired. The dump lives in process memory: a restart loses it, so read it before the pod goes.
- **Log line**: one `heap dump taken` line (level WARN) per dump, with `at` (the trigger),
  `live_heap_bytes`, `gc_cycle`, `profile_gc_cycle_lag` (0: the profile is the triggering cycle's own
  heap; more: a later one), `forced_gc`, `threshold_bytes`, `heap_profile_bytes`, `goroutine_profile_bytes` and, when the base64 is at most
  192 KiB, `heap_profile_b64` (decode with `base64 -d > heap.pb.gz`); over that cap it carries
  `heap_profile_b64_omitted` instead and the profile is on the endpoint only.

Metrics: `feed_go_heap_dumps_total{result=taken|skipped_rate_limited|error}` (pre-initialised at 0
with the switch on; `skipped_rate_limited` counts a crossing of the threshold inside the hour, once per
crossing, not once per sample) and `feed_go_heap_dump_last_live_bytes`. The heap profile's
`inuse_space` is the triggering GC cycle's live heap when `profile_gc_cycle_lag` is 0.

Benchmarks (run by the `feed-go benchmarks (allocs/op gate)` job of `.github/workflows/feed-go.yml`,
on a dispatch): `BenchmarkRoute/{as-posts,infinite,model-getall}` is one served signed-in request per
op, input through the in-memory Redis and Postgres fakes to the devalue bytes, on golden worlds
scaled to production pages (`internal/server/route_bench_test.go`); `BenchmarkDevaluePayload` is the
devalue writer alone over those answers; `BenchmarkUnpackCache/{model-data,tag-ids,follows}` is one
request's decode of each cache (`internal/hydrate/bench_test.go`).
