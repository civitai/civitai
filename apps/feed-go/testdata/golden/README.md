# Golden fixtures

One JSON file per request shape: `as-posts/` for `image.getImagesAsPostsInfinite`, `infinite/` for
`image.getInfinite`, `v1-images/` for `GET /api/v1/images`, `model-getall/` for `model.getAll`,
`v1-models/` for `GET /api/v1/models` and `/api/v1/models/[id]` (that directory has its own format and
harness: see "v1-models" below), `v1-model-versions/visibility.json` for `GET /api/v1/model-versions/[id]`'s caller x version visibility (written by `gen-v1-model-versions.mjs`, its `expect` required of the real handler by the app's `private-visibility.test.ts` until that handler's deletion, a frozen record since, and of feed-go by `internal/v1models/modelversion_golden_test.go`), `v1-model-versions/region-etag.json` for the same route's restricted-region, `etag` query and conditional-request answers (each `expect` measured on the real handler, its MixedAuthEndpoint, Node's http parser and Next's `fresh` by the app's `region-etag-golden.test.ts` until that handler's deletion, a frozen record since, and required of feed-go by `internal/v1models/modelversion_region_golden_test.go` and `internal/server/v1modelversions_region_etag_test.go`), and `metrics/populate.json` for the image metric-hash miss path
(see "metrics" below).
`internal/server/golden_test.go` loads every file, builds a real `*Server`
over in-memory fakes (`internal/testkit`) holding exactly what the fixture records, computes the
request, and compares the answer with the Node answer the fixture expects (`shadow.Compare` for the
superjson envelope, `shadow.CompareJSON` for the REST body). All data is synthetic: invented ids
(users 1001.., images 8001..), usernames, `00000000-0000-4000-8000-…` image keys, `*.example.test`
hosts.

## Format

| key | what |
|---|---|
| `now` | the instant the request runs at (the publish filter, cache staleness, session token times) |
| `config` | feed-go's flag mirrors (`imageIndexFeed`, `lazyPostImages`, `creatorPromotions`, `decorationEvents`, `frameCacheNegative`) or, for v1, `imageLocation` |
| `request` | tRPC: `input` (the raw `?input=` superjson envelope); REST: `query` (the raw query string) and `path`. `headers` (always `host`); `session.userId` makes the harness mint a signed session cookie for that synthetic viewer |
| `feed` | every call the request makes to the image feed service: the exact `query` string (asserted: an unlisted query fails, and on a served fixture an unasked one fails) and the reply `status` / `body` |
| `redis` | cache-cluster keys: `packed` (base64 of msgpackr bytes, with the readable `value`; `compressed: true` marks a `compress: true` cache's value, the 0x01 sentinel then brotli of those bytes), `raw` (JSON strings such as gallery settings) or `hash` (metric hashes) |
| `sysRedis` | system-redis keys (the browsing-settings addons) |
| `db` | Postgres tables (`images` rows as the getAllImages SELECT returns them, plus `_resources`, their ImageResourceNew rows, in `infinite/` `_tags`, their TagsOnImageDetails tag ids, and in `v1-images/` with `withMeta` `_meta`, their meta jsonb as Postgres prints it; `posts`, `modelVersions`, `models`, `reviews`, `reactions`, `placements`, `users`; for the cache-miss lookups `userCosmetics`, `cosmetics`, `cosmeticShopItems`, their jsonb columns as the text Postgres prints; in an `infinite/` fixture naming a collection, `collections` with their contributor rows and `collectionItems`, every item of it; in one sending `prioritizedUserIds: [-1]` with a version, `systemPosts`, the system user's posts on each version Node looked one up for). The harness answers each query feed-go sends from these, evaluating the clauses the fixtures reach |
| `expect` | `fallback` (the reason feed-go must fall back with), or the Node answer: `envelope` (`{json, meta}`) plus `cacheable` (signed out), or `body` (REST); for tRPC also `writes`, every cache key Node's fetches write on the request's misses (`packed` + `value` + `ex`). The harness runs each served fixture twice: write-back off (the cache must be untouched) and on (it must change by exactly `writes`) |

A `cold-*` fixture holds some cache keys absent (the spec's `cold` list): the mirror runs the cache's
Node lookup over the `db` tables as the fetch would, and records what it writes. Those lookups are
hand transcriptions of the Node code (only the encoding is msgpackr itself): a cold fixture shows
feed-go agrees with the transcription, not with the running Node app. Shadow diffs in production are
what prove parity.

## zod-errors

`zod-errors/` holds the app's own error answers to image.getInfinite inputs its schema rejects, captured
from the real stack rather than transcribed: `gen-zod-errors.mjs` runs the repo's
`getInfiniteImagesSchema` and zod through @trpc/server's `resolveResponse` with the app's
`errorFormatter` and response writers (superjson, and devalue's `writeSerializeWithFallback`), in a
production build. Each file lists, per query string, both write formats' status and body;
`internal/server/zod_answer_test.go` compares feed-go's answer with them byte for byte.

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-zod-errors.mjs   # from the repo root
```

## Where the expectations come from

`gen.mjs` writes every fixture. Its mirror functions are transcriptions of the Node code path, each
naming the file it follows (the gallery handler, `getAllImagesIndex`, `getAllImagesUncaptured`, the
feed query mapper, `serveFromFeed`, the wire trims, `runImageSearch`, the cache readers). The answer
is encoded with the repo's own `superjson` / `JSON.stringify`, `nextPage` with `query-string`, and
cache values with msgpackr's module-level `pack` (`pack.mjs`), so the bytes are Node's. Nothing is
derived from feed-go's output: when a golden test fails, re-derive the answer from the Node source;
a fixture is corrected only when the mirror mis-read Node, and otherwise feed-go is fixed.

```bash
TZ=UTC node apps/feed-go/testdata/golden/gen.mjs              # regenerate everything
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-models.mjs   # model-getall/
node apps/feed-go/testdata/golden/pack.mjs <fixture.json>...   # re-pack edited `value`s in place
```

Both need the repo's `node_modules` (`pnpm install`; from a worktree without one, set
`GOLDEN_NODE_MODULES=<clone>/node_modules`). After regenerating, raise `goldenMinAsPosts` /
`goldenMinInfinite` / `goldenMinV1` in the harness if fixtures were added.

## Refreshing from a Node dev instance

To pin a shape the mirror does not cover, capture it from a Node dev server and write the fixture by
hand (or add a spec to `gen.mjs`):

1. **The answer.** tRPC: the `result.data` of `GET /api/trpc/image.getImagesAsPostsInfinite?input=…`
   (the superjson `{json, meta}`); REST: the JSON body of `GET /api/v1/images?…`. Record the request
   (`input` / query string, `Host`, whether a session cookie was sent and for which user).
2. **The feed calls.** Log the `query` argument and the reply of `fetchFeedPrimary`
   (`src/server/services/feed-primary.service.ts`) for the request: page calls, the loop's further
   pages and the post-completion calls (`postIds=…`).
3. **The cache keys read.** Enable the cache readers' debug logging or read the keys with
   `redis-cli --raw`: `packed:caches:*` for the image ids and creators on the page, `metrics:Image:<id>`
   hashes, `model:gallery-settings:*`, `session:data2:<userId>`, and `system:browsing-setting-addons`
   on the system redis. Store each packed value as `value` (JSON, Dates as `{"$date": …}`,
   `undefined` as `{"$undefined": true}`) and run `pack.mjs` on the file to fill `packed`.
4. **The rows.** The getAllImages rows of every image on the page (all rows of each post: the post
   image count reads them), the version→model rows, reviews, reactions, placements.

Replace every id, name, URL and hash with synthetic values before committing: this repository is
public.

## `model-getall/`

`gen-models.mjs` writes them. Unlike `gen.mjs` it runs the REAL Node functions for every pure step
(through `tsx`: the image cap and trim, the per-viewer image filter, the .com face, metric privacy,
`isGenerationEligible`, `toPublicApiVersionFlags`, `isMatureRestricted`, the addon resolution, the
blocked-tag check, `postgresSlugify`) and transcribes only the orchestration that reads the database
and the caches. The page query is an external system to it, as the feed service is to `gen.mjs`: a
fixture's `db.modelPages` lists, per call, the cursor Node sent, the values Node's `parseCursor`
binds for it (`bound`: an instant per date token, read with the real dayjs, or an integer), and the
rows Postgres answered. The Go harness fails when a bound value is not among feed-go's query
arguments (so a token both sides receive but read as different instants is caught), when feed-go
asks for more pages, or fewer.
The SQL itself is pinned by `internal/modelfeed`'s unit tests and run against Postgres by its
integration tests. A page of the official-checkpoint pin (Hot with a base-model filter) also records
the ids Node binds (`onlyModelIds` on the pinned page, `excludeModelIds` on every other), which the
harness requires feed-go to bind in the same order. A fixture's `cold` keys (dataForModelsCache,
modelTagCache) are held out of its cache: the mirror runs the cache's lookup over the world, records
the rows its queries return (`db.modelDataVersions`, `db.modelHashes`, `db.tagsOnModels`) and what
the fetch writes (`expect.writes`); the harness runs every served fixture with write-back off (the
cache untouched) and on (exactly those writes). Extra keys: `config` holds the model flag mirrors;
`db` holds `paidAccess`, `coverImages`, `tags` (by name) and `creators` (by username), each `paidAccess` row with the gated model's `versionIds` (what Hide Paid drops). A page
also records the `newCreators` board Node binds (`newCreatorUserIds`, or `newCreatorsNone` for an
empty board's `1 = 0`) and a published range's bounds (`published: {gte, lt}`); the harness requires
feed-go to bind them (the bounds in the WHERE and in the `ranged` CTE, which must lead the statement
and be joined in every keyset branch). `spec.addons` replaces the system-redis addons
(the `newCreators`-scoped entry), `spec.newCreatorBoards` a board's entry (null: no key), and a
`spec.node400` fallback is checked against Node's own schema helpers or range check first. Raise
`goldenMinModels` with the count.

## model-assoc

`gen-assoc.mjs` writes them (model.getAssociatedResourcesCardData, DESIGN.md §17). Like
`gen-models.mjs` it runs the REAL Node functions for every pure step (the input schemas, the level
middleware, the addons, the .com face, the viewer image filter, the minor content rule, metric
privacy, `isGenerationEligible`, the gate rule schema and its helpers, `superjson`) and transcribes
the orchestration that reads the database and the caches, except the picked cover
(`associatedCardCovers`), which `TestAssocCover` covers instead. Its own format: `request` (the raw input,
the viewer, the domain cap, whether the host is green), `config` (the coverage and promotions mirrors,
the viewer's `wildcards` flag: true, false or `unknown`), `world` (the source model, the association
rows, the approved promotion count, the page-query rows and the image-query rows Node's queries
returned, the model-data cache entries, the users, the gallery settings, the privacy defaults and
memberships, the hidden-preferences ids, the stored gate rules, the WildcardSet rows, the addons),
`binds` (the model ids and level Node bound on the page query, the version ids of the image read, the
Wildcards versions and sfwOnly of the wildcard-set read) and `expect` (`envelope` or `fallback`).
`internal/modelfeed/assoc_golden_test.go` runs each through `ParseAssociated` and `ServeAssociated` over
fakes holding that world (the real hidden-preferences and gate-rule readers over in-memory Redis, the
real wildcard-set reader over the world's rows), requires the binds, and compares with
`shadow.Compare`. It also writes each served fixture's devalue body to `devalue/model-assoc/`
(devalue-body.mjs), which `TestAssocGoldenDevalue` requires byte for byte.

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-assoc.mjs   # model-assoc/
```

Raise `assocGoldenMin` with the count.

## v1-models

`gen-v1-models.mjs` writes each fixture's request and `world` (the model statement's rows, every cache
value, every replica row) and packs the cache values under their real keys (`redis`). It does NOT write
the expected answer: `src/server/__tests__/feed-go-v1-models.golden.test.ts` ran the real Node route
handlers over the world and required `expect.body` (the bytes `res.json` writes) and `expect.sql` (the
model statement) to equal what that code produced. A new fixture started with `expect: {body: null}`;
that test failed with `GOLDEN-ACTUAL <file> <json>`, the real answer, which was copied into the fixture.
`internal/v1models/golden_test.go` then requires the same bytes and statement from Go.

The Node implementations of both routes are deleted, the list's (`GET /api/v1/models`, DESIGN.md §20.6)
and `[id]`'s (`GET /api/v1/models/[id]`, §20.7), and that Node test with them (its checks of the Node
constants Go mirrors are `src/server/__tests__/feed-go-v1-models-constants.test.ts` now). Every fixture
and header case here is a frozen record of Node's answers, still required from Go; a new fixture has no
Node answer to take, so its expectation cannot be set this way any more.

```bash
GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-v1-models.mjs
```

`v1-models-headers/` holds the response headers of the same two routes (DESIGN.md §16.8):
`gen-v1-models-headers.mjs` writes one case per header arm, naming a `v1-models/` body fixture, extra
request headers, and the headers Node's route sets on its 200 (written by hand there), plus the ETag,
which it computes with Next's own `generateETag` over the fixture's `expect.body`: re-run it after a
body fixture changes. The same Node golden test ran each case through the REAL endpoint wrappers and
required exactly those headers (`HEADERS-ACTUAL <file> <json>` on a mismatch), until it was deleted;
`internal/v1models/headers_golden_test.go` requires them from Go. The router's `headers()` from
next.config (X-Frame-Options) are not in the cases: `internal/v1models/configheaders.json` holds them,
pinned to the real config by `src/server/__tests__/feed-go-v1-models-config-headers.test.ts`.

```bash
GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-v1-models-headers.mjs
```

## metrics

`metrics/populate.json` is what Node's `MetricService.fetch('Image', ids)` did on a set of cache-miss
cases (cold images, a timeout-marked image, a server timeout, another ClickHouse error, more than
100 ids, a populate lock held elsewhere that is or is not filled). `gen-metrics.mjs` imports the REAL
`event-engine-common/services/metrics.ts` through tsx and runs it over a recording ClickHouse fake
(the SQL text, its per-query settings) and an in-memory Redis that runs the commands and the two Lua
scripts it sends (the script texts are recorded too); the clock is fixed. Each case records the
queries, the answer (or the error fetch threw), and the cache before and after.
`internal/hydrate/imagemetrics_test.go` (`TestMetricsMissGolden`) requires the same SQL, settings,
answer and, with write-back on, the same cache afterwards from Go.

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-metrics.mjs   # from a clone with pnpm install done
```

## devalue

`devalue/<dir>/<fixture>.txt` is the body the Node app writes for a served fixture's answer with
`TRPC_WRITE_DEVALUE=true`: tRPC's envelope around `devalue.stringify(value)`, exact bytes, no trailing
newline. `gen.mjs` and `gen-models.mjs` write it (`devalue-body.mjs`) from the same value they encode
as `expect.envelope`, with the devalue the lockfile resolves, so the identity Node's value has (one
Date for a post's `sortAt` and its image's, one `user` object, a creator's shared `cosmetics`) is in
the bytes. `internal/server/golden_devalue_test.go` requires feed-go's devalue body for the same
fixture to equal it (DESIGN.md §5.2) and every served fixture to have one: regenerate after adding a
fixture.

`devalue/special.json` is `gen-devalue.mjs`'s: Node's output for values that exercise each rule of
the writer (escapes, numbers, special values, Dates, shared and empty objects, key order, Map / Set /
BigInt, JSON.parse'd values); `internal/devalue/golden_test.go` builds the same values by name.

```bash
GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-devalue.mjs
```

## region-blocked

`region-blocked/responses.json` is the Node app's answer to a request from a blocked region (`cf-ipcountry:
GB` on the default `REGION_BLOCK_CONFIG`) on each public route: status, every response header but the
transport ones (lowercased), and body. It is written by hand and held to the app by
`src/server/__tests__/feed-go-region-blocked-451.test.ts`, which runs the real tRPC route over a socket
and the real `/api/v1` proxy middleware chain, adds the next.config.mjs headers the router sets in a
production build, and fails when the app's answer differs from the file. `internal/server/region_blocked_test.go`
requires feed-go's answer with `FEED_GO_ANSWER_REGION_BLOCKED` on to equal it on every route
(DESIGN.md §6.2). When the Node test fails, correct the file from the app's answer; never from feed-go's.

## model-getall-zod

`model-getall-zod/responses.json` is the Node app's own answer to `model.getAll` inputs naming `page`
(the input schema's `page: z.never().optional()`), plus controls: per case the raw `?input=` envelope,
the status, the superjson body and the devalue body. It is generated, not written:

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-getall-zod.mjs
```

The script builds a tRPC router from the app's real `getAllModelsInputSchema` and `errorFormatter` in a
production build (`isDev: false`) and calls it through `@trpc/server`'s own fetch adapter, recording
what it answers; the devalue body is `devalue.stringify` of the same shape. `internal/modelfeed`'s
`TestPortPageAnswersTheAppsZodError` and `internal/server`'s `TestModelGetAllPageAnswer` require
feed-go's answer (FEED_GO_GETALL_SERVE_INPUT_PAGE) to equal it. The same run writes `model-getall-zod/null.json` (a JSON null on each
schema key, and controls) and `internal/modelfeed/zod_null_messages.go` (the one-issue messages
feed-go answers with, FEED_GO_GETALL_NULL_PARITY; run `gofmt -w` on it after), held to each other by
`TestNullParityAnswersTheAppsZodError`. Regenerate after a zod or tRPC upgrade; when a test then fails, the file is right and feed-go is fixed.

## `profanity-mask/`

`profanity-mask/cases.json` holds the server's profanity mask on user rich text
(`maskProfanityInHtml`, `internal/profanity/mask.go`): `html`, comment-shaped rich text (paragraphs,
mentions, links, line breaks, emoji, CJK, confusables, leetspeak, overlapping matches, allowed words,
markup in other cases or split by line terminators) with `maskHtml`'s answer over the real
`maskProfanityOutsideMarkup` under four list configurations (`null`: unchanged or empty); and
`clean`, `SimpleProfanityFilter.clean` over every input of `profanity-unicode/`'s corpus (referenced
by count and digest) under the shipped and the managed lists, the changed outputs by index.
`gen-profanity-mask.mjs` writes it from the app's real code:

```bash
node --import tsx apps/feed-go/testdata/golden/gen-profanity-mask.mjs   # from the repo root
```

`src/server/__tests__/feed-go-profanity-mask.test.ts` recomputes every output in the Node the app's
tests run on, and `internal/profanity/mask_test.go` requires feed-go to answer each one, or (only
non-ASCII text under an allow entry outside ASCII) to hand it back. Regenerate after an obscenity
bump, a list edit, a `MARKUP_REGEX` change or a Node upgrade, and after regenerating
`profanity-unicode/`.

## `comment-section/`

`comment-section/` holds commentv3's section read (`read.service.ts`: `getCommentSection`,
`countSectionComments`, `getCommentLock`; `internal/commentv3`). `seed.sql` is the read tests'
fixture, the CommentV3 migrations and the rows every case reads (an article's deep tree with ToS
removals, tombstones and an excluded author; an image with timed and same-millisecond comments and a
deleted pinned one; a model with hidden comments and a locked topic). `cases.json` lists, per case,
the viewer and options, every statement the read service sent (its text in `statements`, its
parameters and the rows PGlite returned) and the answer, or the error. Masking is off throughout: a
blocked word may not be written into this public repository (`profanity-mask/` holds the mask).
`gen-comment-section.mjs` writes both from the app's real code (the cases and the seed are
`src/server/services/commentv3/__tests__/feed-go-section-golden.ts`):

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-comment-section.mjs   # from the repo root
```

`src/server/__tests__/feed-go-comment-section.test.ts` runs every case again in the app's tests, so
a change to the read service's statements or its page assembly fails there until the golden is
regenerated. `internal/commentv3/golden_test.go` answers each statement Go sends with the recorded
rows, matched by text (whitespace aside) and parameters, and requires every recorded statement sent
once and the same answer (Node's "bad cursor" is a hand-back); `integration_test.go` runs the cases
on real Postgres over `seed.sql`.

## `comment-section-route/`

`comment-section-route/cases.json` holds the REAL `commentv3.getSection` handler
(`getCommentSectionHandler`) on the image and model sections for signed-in sessions, over the
`comment-section/` seed: per case the input, the viewer, the masking state and hidden-preferences
lists, every statement sent (the CommentV3 reads on PGlite, the image visibility
read with its recorded row), the Prisma reads, the cache entries feed-go reads (the hidden-preferences
hash and the profile-picture, user-cosmetics and cosmetics entries, msgpackr-packed; an author with no
record holds a notFound marker), and the answer as superjson and devalue, or Node's error.
`gen-comment-section-route.mjs` runs the handler outside vitest with only the process boundaries
replaced (see its header); it needs the repo's node_modules and the event-engine-common submodule:

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-comment-section-route.mjs   # from the repo root
```

`src/server/__tests__/feed-go-comment-section-route.test.ts` runs the handler again in the app's tests
over the same cache entries. `internal/server/commentv3_golden_test.go` takes every case through the
public route (devalue byte for byte, superjson by value; NOT_FOUND as a named hand-back);
`internal/commentv3/route_golden_test.go` and `route_test.go` hold Serve and the visibility statement.

## `profanity-unicode/`

`profanity-unicode/cases.json` holds the site-search profanity check past ASCII
(FEED_GO_SEARCH_PROFANITY_UNICODE): `corpus`, list words, dataset words, whitelisted terms and allow
words in non-ASCII spellings (confusables, full-width and astral letters, combining marks, emoji,
zero-width and Unicode spaces, Turkish, Greek and Kelvin case forms, mixed scripts) with the real
`SimpleProfanityFilter`'s verdict under three list configurations; and `checks`, whole requests in
`testdata/profanity/parity.json`'s case format with `profaneSearchCheck`'s verdict (`node`) and
feed-go's with the switch off (`go`) and on (`goUnicode`). `gen-profanity-unicode.mjs` writes it, and
`internal/profanity/unicode.json` (both transformer chains on every non-ASCII code point, trim's set,
the code points `toLowerCase` takes to ASCII), from the app's real matcher and the Node engine:

```bash
node --import tsx apps/feed-go/testdata/golden/gen-profanity-unicode.mjs   # from the repo root
```

`src/server/__tests__/feed-go-site-search-profanity.test.ts` recomputes both files in the Node the
app's tests run on (each `checks` verdict through the real `profaneSearchCheck`), and
`internal/profanity/unicode_test.go` requires feed-go to answer every verdict. Regenerate after an
obscenity bump, a list edit or a Node upgrade; when the Go test then fails, the file is right and
feed-go is fixed.

## `site-search-refusal/`

`site-search-refusal/refused.json` is the Node app's answer on the SFW site to a site search its
profanity check refuses: the `request`, the `status` (422), the handler's own `cacheControl` and the
exact `body` text. Written by hand from `src/pages/api/search/[...path].ts` and held to the real
handler (verdict profane, and a clean control) by `src/server/__tests__/feed-go-site-search.golden.test.ts`
until the Node implementation of the route was deleted (DESIGN.md §20.3): the file is now a frozen
record of Node's answer. `internal/server/sitesearch_profanity_answer_test.go` requires feed-go's answer
with `FEED_GO_SEARCH_SERVE_PROFANITY` on to be the same status and bytes. Never correct the file from
feed-go's answer.

## `site-search/`

One file per `POST /api/search/*` case: `request` (`path`, the JSON `body` as text, `host`:
`green.example.test` is the SFW site, `red.example.test` the mature one), `viewer` (the session
user's `id`, `isModerator`, `browsingLevel`, `showNsfw`; null when signed out), `config.passthrough`
(`site-search-passthrough`), `upstream` (the search backend's `status` and `body` text), and
`expect`: either `call` (the backend path and the JSON body Node sends, compared as values) and `body`
(the exact text Node writes), or `fallback` (the reason feed-go's public route must hand the
request back with; the harness runs those fixtures as the public route) and
`nodeStatus` (what Node then answers). Written by hand from the Node code; held to the real handler by
`src/server/__tests__/feed-go-site-search.golden.test.ts` until the Node implementation of the route was
deleted (DESIGN.md §20.3): the fixtures are now a frozen record of Node's answers, never to be
re-derived from feed-go's. `internal/server/sitesearch_golden_test.go` runs feed-go over the same files. Upstream bodies are written in `JSON.stringify`'s form, so the bytes compare equal.

## `site-search-unknown-key/`

`answers.json`: `POST /api/search/*` with an API key that has no ApiKey row (DESIGN.md §18.7). Each
case runs the signed-out request of a `site-search/` fixture with the case's headers and pins Node's
status, headers and body. Held to the real Node route (wrapper and session layer, only the key lookup
faked) by `src/server/__tests__/feed-go-site-search.golden.test.ts` until the Node implementation of
the route was deleted (DESIGN.md §20.3): the file is now a frozen record of Node's answers, never to be
re-derived from feed-go's. `internal/server/sitesearch_unknown_key_test.go` holds feed-go to it.

## `home-block/`

`homeBlock.getHomeBlock` on the shared-cache hit (DESIGN.md §21): one file per block (a Feed, a
Leaderboard, a FeaturedModelVersion, a FeaturedCollections and a system Collection block, and a user's
clone of the Feed and of the Collection block, and three CosmeticShop blocks: an empty section, an empty
section marked `random`, and a section with items that does not rotate, each with Dates), holding the request (`host`, the raw `input`), the HomeBlock row (`db.homeBlock`, its
`metadata` as the text Postgres prints for the jsonb), the one cache entry (`redis`: its key, the
msgpackr bytes as base64 and the readable `value`) and Node's answer (`expect`: status, every
response header, the body); a clone's file also holds `now` and `systemRedis`, the system-metadata
entry (`{ data, cachedAt }`) its metadata resolves from. `feed-green-authed` and
`clone-collection-www-authed` are the same requests with the `authed: true` a signed-in browser's tRPC
client adds; the generator writes them only once Node's answer is the same bytes as without it.
`hosts.json` is the host → domain table for the same `SERVER_DOMAIN_*`
config. `gen-home-block.mjs` writes them through the real msgpackr, superjson, tRPC `resolveResponse`,
`getHomeBlockByIdInputSchema`, `getRequestBoardDomainColor` and `buildTrpcCacheHeaders`; the hit's
spread, the cache key and `edgeCacheIt`'s assignments are transcribed (each names its source line).
`internal/server/homeblock_golden_test.go` compares the body and headers byte for byte;
`internal/homeblock/domain_test.go` the host table.

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-home-block.mjs   # from the repo root
```

## `home-block-viewer/`

`homeBlock.getHomeBlock` for the shapes whose answer or cache policy could depend on the caller
(DESIGN.md §21.5): a signed-in caller on an ungated block, and a user's Public and own-Unlisted
Collection blocks. Each file holds the viewer, the request (with its headers), the HomeBlock and
Collection rows, the cache entry and Node's answer. `signed-in-ungated-authed` and
`user-collection-public-authed` are the signed-in requests with the client's `authed: true`, written only
once Node's answer is the same bytes as without it. `gen-home-block-viewer.mjs` writes them through the
real msgpackr, superjson, tRPC `resolveResponse`, input schema, host mapping, `buildTrpcCacheHeaders`
and `PRIVATE_CACHE_CONTROL`; createContext's cache, edgeCacheIt and the audience are transcribed.
`internal/server/homeblock_viewer_golden_test.go` compares body and headers byte for byte.

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-home-block-viewer.mjs   # from the repo root
```

## remix-gallery

`remix-gallery/` holds `placement.getRemixGalleryCardSummaries` (DESIGN.md §22): per fixture the
request, the hosts-cache entries and hidden-preferences fields (msgpackr bytes), the statements Node
sends with their arguments and the rows the replica answers, and Node's answer as superjson and
devalue bodies. `gen-remix-gallery.mjs` writes it; its statement text and row assembly are
transcriptions, checked in CI against the real service by
`src/server/services/__tests__/remix-gallery-card-summaries.feed-go-golden.test.ts`.
`internal/server/remixgallery_golden_test.go` holds feed-go to the same bytes and statements.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-remix-gallery.mjs
```

## remix-visibility

`remix-visibility/` holds `placement.getRemixGalleryVisibility` (DESIGN.md §25): per fixture the
request, the hosts-cache entry (msgpackr bytes), the statements Node sends with their arguments, their
pool (primary or replica) and the rows each answers, and Node's answer as superjson and devalue bodies.
`gen-remix-visibility.mjs` writes it; its statements and value are transcriptions, checked in CI
against the real service by
`src/server/services/__tests__/remix-gallery-visibility.feed-go-golden.test.ts`.
`internal/server/remixvisibility_golden_test.go` holds feed-go to the same bytes and statements, except
those marked `nodeOnly` (the reserved counts Node reads and shows to nobody), which it must not send.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-remix-visibility.mjs
```

## resource-select

`resource-select/` holds `model.getResourceSelect` (DESIGN.md §23): per fixture the input, the
official-models list, the search request Node sends, the search response it reads, and Node's answer as
superjson and devalue bodies. `gen-resource-select.mjs` writes it (its filter and hit transform are
transcriptions, checked in CI against the real service by
`src/server/services/__tests__/resource-select.feed-go-golden.test.ts`).

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-resource-select.mjs
```

## votable-tags

`votable-tags/*.json` hold `tag.getVotableTags` for an image (DESIGN.md §31), written by
`gen-votable-tags.mjs`: per fixture the instant, the viewer, the image-tags cache
entry (`packed:caches:image-tags:<id>`, as JSON with `$date` markers and as msgpackr-packed base64), the
viewer's blocked-by field, the statements Node sends (the image's visibility statement, whose text is read
from `comment-section-route/cases.json`; the image-tags lookup for a miss; the viewer's votes: text,
arguments, columns and rows) and Node's answer as superjson and devalue, or the NOT_FOUND it throws. The
arguments, the Kysely texts and getVotableTags' image branch are transcriptions;
`src/server/services/__tests__/votable-tags.feed-go-golden.test.ts` runs the real handler over the same
entries and rows at the same instant and requires the same statements and bytes.
`internal/server/votabletags_golden_test.go` holds feed-go's public route to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-votable-tags.mjs   # from the repo root
```

## check-notifications

`check-notifications/*.json` hold `user.checkNotifications` for a signed-in session that is not a
moderator (DESIGN.md §35), written by `gen-check-notifications.mjs`: per fixture the viewer, their
`mysteryBox` and `userMenuV2` flags and the host's `canViewNsfw`, the request's host and country headers,
the levels the review count reads, the notification service's answer to each count attempt (status and
body, retries included) and the request body Node sends, the two Prisma reads (the blocked-regions
KeyValue row and the box definitions, by their arguments), the statements Node sends to the replica (the
held boxes, the unclaimed prizes, the pending placements and the review count: text, arguments, columns
and rows, or a failure), the parts Node degrades to zero, and Node's answer as superjson and devalue. The
three Kysely texts are compiled by Kysely; the review statement, the count's attempts, summarizeUnreadCounts
and the handler are transcriptions. `src/server/services/__tests__/check-notifications.feed-go-golden.test.ts`
runs the real handler over the same answers and rows (the service faked at fetch) and requires the same
calls and bytes. `internal/server/checknotifications_golden_test.go` holds feed-go's public route to the
same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-check-notifications.mjs   # from the repo root
```

## site-chrome

`site-chrome/*.json` hold the page-chrome procedures (DESIGN.md §39; `bug.getLatest` fixtures carry the
findFirst arguments, the statement's arguments and the row instead of a cache value), written by
`gen-site-chrome.mjs`: per fixture the procedure, the instant, the cache value it reads (`live-now` as its
string; `site-status` as JSON and as msgpackr-packed base64) and Node's answer as superjson and devalue.
getLiveNow's comparison and currentDot are transcriptions;
`src/server/services/__tests__/site-chrome.feed-go-golden.test.ts` runs the real services over the same
values at the same instant and requires the same bytes. `internal/server/sitechrome_golden_test.go` holds
feed-go's public routes to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-site-chrome.mjs   # from the repo root
```

## viewer-chrome

`viewer-chrome/*.json` hold the signed-in page-chrome reads `chat.getUnreadCount` and
`announcement.getDismissedAnnouncements` (DESIGN.md §41), written by `gen-viewer-chrome.mjs`: per fixture
the viewer, the Host and its color (the dismissals), each statement Node sends (exact text and arguments)
with the rows the replica answers, and Node's answer as superjson and devalue. The statements, the domain
walk and the handlers' assembly are transcriptions;
`src/server/services/__tests__/viewer-chrome.feed-go-golden.test.ts` runs the real routers over the same
rows and requires the same statements and bytes. `internal/server/viewerchrome_golden_test.go` holds
feed-go's routes to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-viewer-chrome.mjs   # from the repo root
```

## free-standing and search-hydration

`free-standing/*.json` hold `placement.getFreeStanding` and `search-hydration/*.json`
`user.getSearchHydration` (DESIGN.md §42), written by `gen-chrome-reads.mjs`: per free-standing fixture
the viewer, the instant, the input and each count Node sends (exact text and arguments) with the row the
replica answers; per search-hydration fixture the input and the profile-pictures cache entries
(msgpackr-packed); and Node's answer as superjson and devalue. The compiled statements, countFreeTier's
sequence, the day start, imageForViewer's strip and the key order are transcriptions;
`src/server/services/__tests__/chrome-reads.feed-go-golden.test.ts` runs the real router and handler over
the same rows and entries and requires the same statements and bytes.
`internal/server/chromereads_golden_test.go` holds feed-go's routes to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-chrome-reads.mjs   # from the repo root
```

## entity-collaborators and auctions

`entity-collaborators/*.json` hold `entityCollaborator.get` and `auctions/*.json` `auction.getAll`
(DESIGN.md §43), written by `gen-signed-in-reads.mjs`: per entity-collaborators fixture the viewer, the
input and the statement Node sends (exact text and arguments) with the rows the replica answers; per
auctions fixture the instant and the fetchThroughCache entry (msgpackr-packed); and Node's answer as
superjson and devalue, or, for a fixture marked `handBack`, the reason feed-go hands it back with.
`src/server/services/__tests__/signed-in-reads.feed-go-golden.test.ts` runs the real routers over the same
rows and entries and requires the same statements and bytes (and the hand-back path for a `handBack`
fixture). `internal/server/signedinreads_golden_test.go` holds feed-go's routes to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-signed-in-reads.mjs   # from the repo root
```

## followed-announcements and contest-details

`followed-announcements/*.json` hold `announcement.getFollowedAnnouncements` and `contest-details/*.json`
`image.getContestCollectionDetails` (DESIGN.md §44), written by `gen-empty-reads.mjs`: per fixture the
viewer, the input (and for the feed the host, its color and the instant), the one statement feed-go sends
(exact text and arguments) with the rows the replica answers, and Node's empty answer as superjson and
devalue, or, for a fixture marked `handBack`, the reason feed-go hands it back with. The contest statement
is Node's own; the feed statement is feed-go's (Node never sends it).
`src/server/services/__tests__/empty-reads.feed-go-golden.test.ts` runs the real routers and requires the
same bytes, the same contest statement, the feed query's `where` feed-go's statement was written against,
and the hand-back path for a `handBack` fixture. `internal/server/emptyreads_golden_test.go` holds
feed-go's routes to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-empty-reads.mjs   # from the repo root
```

## sticker-cosmetics

`sticker-cosmetics/*.json` hold `cosmetic.getSticker` (DESIGN.md §40), written by
`gen-sticker-cosmetics.mjs`: per fixture the input, the cosmetic cache entries
(`packed:caches:cosmetics2:<id>`, as JSON and as msgpackr-packed base64) and Node's answer as superjson and
devalue. Every id is answered by the cache. `src/server/services/__tests__/sticker-cosmetics.feed-go-golden.test.ts`
runs the real service over the same entries; `internal/server/stickercosmetics_golden_test.go` holds the
route to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-sticker-cosmetics.mjs   # from the repo root
```

## active-sales

`active-sales/*.json` hold `model.getActiveSales` (DESIGN.md §28), written by `gen-active-sales.mjs`: per
fixture the instant, the input, the sale-window cache entries (`packed:caches:paid-access:ModelSales:v2:<id>`,
each as JSON with `$date` markers and as msgpackr-packed base64), the lookup statement Node sends for the
ids those entries do not answer (text, arguments and the rows the replica answers with), and Node's
answer as superjson and devalue. The statement, the row assembly, gatePrices and the pick are
transcriptions; `src/server/services/__tests__/active-sales.feed-go-golden.test.ts` runs the real service
over the same entries and rows at the same instant and requires the same statement and bytes.
`internal/server/activesales_golden_test.go` holds feed-go's public route to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-active-sales.mjs   # from the repo root
```

## sticker-placements

`sticker-placements/*.json` hold `placement.getStickerPlacementsAndCounts` (DESIGN.md §30), written by
`gen-sticker-placements.mjs`: per fixture the input and the viewer, the listing statement Node sends
(Kysely's text and parameters, and the rows the replica answers with, `data` as Postgres writes a jsonb),
the cosmetic cache entries the kept-off check reads (`packed:caches:cosmetics2:<id>`, each as JSON with
`$date` markers and as msgpackr-packed base64), the ids of the two lookups behind it (the cosmetics the
cache does not answer, the images under a flagged sticker) with their rows, and Node's answer as
superjson and devalue. The statement is compiled by Kysely; the row parsing, the kept-off rule, the
counts and the views are transcriptions; `src/server/services/__tests__/sticker-placements.feed-go-golden.test.ts`
runs the real service over the same rows and entries and requires the same statement, lookups and
bytes. `internal/server/stickerplacements_golden_test.go` holds feed-go's public route to the same
fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-sticker-placements.mjs   # from the repo root
```

## storyline-posts

`storyline-posts/*.json` hold `storyline.getForPosts` (DESIGN.md §29), written by `gen-storyline-posts.mjs`:
per fixture the instant, the host, the input and the viewer's session levels, the level Node calls the
service with, the viewer's hidden-preferences hash (`packed:user:<id>:hidden-prefs`, each field
msgpackr-packed as base64, and as lists), the statements Node sends with `kysely-hot-reads-8` on (the
four Kysely chapter reads, then the participation statement; text, arguments and the rows the replica
answers with), and Node's answer as superjson and devalue. The statements, the level, the row assembly
and the visibility rules are transcriptions;
`src/server/services/__tests__/storyline-for-posts.feed-go-golden.test.ts` runs the real middleware level
steps, `storylineReaderLevel` and `getStorylinesForPosts` over the same rows and hash at the same instant
and requires the same level, statements and bytes. `internal/server/storylineposts_golden_test.go` holds
feed-go's public route to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-storyline-posts.mjs   # from the repo root
```

## engaged-models

`engaged-models/*.json` hold `user.getEngagedModelsByIds` (DESIGN.md §33), written by
`gen-engaged-models.mjs`: per fixture the viewer's id, the input, the two statements Node sends (text,
arguments and the rows the replica answers with: the engagements and the recommended reviews among the
ids) and Node's answer as superjson and devalue. The statements (as Kysely compiles them) and the reduce
are transcriptions; `src/server/services/__tests__/engaged-models.feed-go-golden.test.ts` runs the real
service, through the real Kysely query functions, over the same rows and requires the same statements
and bytes. `internal/server/engagedmodels_golden_test.go` holds feed-go's public route to the same
fixtures.

```bash
GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-engaged-models.mjs   # from the repo root
```

## donation-goal

`donation-goal/*.json` hold `modelVersion.donationGoal` (DESIGN.md §34), written by
`gen-donation-goal.mjs`: per fixture the instant, the viewer (signed in, neither the owner nor a
moderator), the input, the cache entries the path reads (the public donation-goal entry, the paid-access
entry, a creator-membership entry; each as JSON with `$date` markers and as msgpackr-packed base64), the
rows its reads answer with (the visibility row, a paid-access row, the goal owner's settings), the lookup
statements the goal cache sends for an id it does not hold (text, arguments, rows; the two Kysely ones
compiled by kysely itself), and Node's answer as superjson and devalue. The visibility gate, the lookup's
assembly and the display filters are transcriptions;
`src/server/services/__tests__/donation-goal.feed-go-golden.test.ts` runs the real gate and service over
the same entries and rows at the same instant and requires the same statements and bytes.
`internal/server/donationgoal_golden_test.go` holds feed-go's public route to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-donation-goal.mjs   # from the repo root
```

## generation-data

`generation-data/*.json` hold `image.getGenerationData` (DESIGN.md §36), written by
`gen-generation-data.mjs`: per fixture the instant, the viewer (a signed-in session that is not a
moderator, with its saved browsing level), the host and its `canViewNsfw`, the input, the image-resources
entry and the viewer's blocked-by field (each as JSON with `$date` markers and as msgpackr-packed
base64), the statements the procedure sends (the visibility statement, the generation fields, the model
faces: text, arguments, rows, the json and jsonb columns as the text Postgres prints; the fields and faces
statements compiled by kysely itself), and Node's answer as superjson and devalue, or its NOT_FOUND. The
visibility arguments, the media rule, the meta parse and the answer's assembly are transcriptions;
`src/server/services/__tests__/generation-data.feed-go-golden.test.ts` runs the real procedure body over
the same entries and rows at the same instant and requires the same statements and bytes.
`internal/server/generationdata_golden_test.go` holds feed-go's public route to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-generation-data.mjs   # from the repo root
```

## placement-space

`placement-space/*.json` hold `placement.getSpace` for a sticker space on an image (DESIGN.md §32), written
by `gen-placement-space.mjs`: per fixture the input, the statements Node sends with
`placement-space-read-cache` off (text, arguments, pool and the rows each answers; a space row's
`settings` with its keys in jsonb's order) and Node's answer as superjson and devalue. The statements and
the value (resolvePlacementSpaceFor, getPlacementConfig, placementPriceRange, getCapTierViaKysely,
displayedReservedFreeSlots) are transcriptions; `src/server/services/__tests__/placement-space.feed-go-golden.test.ts`
runs the real router procedure over the same rows and requires the same statements and bytes.
`internal/placementspace/golden_test.go` and `internal/server/placementspace_golden_test.go` hold feed-go's
`Serve` and public route to the same fixtures.

```bash
TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-placement-space.mjs   # from the repo root
```

## user-creator

`user-creator/cases.json` holds `user.getCreator` (DESIGN.md §26), written by `gen-user-creator.mjs`
from the REAL handler (`getUserCreatorHandler`, its input schema, `getUserCreator`, `fetchUserCreator`
and its Kysely read, the showcase hat outside its window). Each case runs twice: on an empty cache (the
fill: the creator read's statements with their parameters and the rows the case answers them with, and
the entry the cache builder writes, msgpackr-packed as `{ ...record, cachedAt }`), then on that entry
(the hit: Node's answer as superjson and devalue). Only the process boundaries are replaced: the creator
read's connection and the cache cluster (the builder's fetch for this cache is transcribed; see the
script's header). `src/server/__tests__/feed-go-user-creator.test.ts` runs both again through the real
cache builder over the shared redis mock. `internal/server/usercreator_golden_test.go` holds feed-go to
the hit's bytes from the same entry, and to the named hand-back for the moderator and username cases.
The fill is recorded too (`fill.packed`: the entry's bytes at the file's `cachedAt`; `fill.superjsonBody`
and `fill.devalueBody`: Node's answer to the miss; `cache`: the real `createUserCreatorCache` options),
and `internal/server/usercreator_fill_test.go` holds feed-go's own fill (DESIGN.md §26.6) to the
statements, bodies and entry bytes, and its username lookup to the username cases.
The `signed-out` case (no session, the model page's `{ id }` input) is the page prefetch the SSR serve
endpoint serves (DESIGN.md §26.5) and the public route hands back; its answer is the same as a signed-in
viewer's, which the generator records rather than assumes.

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-user-creator.mjs   # from the repo root
```

## hidden-prefs

`hidden-prefs/cases.json` holds `hiddenPreferences.getHidden` (DESIGN.md §27), written by
`gen-hidden-prefs.mjs` from the REAL `getAllHiddenForUser` (the router's query expression), with the
cache cluster (the viewer's hidden-preferences hash and the moderated-tags entry, msgpackr-packed as the
client writes them) and the database replaced by in-memory stores of the case's bytes; every read,
write and database query each case made is recorded beside Node's superjson answer. Every spec runs
in both wire shapes (`<spec>/compact`: the router's `compact: true`).
`internal/server/hiddenprefs_golden_test.go` holds feed-go's SSR serve endpoint to those bytes in both
shapes, and to the named hand-back for the field-miss cases.

```bash
TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-hidden-prefs.mjs   # from the repo root
```
