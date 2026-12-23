# Civitai Apps

> Product name: **Civitai Apps** (historically "App Blocks"). The user-facing copy
> is "Apps"; the codebase, tables, scopes, and message names still use `block` /
> `app_block` — that technical vocabulary is retained throughout this doc on
> purpose (a "block" is the hosted iframe unit an app ships).

Third-party iframe-embedded **blocks** that render on civitai model pages and as
full-page apps, authenticated via short-lived RS256 JWTs scoped to a single block
install. Each app is served from its own platform-owned subdomain
(`https://<slug>.civit.ai/`).

## Concepts

- **Block**: a hosted iframe served from the app's platform-owned subdomain
  (`https://<slug>.civit.ai/`, where the root is `APPS_DOMAIN`, default
  `civit.ai`), declared by a manifest and owned by an OauthClient (app). The
  `iframe.src` is platform-stamped from the slug — a developer never authors it
  (see `server/services/blocks/manifest-normalize.ts`).
- **Install**: a row in `model_block_installs` pinning one block to one
  (model, slot). Publisher-controlled.
- **Slot**: a named region where a block renders. Model-page slots include
  `model.sidebar_top`, `model.below_images`, and `model.actions_extra`. A block
  can also run as a full-page app via the page host at `/apps/run/<slug>`
  (`PageBlockHost.tsx`) — a distinct host surface with its own message-handler
  requirements (see the message inventory below).
- **Platform default**: a `platform_default_blocks` row promoting one
  block to render on every eligible model that hasn't opted out.
- **BlockInstanceId**: per-install identifier (`bki_<ulid>`) — the primary
  key for tokens, revocation, and ownership checks.

## Tables

| Table                     | Purpose                                  | Notable invariants                                                                     |
| ------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------- |
| `app_blocks`              | Registry of every block across every app | `status='pending'` until moderated; `trustTier` and `renderMode` are server-controlled |
| `model_block_installs`    | Per-(model, slot) installs               | Unique on `(model_id, app_block_id, slot_id)`; max 3 installs per slot                 |
| `block_user_settings`     | Per-(viewer, instance) prefs             | CASCADE on install delete + GDPR user delete; populated e.g. by `SET_USER_CHECKPOINT`  |
| `platform_default_blocks` | Promoted defaults                        | Filtered by `target_model_types` + content rating + ordered by `priority`              |

## Tokens

- RS256, signed by `BLOCK_TOKEN_PRIVATE_KEY`, verified via JWKS.
- 15-minute lifetime by default; 5-minute lifetime for `block:settings:*` scopes
  — a RETIRED scope family (see the Scopes table), so a manifest can no longer
  declare it and that shorter lifetime is unreachable today.
- Claims: `iss`, `aud`, `sub` (`user:<id>` or `anon`), `iat`, `nbf`, `exp`,
  `jti`, `blockId`, `appId`, `blockInstanceId`, `ctx`, `scopes`,
  `buzzBudget?`, `maxBrowsingLevel?`, `runningVersionSha?`, `mountId?`. Both are set only on
  a page token whose mint request named them: `runningVersionSha` is the version sha the run
  page loaded (`null` for an app without one); `mountId` is one UUID per app load, the same on
  every re-mint of that load.
- Per-instance revocation via `BlockRevocation` service — uninstall and
  toggleEnabled(false) write a marker; toggleEnabled(true) clears it.

### OAuth access tokens (manifest `auth: "oauth"`)

A block that declares `"auth": "oauth"` in its manifest gets a real OAuth access
token instead of the JWT when `APP_BLOCK_OAUTH_TOKENS_ENABLED` is on and the
viewer is signed in. It is an `ApiKey` row for the block's `OauthClient`, minted
by the auth hub (`POST /api/auth/oauth/app-token`, internal-only) against an
`OauthConsent` row that `grantScopes` and the mint keep in step with the
viewer's `AppUserScopeGrant` (`oauth-consent-sync.service.ts`). `/api/v1`, the
orchestrator and the MCP accept it unchanged; `withBlockScope` also accepts it
on the block routes, deriving the block claims from the grant. The mint
response and `BLOCK_INIT.token` carry `kind: "block" | "oauth"` so
`@civitai/sdk` can refuse a JWT for a signed-in viewer with a clear message.
Anonymous viewers and blocks without the field keep the JWT path exactly as
described above.

Every OAuth app token carries `user:read:self`, so an `auth: "oauth"` manifest
must declare that scope. Manifest validation refuses one that does not. A
manifest approved before that rule still loads: the mint falls back to the JWT
(`manifestCanMintOauthToken`), which OAuth-only APIs such as the orchestrator
reject with 401. Every later submission, web manifest edit or direct repo push
(a source-only push included, since the push webhook re-validates the whole
manifest) is refused until the manifest declares the scope or sets `auth` to
`block-token`. A direct push's commit status shows only the first 140
characters of the refusal; `civitai app submit` returns it in full. Add the
scope by submitting a new version (`civitai app submit`): the
submit path checks scopes against the new manifest. The web manifest editor and
a direct repo push check against the app's stored OAuth client, whose ceiling
was derived from the old scopes and normally lacks the `UserRead` bit, so they
refuse the added scope.

In the author's own dev tunnel the same token kind is minted at any app status.
The CLI sends the local manifest's `auth` at tunnel start (`declaredAuth` on
the session; an older CLI falls back to the stored or pending manifest). A
never-submitted app has no `OauthClient`, so it borrows one owned by the author,
`appdev-<userId>-<slug>`, with no redirect URIs and no grants; a submitted app
uses its real client. Consent is written for the author directly
(`dev-tunnel-oauth.service.ts`) with the tunnel's daily Buzz cap as the
limit, since the author is the only viewer of their tunnel. `withBlockScope`
binds such a token to the author's active tunnel and derives the block claims
from the consent, with `dev: true`. Not yet covered for direct-to-orchestrator spend: the
platform-wide per-user daily cap across blocks and the per-app aggregate cap,
which still live in the `blocks.submitWorkflow` proxy; keep the flag off for
spend-driving public apps until they do.

## Scopes

See `src/shared/constants/block-scope.constants.ts`. Each block scope maps
to an OAuth bitmask bit (registration-time gate), plus a context-binding
check at request time (`enforceContextBinding`).

⚠️ **The binding runs for the route's `requiredScope` only, not for every scope
the token carries** (#5063). A binding is a statement about a request's shape —
`models:read:self` wants a `modelId` in the query, `apps:storage:shared:write`
wants a non-anon subject — so running all of them on every request 403'd
unrelated routes: a manifest declaring `models:read:self` could not call
`blocks/buzz`, and an anon token 403'd a shared-storage READ because the
consent-exempt `apps:storage:shared:write` rode along on it. The one gate that
is still swept across the WHOLE token is the unknown-scope deny-by-default.

A handler that consults a SECOND scope off `claims.scopes` to widen its response
owns that scope's own check. Today that is exactly one scope,
`collections:read:private`, at `blocks/collections/index.ts:614` and
`blocks/collections/[id]/index.ts:132`. Both are safe structurally, without
relying on a test: the scope is consent-GATED so the anon mint strips it, and
both routes require `collections:read:self`, whose non-anon binding still runs.
A third such site has to make its own argument — see the note at the foot of
`src/server/middleware/__tests__/block-scope.required-scope-binding.test.ts`.

| Scope                                | Bind                                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models:read:self`                   | `query.id == ctx.modelId`               |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ~~`media:read:owned`~~               | —                                       | **REMOVED** from the scope registry (purely decorative — no endpoint ever checked it). A manifest declaring it is REJECTED. The OAuth `MediaRead` bit is unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `buzz:read:self`                     | non-anon `sub`                          | **required for EVERY host-mediated buzz read**, `blocks.getMyBuzzBalance` included — it is no longer scope-free. A token without it gets `block lacks buzz:read:self scope` (FORBIDDEN)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `social:tip:self`                    | non-anon `sub`                          |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `user:read:self`                     | non-anon `sub`                          | viewer identity. Gates `GET /api/v1/blocks/me` — the REST read, and the default surface for it (see "Direction" under Routes) — AND its host-mediated twin, the `useViewer()` hook (`GET_VIEWER` bridge → `blocks.getMyViewer`). Neither is deprecated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ai:write:budgeted`                  | positive `buzzBudget`                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ~~`block:settings:read` / `:write`~~ | —                                       | **REMOVED** from the scope registry (no runtime capability ever verified them; the settings paths authorize on valid-token + app-developer + installer-resolution). A manifest declaring either is REJECTED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `apps:storage:read` / `:write`       | scope present on `claims.scopes` per op | per-app KV store (App Storage); no OAuth bit (`SKIP_OAUTH_CHECK`) — gated by the approved-scope snapshot + `resolveStorageContext`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `posts:write:self`                   | non-anon `sub`                          | **SENSITIVE + CONSENT-GATED.** Create a REAL, published Post on the viewer's own profile from the app's own outputs (`CREATE_POST_FROM_APP` → `blocks.previewPostFromApp` then `blocks.createPostFromApp`; both also require the viewer's signed-in session and refuse unless it is the token's `sub`), optionally attached to a model version's gallery. Outputs are workflow outputs or — page apps only — images uploaded from the app's own bytes (`OPEN_IMAGE_UPLOAD { bytes }` → the store upload, then `blocks.persistAppUploadImage`, which is gated by this scope); such an image is postable only by the app that uploaded it, only for its owner, only within the SFW ceiling (whatever the viewer's own browsing level allows; bytes uploads are SFW-only in v1), and is never readable through `blocks.getImagesByIds`. Maps to the REAL `MediaWrite` OAuth bit. Deliberately NOT consent-exempt, so a token carries it only after an explicit grant — AND the host opens a per-post confirm rendering the host-resolved content, because a blanket grant cannot inform about content that differs every time. Behind its own fail-closed flag (`app-blocks-post-creation`), independent of `app-blocks-enabled` |
| `apps:store:items:write`             | non-anon `sub`                          | **SENSITIVE + CONSENT-EXEMPT.** Publish the viewer's own app items as App Store sub-listing cards under the calling app (`/api/v1/blocks/sub-listings/{upsert,withdraw,mine}`). Gated per call by the parent's `app_sub_listing_parents` switch, the shared-write trust check, item authorship (a document in a shared `own`/`anyone` collection, or a legacy shared row for an app with none), the shared text-safety check, rate limits and moderator approval. In no dev or review mint allowlist. See `docs/features/app-store-sub-listings.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `social:react:self`                  | non-anon `sub`                          | **SENSITIVE + CONSENT-GATED.** Set or clear the viewer's reaction on an IMAGE a block endpoint served this app (`SET_ENTITY_REACTION` → `blocks.setReactionFromApp`; read: `GET_ENTITY_REACTIONS` → `blocks.getReactionsForApp`). Both require the viewer's signed-in session to be the token's `sub`. Calls the site's own reaction handler, so rewards, metrics and notifications match a click on the site, and shares the site's per-user reaction quota (`sharedKey: 'reaction:toggle'`). Requires a provenance `reactTicket` the serving endpoint (`/api/v1/blocks/images`, `/api/v1/blocks/gated-images`, `/api/v1/blocks/collections/[id]`) signed for that image, app and viewer (24h). `Like`/`Heart`/`Laugh`/`Cry` only. Set semantics: a request that matches the current state writes nothing. No per-reaction confirm — the grant is the consent. `SKIP_OAUTH_CHECK` (not `SocialWrite`). Behind its own fail-closed flag (`app-blocks-app-reactions`). Revoking the scope does not remove reactions already made                                                                                                                                                                                               |

**Shared viewer uploads on the grid.** A viewer-picked `OPEN_IMAGE_UPLOAD` the app opted in to
share for that one upload (`share: true`), after the host's dialog told the viewer it will be
visible to the app's other viewers, carries `blockSharedUploadAppId` = that app, and every reply to
the request echoes `shared` (`true` exactly when that stamp was written). `blocks.getImagesByIds`
returns it to any viewer of THAT app only, once it is terminally scanned, unflagged and within the
viewer's and the SFW (PG / PG-13) ceiling; until then it is `hidden`, to its uploader too. Another
app never reads it, and it is not postable. A viewer-picked upload without the opt-in stays private
and unstamped, and an app's bytes upload (`blockUploadedAppId`) is never readable here.

⚠️ **This table is NOT exhaustive and the constant is the authority.** Absent
from it today: `apps:storage:shared:read` / `:write` (the cross-user shared
datastore) and `collections:read:self` / `:write:self` / `:read:private`. Read
`src/shared/constants/block-scope.constants.ts` for the live set rather than
inferring absence from this list.

Unknown scopes are rejected at runtime (deny-by-default in middleware).

> There is intentionally **no** `catalog:read` scope. The block catalog endpoints
> (`/api/v1/blocks/models`, `/api/v1/blocks/images`) serve public, maturity-clamped
> data and accept any valid block token for its signed `maxBrowsingLevel` claim, not
> for authorization (`catalog:read` was added in #2671 and retired the next day).
> For a signed-in token, `/api/v1/blocks/images` (like `/api/v1/blocks/gated-images` and
> `/api/v1/blocks/collections/[id]`) also attaches a per-viewer, per-app `reactTicket` to each
> image — the provenance proof `blocks.setReactionFromApp` requires (see `social:react:self`).
> It is the one per-viewer field on otherwise public data; block routes answer `private, no-store`.
> `/api/v1/blocks/models?owner=mine` narrows the same public data to the signed-in
> viewer's own models, taken from the token `sub` (anon gets 401). It is a filter,
> not a viewer, so it needs no scope and shows no unpublished or Private-availability
> versions. `modelVersionIds=1,2,3` (max 100) rehydrates saved cards by version id
> under the same rules. Every 200 echoes the applied filter as `metadata.owner`
> (`mine` or `any`); a response without it came from a server that ignored `owner`, so
> it is not owner-filtered. `/api/v1/blocks/models` and the `search_models` tool
> on `/api/v1/blocks/tools` both keep only Public-availability versions.

## Routes

### Direction: the API is the default surface (decided 2026-09-21)

> **An app reaches civitai through the public `/api/v1` API plus the
> orchestrator** — not through block-only side doors and not through a growing
> `postMessage` bridge. Koen proposed this on 2026-09-21 and Justin agreed; the
> operator confirmed it on 2026-09-22 and again on 2026-09-23, in these words:
>
> > "if we're going with api as the surface then I think the pattern can just be
> > **default api, and only things that must be via messaging (ex. opening
> > resource picker) uses that protocol**"
>
> **The test is "can only the host do this?"** If yes, it stays on the bridge:
> resource picker, Buzz purchase, sign-in, download, navigate, and the host
> signals (resize / theme / visibility). Everything else — plain **data
> movement** — goes to the API.
>
> 🔴 **This reverses the previous direction, and prose written under that
> direction is wrong wherever it survives.** Block REST routes used to be
> documented as retiring once a bridge equivalent shipped; on those grounds
> `src/pages/api/v1/blocks/buzz.ts` was deleted in `16df584bcd` (2026-07-15,
> _"buzz self-read page-host bridges … supersedes #3132/#3140"_). **That
> reasoning is retired.** Where one capability has both a REST route and a bridge
> message, they are two front doors to one capability — not a predecessor and a
> successor. Tracking issue: `civitai/civitai-app-starters#437`.

| Route                                          | Auth                 | Scope required                                                                                                                                                                                                        |
| ---------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/block-tokens`                    | same-origin session  | — (any approved install)                                                                                                                                                                                              |
| `GET /api/v1/block-tokens/jwks`                | public               | —                                                                                                                                                                                                                     |
| `GET /api/v1/blocks/me`                        | block JWT            | `user:read:self` — the viewer self-read, and **not deprecated**: a viewer read is data movement, so the API is its default surface. Its host-mediated twin is the `useViewer()` hook (`GET_VIEWER` bridge); both stay |
| `GET /api/v1/models/[id]`                      | session OR block JWT | `models:read:self` (block path)                                                                                                                                                                                       |
| `POST /api/v1/developer/block-manifests`       | `JOB_TOKEN`          | —                                                                                                                                                                                                                     |

⚠️ **This table is a sample, not the register.** It carries no count on purpose:
block-token-authed routes also live under `/api/v1/blocks/*` (the catalog reads
noted above, among others) and the set moves. `src/pages/api/v1/` is the
authority.

### Document store: collection schemas

A collection declared under `storage.collections` (route `/api/v1/blocks/storage/*`)
may also declare `schema`: a JSON Schema subset that every document's `data` must
match. It is opt-in; a collection without one is not checked.

- **Keywords:** `type` (`object`, `array`, `string`, `number`, `integer`, `boolean`,
  `null`, or a list of them), `properties`, `required`, `additionalProperties`
  (boolean or a schema), `items` (one schema), `enum`, `const`, `minLength`,
  `maxLength`, `pattern`, `minimum`, `maximum`, `minItems`, `maxItems`,
  `description`. Submit refuses any other keyword and names it.
- **Bounds:** at most 16 nested schemas, 16384 bytes of JSON and 16 patterns per
  collection schema, and 32 patterns across all of a manifest's collection schemas
  (`APP_STORAGE_MANIFEST_MAX_PATTERNS`: each analysis blocks the event loop at
  submit). A `pattern` is at most 256 characters, needs a `maxLength` of at most
  1000 on the same schema, and is refused at submit if recheck finds it can
  backtrack catastrophically (`validateSubmission`). recheck analyses it with the
  `u` flag the store compiles it with (`APP_STORAGE_SCHEMA_PATTERN_FLAGS`; a setting's
  pattern has no flags), and each distinct pattern once. Not allowed on a
  `write: "none"` collection (read-only, see "removed tallies and publish" below).
- **Enforcement:** the store checks every create and put (`writeDoc` in
  `doc-store.ts`), and the REST layer checks again before the ownership check, the
  trust gate, the write budget and moderation, so a refused write spends none of
  them. A put replaces the whole body, so the check always sees the resulting
  document. A refusal is 400
  `schema_violation`, and its message and `details.pointer` name the first failing
  JSON pointer into `data`.
- **Semantics** (any other evaluator, the CLI's included, must match them):
  keywords for another type are ignored, `integer` is a number with no fraction,
  lengths count code points, `pattern` is an unanchored JavaScript regex with the
  `u` flag, and `enum`/`const` compare JSON values. Order of "first": `type`,
  `const`, `enum`, the string/number/array keywords (`maxLength` before
  `pattern`), `required` in declared order, then own keys in ascending order.
- **Changing a schema** does not re-check stored documents; each is checked the
  next time it is written.

Code: `src/shared/constants/block-storage.constants.ts` (`parseCollectionSchema`),
`src/server/services/apps/doc-store-schema.ts`
(`validateDocAgainstCollectionSchema`, compiled validators cached per app,
collection and schema text). The published shape is the `storage.collections.*.schema`
property of `public/schemas/app-block/v1.json` (`$defs.storageCollectionSchema`).

### Document store: host-stamped origin (`stampOrigin`)

A collection may name one top-level field with `stampOrigin`; the host sets it on every write
(`withStampedOrigin` in `src/server/services/apps/doc-store.ts`). It holds `"red"` when the writer's
token was minted on civitai.red, when it is a hub OAuth bearer, or when the client sent `"red"`, and
`"com"` otherwise (`writerOriginOf` in `doc-store-access.ts`, `stampedOrigin` in
`block-storage.constants.ts`). A client can move it to `"red"` but never off it.

- **Fixed once approved.** `stampOrigin` can be declared only together with its collection: adding,
  removing or renaming it on a collection any approved version declared is refused at submit
  (`stampOriginChangeErrors` in `storage-schema-migrations.ts`), as for `keyedBy`. Declared late,
  documents stored before would carry a client-written value in that field, indistinguishable from
  a host stamp. So every stored document in such a collection was stamped by the host.
- **Migrations keep the stamp.** A schema migration has no writer, so `migrateDocuments` puts the
  field back as the document stored it (`keepOriginStamp`), and the manifest refuses a migration op
  whose path covers the field.

### Document store: viewer-keyed documents

Plan: `docs/app-storage-generic-core.md` (#10203). A shared `write: "own"` collection may declare
`keyedBy: "viewer"` or `"parent+viewer"`: the server derives each document's key from the
verified viewer (and a client-named parent), so each viewer has at most one document per
(parent) key. Served at `GET|PUT|DELETE /storage/:c/@me[/:parent]`, each run as the ordinary get,
put or delete at the derived key; a create or a write by key to such a collection is `400`
`viewer_keyed`, and every `@me` op by an anonymous viewer is `401 sign_in_required`.

- **Three gates:** submit accepts `keyedBy` because `viewerKeyedDocs` is on in
  `APP_STORAGE_ENABLED_FEATURES` (off, it is refused as not available yet); every `@me` op is
  `503` while `APP_STORAGE_VIEWER_KEY_SECRET`
  is unset (no fallback key; the secret must be byte-identical in every deployment writing the same
  database and namespace); and in production writes need the Flipt flag
  `app-blocks-storage-viewer-keyed-open` (per app, context `{ collection }`): created default on,
  with a closed segment listing migration targets until each is verified. An absent flag or an
  unreachable Flipt reads as closed. Closed, `@me` writes are `403 write_policy`; reads still work.
  `open` in `GET /storage` reports both the switch and the secret.
- **`keyedBy: "author"`:** any number of documents per viewer, written at
  `PUT|DELETE /storage/:c/@me/:key` (a key of 1–101 characters of the store grammar) and stored at
  `<ns>:<key>`. `ns` is the viewer's namespace: the same derivation with the collection left out,
  so one author has one namespace across the app's `author` collections, and another app sees
  another. No viewer can write under another's namespace, so a stored key names its author. Anyone
  reads by the full key or lists one author's with `keyPrefix=<ns>:`. Submit refuses it without
  `showAuthor: true`, since the namespace groups one author's documents.
- **Immutable once approved:** submit and approve refuse adding, removing or changing `keyedBy` on
  a collection any approved version declared (`keyedByChangeErrors`).
- **Policies:** as any shared write (publish scope, trust gate, shared-write budget, schema,
  hook, levels, moderation), except the content scan sees the parent, never the derived key, and
  a hook is also given `parent`.

Code: `src/server/services/apps/doc-store-viewer-keyed.ts` (derivation; golden vectors in its
test), `viewerKeyedRoute` in `doc-store-api.ts`.

### Document store: removed tallies and publish

Rollout step 5 of `docs/app-storage-generic-core.md`. Marks, counters, their tallies, counter
documents (`write: "none"`) and server-side publish are removed. Votes and per-viewer entries are
viewer-keyed documents (above); reports go through the report API
(`POST /api/v1/blocks/moderation/reports`).

- **Routes:** the removed ones answer exactly as an unknown route: `PATCH /:c/:key` is `405
  method_not_allowed` (`Allow: GET, PUT, DELETE`), `/:c/:key/counters/:name`,
  `/:c/:key/marks/:name`, `/_publish/:to` and `/_unpublish/:to` are `404 not_found`, except the
  `report` mark (below). A list refuses
  `markedBy` and `mark` as unknown parameters and `sort=counter:` / `sort=mark:` as an undeclared
  sort field. No `Deprecation` header is sent any more; the preflight no longer allows PATCH.
- **SDK compatibility:** a presented document carries no `counters`, `marks` or `viewer`.
  `@civitai/sdk` 0.14 through 0.32 refuses such a document, so an app that declares `storage` on
  one of those releases is refused at submit (the `--allow-outdated-sdk` override does not apply)
  and at approve (`storage-sdk-floor.ts`); an app whose installed SDK cannot be read from its
  lockfile is not refused. Info's collections carry no `counters` or `marks` (no SDK
  release reads them there), and info keeps `rate.marksAndCountersPerMinute` at `0` (SDKs 0.14 to
  0.32 type it as a required number).
- **The `report` mark alias:** `PUT /:c/:key/marks/report`, which SDKs older than 0.30 send for
  `mark(key, 'report')`, stays. It files the report through the report API's own code
  (`fileReport`: same gates, budget, row, dedupe and moderator queue) and answers `{marked: true}`;
  `DELETE` on it answers `400 invalid_request` "a report cannot be withdrawn", as before. Every
  other mark name is `404`. The report API is always on (its flag is no longer read).
- **Approved manifests that still declare them** keep parsing (the parser is unchanged, so schema
  majors replay as before) and serving: `marks` and `counters` are inert, and a `write: "none"`
  collection is READ-ONLY (every viewer create, put and delete is `403 write_policy`), never
  `own`. Submit and approve still refuse one the collection did not declare in the previous
  approved version (`deprecatedPrimitiveErrors`), and still let a collection keep what it declares,
  so such an app can ship an unrelated version or roll back.
- **Data:** nothing reads or writes `appdata.doc_tally` or `appdata.mark_head`; `appdata.doc_mark`
  holds only reports. The tables are dropped by a later hand-applied migration, not by code.
- **Schema:** `public/schemas/app-block/v1.json` marks `counters` and `marks` `deprecated` and
  describes them, and `write: "none"`, as removed (annotations only; what validates is unchanged,
  pinned in `manifest-storage.schema-drift.test.ts`).

## Feature flag

`appBlocks` (Flipt key: `app-blocks-enabled`) gates the BlockSlot mount
on model pages. Off by
default. The per-block emergency kill list
(`system:blocks:emergency-kill-list` SET in sys Redis) is the
fine-grained tool for ops.

Several capabilities also have their own fail-closed flag, independent of
`app-blocks-enabled`, that ships OFF with no moderator floor (an absent flag is
off for everyone): `app-blocks-post-creation` (`posts:write:self`),
`app-blocks-training-kind`, `app-blocks-confirmed-step`, `app-confirmed-step-within-limit` and
`app-blocks-app-reactions` (`social:react:self`; off refuses both reaction
procedures at once). See `src/server/services/app-blocks-flag.ts`.

## Frame origin and storage

An app frame runs either at an OPAQUE origin (`'null'`: no localStorage,
IndexedDB, SharedWorker or cookies; every attempt throws `SecurityError`) or at
its REAL origin, `https://<slug>.<APPS_DOMAIN>` for a published app,
`dev-<16 hex>.<APPS_DOMAIN>` for a dev tunnel, or its session host under
`APP_ASSISTANT_PREVIEW_DOMAIN` for an App Assistant preview.

- **Who gets a real origin:** see the sandbox bullet under "Threat model
  highlights". For an unverified app it is the `appBlocksSameOriginFrames` flag
  (Flipt `app-blocks-same-origin-frames`, created off), so a preview and the
  published app behave alike for the same viewer. While the flag is off for a
  viewer the frame stays opaque, so an app must tolerate storage being
  unavailable. Use `app.storage` for anything that must persist.
- **Shared storage:** an unverified app that declares an `apps:storage:shared:*`
  scope stays opaque even with the flag on. An app that declares shared
  COLLECTIONS (`storage`: a collection with `visibility: shared`, or an import)
  does not: under the flag it runs at its real origin like any other app.
  Documents in a shared collection are written by other users and get no HTML
  filtering, so the app must render them as text. App review holds it to that:
  the shared-content HTML sink check
  (`src/server/services/blocks/shared-html-sink-check.ts`) places a review hold
  on a version whose own source passes a value into an HTML sink (`innerHTML` /
  `outerHTML`, `insertAdjacentHTML`, `document.write` / `writeln`, a computed
  `dangerouslySetInnerHTML`, `v-html`, Alpine's `x-html`, `{@html}`,
  `createContextualFragment`, an
  HTML `parseFromString`, `srcdoc`, `setHTMLUnsafe` / `parseHTMLUnsafe`, Lit's
  `unsafeHTML`), and Approve is refused until a moderator overrides the hold
  with a written reason. For a bundle the platform builds (a root
  `package.json`) it reads the submitted source, not the build output or
  dependencies, so a framework's own HTML handling is never a finding. A bundle
  without one is served as shipped, so every script and markup file it serves
  is read, `dist/`, `build/`, `node_modules/` and tests included (only `.git/`
  is not; a root `node_modules/`, which the build pipeline removes before
  serving, is read anyway rather than resting on that step): library code
  such a bundle vendors can be a finding, which the moderator reads and
  overrides with a reason when no shared value reaches it. That
  check plus text rendering is what keeps injected shared content from
  executing (GATE-2, `shared-content-safety.ts`). It is a pattern check, not a
  proof: script that runs without an HTML sink (a `javascript:` URL in an
  `href`, an event-handler attribute set from data) is not found, so check the
  scheme of any URL taken from a shared document before rendering it.
- **Partitioned:** browser storage (and any service worker) in the frame is
  keyed by the app's origin AND the top-level site, so it is the app's own under
  civitai.com and separate from the same app opened directly or under another
  Civitai site.
- **Not durable:** Safari may evict script-written storage after a period
  without a visit; third-party cookies are unreliable in every browser (the
  frame is cross-site to civitai.com).
- **Previews lose it:** a dev tunnel or App Assistant preview host is minted per
  session, so its storage is gone when the session ends.
- **Service workers:** allowed, scoped to ONE VERSION of the app. The app host
  serves a published app's current version both at `/` and at its version path,
  `https://<slug>.<APPS_DOMAIN>/v/<sha>/`, and serves a service worker script ONLY
  under the current version's path (a worker script requested at `/`, under
  `/assets/` or under another version's path is a 404). It never sends
  `Service-Worker-Allowed`, so a worker's scope is at most `/v/<sha>/`. With the
  `appBlocksVersionedFramePath` flag (Flipt `app-blocks-versioned-frame-path`,
  created off) the run page frames the app at `/v/<sha>/` (sha:
  `AppBlock.currentVersionSha`); off, it frames `/`, where no worker can register.
  - **Register with a RELATIVE URL**: `navigator.serviceWorker.register('./sw.js')`.
    An absolute `'/sw.js'` resolves to the root and gets a 404 (the app keeps
    working, without a worker). Asset URLs need no change: absolute `/assets/…`
    keeps resolving at `/`, which serves the current version.
  - **A stale worker cannot follow a new version.** The new version is framed at
    its own `/v/<new sha>/`, outside the old worker's scope. The old worker is not
    removed (a browser keeps a worker whose update check fails); it lingers,
    controlling only its old path, which the run page no longer frames and which
    the app host redirects to the current version for any request that reaches it.
  - **Takedown stops framing.** Civitai does not frame a taken-down app publicly,
    and the app host answers every path of it with a 404 and
    `Clear-Site-Data: "storage"`. That clears the origin only when a request from
    the page reaches the app host: a worker that serves fully from its cache keeps
    running at its own origin if something still loads it.
  - **Not versioned (yet):** a model-slot frame and the dev tunnel, App Assistant
    preview and moderator review hosts keep their own URLs. The published root
    serves no worker script, so a model-slot frame has no worker.
- **Fixed per mount:** the host decides once when it mounts (a sandbox change
  applies only when the frame navigates), and reads the version-path flag once too, so a flag change takes effect on the
  next mount, not in a frame already loaded.

## Threat model highlights

- **Iframe sandbox** is the primary isolation. Sandbox token allowlist is
  trust-tier gated; a manifest can declare `allow-same-origin` only at the
  `internal` tier. The HOST adds it (`mayGrantSameOrigin` in
  `src/components/AppBlocks/sandbox.ts`, the one rule every host uses) for
  `verified`/`internal`, and for `unverified` only with the viewer's
  `appBlocksSameOriginFrames` flag on — and in every case only when
  `iframe.src` is `https:`, has no port, and its host is the app's OWN frame
  host: `<blockId>.<APPS_DOMAIN>`, a dev tunnel `dev-<16 hex>.<APPS_DOMAIN>`,
  or an App Assistant preview session host under `APP_ASSISTANT_PREVIEW_DOMAIN`
  (so an app is never framed at another app's origin). Never for a review host
  (`review-<sha16>`, and every review mount is refused by `reviewMode` whatever
  its host), never under a root on the embedding site. An unverified app that
  declares an `apps:storage:shared:*` scope stays opaque even with the flag on.
  One that declares shared collections does not, and is held to the review's
  shared-content HTML sink check instead (GATE-2, `shared-content-safety.ts`).
  See "Frame origin and storage" below.
- **CORS** on `/api/v1/block-tokens` is same-origin only (exact-host
  match). Block iframes never call this endpoint; the host page fetches
  and passes the token via `BLOCK_INIT`.
- **CSRF**: closed by the same-origin lockdown. A future change that
  reopens cross-origin issuance must bring its own CSRF mitigation.
- **SSRF**: manifest `iframe.src` and `assetBundleUrl` are lexically
  rejected for private/internal hosts (RFC1918, link-local,
  loopback, IPv6 ULA fc00::/7, encoded IP literals,
  `.internal`/`.local`/`metadata.*` reserved names, IPv6 zone
  identifiers, literal IPs). DNS-rebinding is a Phase 2 fetch-time
  validation concern.
- **Token replay**: per-instance revocation set in Redis. Per-jti
  denylist deferred (heavier infra, equivalent outcome at v1 volumes).
- **Ownership escalation**: `block:settings:*` tokens require caller
  is the install's `installedByUserId` at issuance. The check is
  authoritative at issue time; deleted-publisher installs (FK SET NULL)
  fail closed. ⚠️ The scope family is RETIRED (see the Scopes table), so this
  check still exists in `block-tokens/index.ts` but nothing can reach it —
  the scope cannot be declared, approved or minted.

## BLOCK_INIT contract

The host posts a single `BLOCK_INIT` message once the iframe has loaded AND
the token endpoint has resolved. Matches `@civitai/app-sdk/blocks` v1:

```ts
{
  blockInstanceId: string;
  blockId: string;
  appId: string;
  token: {
    raw: string;                       // RS256 JWT
    scopes: string[];                  // from manifest, e.g. ['models:read:self']
    expiresAt: string;                 // ISO-8601
    buzzBudget?: number;               // only when the token carries ai:write:budgeted
  };
  context: SlotContext;                // slotId + per-surface fields
  settings: {
    publisherSettings: Record<string, unknown>;  // model_block_installs.settings
    userSettings: Record<string, unknown>;       // per-viewer prefs from block_user_settings (e.g. SET_USER_CHECKPOINT)
  };
  viewer: {
    /** @deprecated identity disclosed unconditionally at load — use GET_VIEWER */
    id: number;
    /** @deprecated same — use GET_VIEWER */
    username: string | null;
    signedIn?: true;                   // v2. Literally `true`; ABSENT when anon,
                                       // because an anon viewer has no object at all.
    image?:                            // the viewer's avatar — ONLY when the token
      | { url: string; nsfwLevel: 'pg' | 'pg13' | 'r' | 'x' | 'xxx' }
      | { restricted: true }
      | null;                          // carries `user:read:self`; see "Viewer avatar"
    // NOTE: moderation `status` (ban/mute) is intentionally NOT sent to the
    // iframe in this render-time payload — it's a viewer-privacy leak. A block
    // that needs a fresh, authoritative viewer (incl. `status: 'active'|'muted'`)
    // asks for one: `GET /api/v1/blocks/me` (the default surface — see
    // "Direction" under Routes) or its host-mediated twin, the `useViewer()`
    // hook (the `GET_VIEWER` page-host bridge → `blocks.getMyViewer`). Neither
    // is deprecated.
  } | null;                            // null for anon viewers
  theme: 'light' | 'dark';             // host color scheme AT MOUNT — see "Theme changes"
  renderMode: 'iframe' | 'inline';     // always 'iframe' today (the inline host is a stub)
  storageMode?: 'local-preview';       // dev-tunnel frames only; advisory, grants nothing.
                                       // See BLOCK_HOST_LOCAL_PREVIEW_STORAGE in
                                       // src/components/AppBlocks/blockInitFragmentGate.ts.
}
```

#### Viewer avatar (`viewer.image`, `/blocks/me` `image`)

`GET /api/v1/blocks/me`, its twin `blocks.getMyViewer` (`useViewer()`), and
`BLOCK_INIT.viewer.image` all carry the viewer's avatar, under the same
`user:read:self` scope. One rule decides it, `projectBlockViewerImage`
(`src/server/services/blocks/block-viewer-image.ts`), judged against the token's
OUTPUT ceiling (`blockOutputCeilingFromClaims` — the ceiling a workflow output is
restricted against) and the site's `avatarAtLevel` (`src/server/utils/public-avatar.ts`):

- `{ url, nsfwLevel }` — a scanned profile picture with one known rating inside the
  ceiling. `url` is a CDN url (320 px, single-frame WebP); `nsfwLevel` uses the
  workflow-output vocabulary.
- `{ restricted: true }` — rated above the ceiling (an X avatar in an SFW app), a level
  that is not exactly one rating, not scanned yet, a scan error, or only a legacy
  `User.image` url (never rated). No url, no rating, and deliberately no reason: telling
  the two apart would tell an SFW app that the viewer's avatar is mature.
- `null` — no avatar, or a picture blocked by moderation.

For BLOCK_INIT the token mint computes it (`mintViewerImage` in
`src/pages/api/v1/block-tokens/index.ts`) and both hosts forward it after a shape
check (`projectBlockInitViewerImage`). The key is ABSENT when the token lacks
`user:read:self` (it is not re-sent after a later consent grant — call
`/blocks/me`), for an anonymous viewer, on the review preview, and when the read
fails. The mint reads the avatar from the replica, so just after a viewer changes it
BLOCK_INIT can briefly lag `/blocks/me` (which reads the primary).

#### `viewer.signedIn`, and what "deprecated" means here (v2)

`viewer.signedIn` is the forward-looking MINIMAL viewer signal and the only
viewer field a new block should read: it answers "is someone signed in?", which
is what almost every block actually branches on. It is literally `true` when
present, and **absent for an anonymous viewer** — because an anonymous viewer has
no `viewer` object at all (`viewer: null`). Do not expect `signedIn: false`; it
never appears.

`viewer.id` / `viewer.username` are **deprecated but still sent, and will keep
being sent**. Deprecated because identity reaches the block unconditionally at
load, before the viewer has interacted with it, with nothing recording that it
happened; the replacement is `GET_VIEWER` (`blocks.getMyViewer`), which requires
the block to **ask** — a round-trip gated on the block having declared and been
granted the `user:read:self` scope, self-bound to the token subject, and
rate-limited per block instance. Still sent because the `isValidBlockInitPayload`
guard compiled into already-deployed bundles **rejects the whole payload** without
a numeric `viewer.id` — removing it would blank every deployed block at once.
Same story for `blockId` / `appId`.

⚠️ **Deprecating those two fields does not end identity disclosure — on either
surface.** A BLOCK_INIT carries viewer identity through **three** channels, and
the deprecation covers one:

1. `viewer.id` / `viewer.username` — deprecated (this section).
2. `context.viewerUserId` / `context.viewerUsername` — **full-page surface only.**
   `PageBlockHost` does not project its context, so `BLOCK_INIT.context` on the
   `app.page` surface still carries both verbatim. (The model-slot host _does_
   project, and drops both.) Those page-context fields are deprecated too, but
   nothing has been removed from the wire.
3. `token.raw` — **both surfaces, undeprecated, and not going away.** The block
   token is a plain RS256 JWT, not an opaque handle: its `sub` claim is
   `user:<id>` for a signed-in viewer (see "Tokens" above), so any block can read
   the viewer's numeric id by base64url-decoding a value it was handed — no
   scope, no round-trip, and nothing server-side can observe that it did. This is
   not a bug to be closed: the token _is_ the auth mechanism and the block needs
   it.

So what the deprecation actually buys is narrower than "identity is no longer
disclosed": on the model slot it removes the **username** from the unconditional
payload (the token's `sub` carries only the id), and on both surfaces it turns a
convenient typed field read into a deliberate JWT decode. The token discloses on
exactly the same condition the `viewer` object does — `sub` is `anon` for an
anonymous viewer, precisely when `viewer` is `null`. Treat `GET_VIEWER` as the
**supported** way to learn who the viewer is, and expect the id to remain
derivable from the token regardless.

### Theme changes

`BLOCK_INIT.theme` is the theme **at mount**, and it cannot move afterwards: the
SDK dedupes `BLOCK_INIT` (only the first is honored) and the host deliberately
FREEZES the init URL fragment (`#civitai-block=v1&theme=…`, where that gate is
on) at mount, so a toggle can never re-navigate a third-party frame. The live
value arrives as a host→block push instead:

- **`THEME_CHANGE`** — pushed whenever the viewer flips the site's color scheme,
  carrying `{ theme: 'light' | 'dark' }`. Fire-and-forget; nothing is awaited. It
  is sent only after the first `BLOCK_INIT` has gone out (before that there is
  nothing to talk to). BOTH host surfaces push it — the model slot
  (`IframeHost.tsx`) and the `/apps/run/<slug>` page (`PageBlockHost.tsx`).

Handling it is **optional**: a block on an older SDK has no listener, its
transport drops the message, and it keeps rendering its mount-time theme. A block
that does listen should re-theme in place — the frame is never re-navigated for a
theme change.

### Token refresh

Two flows, both delivering the same wrapped-token shape:

1. **Host-pushed**: when the host refreshes the token (~13 min cadence) the
   iframe receives `TOKEN_REFRESH` with the new `token` object. No user
   action required.
2. **Iframe-initiated**: the iframe sends `REQUEST_TOKEN` and the host answers
   with the current token. Useful right before an expensive orchestrator call.

   🔴 **Send a `requestId`, or you do not get a reply — you get a push.** The SDK
   correlates a `TOKEN_REFRESH_RESPONSE` **strictly** by `requestId`: it resolves
   the pending promise for that id and nothing else, so an uncorrelated response
   has never resolved anyone's `refresh()` (where it appeared to work at all, it
   was the SDK's incidental side effect of snapshotting whatever token rides on
   any `TOKEN_REFRESH_RESPONSE`, while the caller's promise sat there to its own
   timeout). Both hosts therefore branch on what arrived:

   | `REQUEST_TOKEN` payload                                     | host answers with                                                            |
   | ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
   | `{ requestId: '<string>' }` — any string, **`''` included** | `TOKEN_REFRESH_RESPONSE` echoing that exact `requestId`                      |
   | `{}`, no `requestId`, or a non-string one                   | `TOKEN_REFRESH` **push** (no `requestId` — there is nothing to correlate to) |

   An empty-string `requestId` is echoed verbatim. It used to be dropped by a
   truthiness test, which silently turned a legitimate request into an
   uncorrelated response that could never resolve.

   The no-`requestId` case is a **push**, not a reply, because that is what the
   message semantically is: a host-initiated rotation. It arrives on the same
   handler as flow 1 above — which was the only path that ever actually delivered
   a token in that case — instead of putting an unanswerable
   `TOKEN_REFRESH_RESPONSE` on the wire for the SDK to discard.

### Block↔host message inventory

Blocks do **not** call the orchestrator directly. Generation, and every other
capability reached over this bridge, is **host-brokered**: the iframe posts a
typed message to its host, the host performs the action server-side against a
block-token-authed tRPC mutation (which re-verifies the JWT and re-checks
scopes/maturity), and the host posts the reply back. This keeps the block token
in POST bodies (never in a GET URL) and keeps policy enforcement on the platform
side of every call.

⚠️ **This bridge is not the general way to reach civitai — the API is** (see
"Direction" under Routes). A capability belongs here when **only the host can do
it**: open host chrome (resource picker, Buzz purchase, consent confirm), sign
the viewer in, download, navigate or resize the host page, or push a host signal
(theme, visibility). Plain data movement belongs on `/api/v1` plus the
orchestrator — including where a bridge message for it already exists, in which
case the two are twins and both are supported. Do not add a new bridge message
for something the API could serve.

**The single source of truth for the message set is
`src/components/AppBlocks/hostHandlerParity.ts`** — a compile-time-enforced
inventory of every block→host message, which hosts must handle it, and whether
it is REQUEST-style (awaits a `*_RESULT`/ack reply — an unhandled one hangs the
block) or fire-and-forget. For a request it also records the top-level payload keys
of the success and error replies (`replyKeys` / `errorKeys`), which the host tests
check against real replies. Rather than duplicate a list here that will re-drift,
read that file. As of this writing the families are:

- **Lifecycle** (fire-and-forget): `BLOCK_READY`, `BLOCK_ERROR`, `RESIZE_IFRAME`.
- **Auth / consent**: `REQUEST_TOKEN` (→ `TOKEN_REFRESH_RESPONSE` when it carried
  a string `requestId`, else a `TOKEN_REFRESH` push — see "Token refresh"),
  `REQUEST_SIGN_IN`, `REQUEST_CONSENT`.
- **Viewer**: `GET_VIEWER` (→ `VIEWER_RESULT`) — the viewer self-read ("who am
  I") backing the SDK `useViewer()` hook, host-mediated via the
  `user:read:self`-gated `blocks.getMyViewer` mutation (token-`sub`-bound
  server-side). The host-mediated **twin** of `GET /api/v1/blocks/me`, not its
  successor: a viewer read is data movement, so the REST route is the default
  surface and both stay (see "Direction" under Routes). Page host only today.
- **Workflows** (REQUEST-style, host-brokered via `blocks.submitWorkflow` /
  `estimateWorkflow` / `pollWorkflow`): `SUBMIT_WORKFLOW`, `ESTIMATE_WORKFLOW`,
  `POLL_WORKFLOW`, `CANCEL_WORKFLOW`, `RUN_TRAINING` (→ `TRAINING_RESULT`) and
  `RUN_CONFIRMED_STEP` (→ `CONFIRMED_STEP_RESULT`), the last two page host only — see
  "Training runs" and "Confirmed steps". `PREPARE_TRAINING_DATASET` is removed: the page
  host answers it with `TRAINING_DATASET_RESULT { requestId, error: 'removed' }`.
- **Reactions** (REQUEST-style, both real hosts, `social:react:self`, image only):
  `SET_ENTITY_REACTION` (→ `ENTITY_REACTION_RESULT`) and `GET_ENTITY_REACTIONS`
  (→ `ENTITY_REACTIONS_RESULT`), host-brokered via `blocks.setReactionFromApp` /
  `blocks.getReactionsForApp`. On the bridge because only the host can do it: both
  procedures require the viewer's own signed-in session to be the token's `sub`, which a
  block cannot present. Each id needs the `reactTicket` a block image endpoint served.
- **Buzz**: `OPEN_BUZZ_PURCHASE` (host-mediated purchase) and `GET_BUZZ_BALANCE`
  (per-account balance read — see below).
- **Resource pickers** (host chrome so the iframe only learns the resources the
  user picked): `OPEN_CHECKPOINT_PICKER` (model slot) and the wider
  `OPEN_RESOURCE_PICKER` (page host only). `SET_USER_CHECKPOINT` persists to
  `block_user_settings` (model-bound installs only).
  `OPEN_RESOURCE_PICKER` answers `{ requestId, selected? }` with one resource. With
  `multiple: { max }` (LoRA-family types only; `max` above 5 is clamped to 5, the
  `additionalResources` cap) it answers `{ requestId, selectedResources }` instead:
  the picked resources in pick order, `[]` on dismiss. `multiple` with a
  Checkpoint, or a `max` that is not a whole number of at least 1, is answered
  with `{ requestId, error }` and the picker does not open.
- **Image picker** (host chrome over the viewer's own library; page host only, no
  scope): `OPEN_IMAGE_PICKER` (→ `IMAGE_PICKER_RESULT`) lets the viewer pick from
  images they posted and images they made with the on-site generator. The app
  never lists the library; it receives only the pick. Request
  `{ requestId, sources?, multiple?, publicOnly? }`: `sources` is a non-empty list of
  `'posted'` / `'generated'` (omitted = both), `multiple: { max }` asks for
  several (`max` above 20 is clamped to 20), and `publicOnly: true` lists posted
  images only from posts that are not `Private` (for an app handing the pick to a
  surface everyone sees, such as an App Store card, which refuses an image from a
  Private post; generated images are unaffected; omitted or `false` lists as
  before). A single pick answers
  `{ requestId, selected? }` (no `selected` on dismiss); a multi pick answers
  `{ requestId, selectedImages }` (`[]` on dismiss). An invalid `sources` or `max`,
  or a `publicOnly` that is not a boolean, is answered `{ requestId, error }` and
  the picker does not open. Each pick is
  `{ source, url, width, height, nsfwLevel, imageId? }`. `imageId` is present for
  a posted pick only (a generator output has no `Image` row). `nsfwLevel` is never
  0 and may be a mature level.
  What is listed is decided by the host, and the ceiling is the **viewer's own
  browsing level** on the current domain, not a fixed SFW ceiling (a product
  decision: the viewer is choosing among their own images). Posted: the viewer's
  own images in a published post, scan complete, with no `needsReview` /
  `tosViolation` / `poi` / `minor` flag, rated at a level their browsing level
  includes; an unrated image (level 0) is not listed. With `publicOnly`, the post
  must also not be `Private` (`publicPostImageWhere`, the Prisma form of the
  store's `IMAGE_POST_PUBLIC_SQL`; the picker keeps `publishedAt <= now`, the
  store `< now()`). The rule is one query
  filter (`postedPickableWhere`), and the level is read server-side from the
  session and request domain (`getRequestBrowsingLevel`), never from the input.
  Generated: the viewer's succeeded generator image outputs as the generator
  lists them, whose rating maps to one known level their browsing level
  includes; an unrated or unrecognised rating is not listed.
  A posted pick's `url` is an image-CDN rendition and `width`/`height` are the
  size that rendition is **requested** at. The CDN normally serves exactly that,
  but can answer with the original while a rendition is not ready. The width is
  the widest CDN rung at which both sides fit the generation source-image bounds
  (64..2048); an image no rung fits is not listed. A generated pick's `url` is the
  generator's own output URL and may be time-limited.
  The grid loads further pages on scroll, but stops doing so by itself after
  `MAX_EMPTY_AUTO_PAGES` consecutive pages add nothing pickable, or after a page
  fails, and offers a button instead. Review mode and a block that is not ready
  answer as a dismissal, and a signed-out viewer is offered sign-in. Logic:
  `src/components/AppBlocks/imagePickerLogic.ts` and
  `src/server/services/blocks/block-image-picker.logic.ts`.
- **Media upload** (page host only, no scope): `OPEN_MEDIA_UPLOAD`
  (→ `MEDIA_UPLOAD_RESULT`) uploads an image, video or audio file as a PRIVATE
  generation input, an orchestrator consumer blob. Nothing is published: no
  `Image` row and no public scan; the orchestrator scans the generation output.
  This is how media reaches a step input, since inline data URIs and base64 there
  are refused (`src/server/schema/blocks/inline-media.ts`). Request
  `{ requestId, kind, purpose: 'generationSource', bytes?, mimeType? }`. Without
  `bytes` the host opens its own picker; with `bytes` (an `ArrayBuffer` the app
  made: canvas, crop, MediaRecorder) it uploads with no modal, only for a block
  holding a token, at most 8 uploads and 128 MB per 60 s. Content is judged by
  magic bytes: image PNG / JPEG / WebP (at most 24 MB, resized into 64..2048 and
  re-encoded as JPEG), video MP4 / WebM and audio MP3 / WAV / WebM (at most
  64 MB); a declared `mimeType` must match the content.
  Video and audio must decode in a media element, and video needs a video track.
  The answer is `{ requestId, selected? }` with
  `{ url, kind, mimeType, sizeBytes, width?, height?, durationMs? }`, no `selected`
  on dismiss, or `{ requestId, error }`. Review mode and a block that is not ready
  answer as a dismissal. `OPEN_IMAGE_UPLOAD` is unchanged for its existing modes; its
  `purpose: 'trainingData'` mode is described under "Training runs". Logic:
  `src/components/AppBlocks/mediaUploadLogic.ts` and `mediaUploadRun.ts`.
- **Batch media upload** (page host only, no scope, behind the
  `app-blocks-batch-media-upload` flag): `OPEN_MEDIA_UPLOAD_BATCH`
  (→ `MEDIA_UPLOAD_BATCH_RESULT`) uploads many files the app already holds (a
  dataset to caption, say) as private generation inputs, behind ONE confirm in
  host chrome ("Upload 80 images (312 MB) for <app>?"). Request
  `{ requestId, purpose: 'generationSource', items: [{ kind, bytes, mimeType? }] }`,
  1 to 1,200 items and at most 10 GB in total. Each item is checked exactly as an
  `OPEN_MEDIA_UPLOAD` bytes upload is, before the confirm, and a refused item is
  answered for that item only; nothing uploads until the viewer confirms. There is
  no per-minute window: the host uploads at most 3 files at a time, and the
  server charges a per-viewer daily quota across all apps (1,200 files and 10 GB
  per UTC day) when the batch starts. The byte half is charged on the sizes the
  host declares (the bytes go straight to the orchestrator, whose own per-file
  limits apply); the file count is enforced by the server, which mints at most
  three upload URLs per declared file (a first try, one upload retry, and a
  spare for a URL whose answer was lost); recording a file is idempotent. The host reads its current block token for
  every call, so a batch can outlive the token it started with. Every upload URL is minted with the
  viewer's own orchestrator token, so every file gets the orchestrator's content
  scan, and a blocked file is answered as an error for that item. Each batch is
  recorded for moderators (`app_block_upload_batches`: viewer, app, file count,
  size, the blob keys, and an `expires_at` 30 days after it started; a file whose
  record still fails after 3 attempts is answered as an error and can be missing
  from the row), viewable in
  the moderator app under Audit → App Upload Batches. The answer is
  `{ requestId, results, expiresAt }` with one `{ index, selected }` or
  `{ index, error }` per item, `{ requestId }` when the viewer declined (or in
  review mode / not ready), or `{ requestId, error }` when the whole batch was
  refused. The files keep the orchestrator's default consumer-blob retention,
  so they are kept for at least 30 days (`expires_at` is that lower bound, not
  a deletion time; nothing pins a file's expiry yet). Logic:
  `src/components/AppBlocks/mediaUploadBatchLogic.ts` and
  `src/server/services/blocks/media-upload-batch.service.ts`.
- **Model file contents** (page host only, no scope, session-authed): the host
  resolves the file as the signed-in viewer through the site's download gate,
  fetches it in the viewer's tab and posts back only parsed content; the app never
  sees the signed URL. No download is counted. Review preview refuses both with
  `forbidden`. The model slot has no handler, so a request there waits for the
  SDK timeout.
  - `GET_WILDCARD_PACK { requestId, modelVersionId }` (→ `WILDCARD_PACK_RESULT`):
    a `Wildcards` version's prompt lists.
  - `GET_RESOURCE_FILE { requestId, modelVersionId, fileId? }`
    (→ `RESOURCE_FILE_RESULT`): a `Workflows` / `ComfyWorkflows` version's graph
    file. Without `fileId` the server picks a `.json` `Config` file, then a `.zip`
    `Archive`, then the lowest file id. The answer is
    `{ requestId, file: { meta, entries, truncated } }` with
    `meta { modelId, modelVersionId, fileId, fileName, modelName, versionName, creatorUsername }`
    and `entries [{ path, format, graph }]`, or `{ requestId, error }` with `error` one
    of `not-found`, `forbidden`, `unauthorized`, `too-large`, `parse-failed`, `busy`,
    `rate-limited`. A `.json` file is one entry; a `.zip` gives one entry per `.json`
    inside it, at most 20 (`truncated` is then true, and also when an entry was too
    large or not valid JSON). `format` is `api` when every top-level value has
    `class_type` and `inputs`, `ui` when there is a `nodes` array, else `unknown`.
    Caps: 32 MB before download (counted as the body streams), 4 MB per JSON entry,
    16 MB inflated in total; 30 requests a minute per user (moderators are not
    limited) and 3 at once per tab (`busy`). The whole request (resolve, fetch,
    parse) answers within 110 s, inside the SDK's 120 s timeout; past that it
    replies `parse-failed` and frees its slot. The bridge is narrower than the
    download gate: drafts are refused to everyone (owner included), and a version
    under any active paid-access gate (early access or permanent paid access) or
    with downloads disabled is refused to everyone but the owner (buyers and
    moderators included), all as `not-found`. A non-owner, moderators and
    Private-access grant holders included, gets only public files of an
    open-access (`Public` or `Unsearchable`), non-POI version. A transient storage
    failure is `parse-failed`, so the block can retry. `forbidden` is the viewer's maturity ceiling, checked after the
    download gate. Logic: `src/server/services/resource-file.service.ts`,
    `src/components/AppBlocks/resourceFileParse.ts` and `resourceFileHost.ts`.
- **App Storage** (per-app KV; `apps:storage:*` scopes): `APP_STORAGE_GET` /
  `_SET` / `_DELETE` / `_LIST` / `_QUOTA`.
- **Navigation**: `NAVIGATE` — page host only; the model slot intentionally does
  not bridge it (an embedded panel navigating the host away is out of remit).
- **Analytics**: `TRACK_EVENT` — fire-and-forget (no reply), forwarded by both
  real hosts to the custom-events ingest; see "Custom events" below.

`SUSPEND` / `RESUME`, `TOKEN_REFRESH` (see "Token refresh") and `THEME_CHANGE`
(see "Theme changes") flow the other direction (host→block), which is why they
are absent from that inventory — it covers block→host only. The SDK degrades
gracefully when a host does not handle a fire-and-forget surface, and a block
that ignores a host→block push is equally fine.

### Custom events

The events an app may send are declared in the manifest's optional
`analytics.events` and validated at submit by `parseManifestAnalytics`
(`src/shared/constants/block-analytics.constants.ts`). A property is an `enum`
of declared string values, a `number` or a `boolean`; there is no free-text type.
The moderator review screen shows the declaration in an "Analytics events" card
(`ManifestAnalytics` in `src/components/Apps/OnsiteReviewModal.tsx`): every
event with its description, properties, types and enum values, or the parser's errors if it
does not validate.

`POST /api/track/block-event` (`src/pages/api/track/block-event.ts`,
`src/server/services/blocks/block-event-ingest.service.ts`) records them in the
`appBlockEvents` ClickHouse table
(`src/server/clickhouse/migrations/2026-10-10-app-block-events.sql`, applied by
hand before the route deploys).

- **The hosts forward them.** `IframeHost` and `PageBlockHost` handle
  `TRACK_EVENT` and queue one row per event in `blockEventBeacon.ts`, stamping
  `appBlockId` and `blockInstanceId` from their own props (the page's `page_…`
  id on the page host, the install's instance id in a model slot); the block's
  payload supplies only `eventName` and `properties`, which are forwarded as
  given for the server to classify. `TRACK_EVENT` does not count against the
  bridge's shared inbound limit, so a block's events cannot rate-limit its own
  requests. The queue flushes every 10 s, at 50 rows, and on `pagehide` /
  `visibilitychange` (hidden), in POSTs of at most 50 rows and 32 KiB; a
  page-exit flush sends one body at most, and an event larger than a body is
  dropped. Each host mount may send 10 events a second and 500 in all, so a
  remount (a new page or app) starts a fresh budget and two mounts of one app
  do not share one. A moderator's review preview forwards nothing. Nothing is
  retried, and client-side drops are not counted.

- **Declared events only.** A row is checked against the app's APPROVED manifest.
  An event the manifest does not declare is stored as one `__undeclared__` row
  with no properties, so the owner can see that events are being dropped without
  the name the caller chose ever being stored. An undeclared property, or a value
  of the wrong type or outside an enum's declared values, is stripped and the
  rest of the row is kept. An app that is not approved has its rows dropped.
- **Identity is the server's.** The body carries the app id, the block instance
  id, the event name and its properties, and nothing else is read from it. The
  viewer comes from the session, the time from the server clock, and `isOwner`
  from whether the viewer is on the app's team: its owner or an accepted
  collaborator (the same seats that can open the app's analytics panel). The
  team is cached for up to five minutes per process, so a collaborator who was
  just added or removed is reflected after that; rows already written keep the
  flag they were written with. A block instance id that is
  not shaped like a platform id (for a page, not that app's own page id) is
  stored empty.
- **Unique viewers are signed-in viewers only.** Each row carries a `viewerKey`:
  a hash of the user id for a signed-in viewer, and `0` ("unknown viewer") for
  a signed-out one. Nothing derived from a client address is stored for
  signed-out viewers; their activity is reported as event counts, never as
  unique viewers.
- **Private runs are excluded.** A private run is of an app that is not
  approved, and those rows are dropped. The impression writers' server-derived
  predicate is also consulted, for an app that has just left the approved set.
- **A public beacon.** Like the impression beacon it is same-origin but
  unauthenticated, so anyone can post events for an approved app. The
  declared-only filter bounds what can be stored, and a per-process budget per
  client address and app bounds how much each process accepts. The address is
  used in memory for that budget only and is never stored.
- **Only a deployment that says it is production writes.** A write needs
  `CIVITAI_DEPLOYMENT_ENVIRONMENT=production` (exact value) and no
  non-production signal (`IS_PREVIEW`, a cache-key namespace). Every other
  deployment, including one where the variable is unset, runs the same
  validation and skips the insert.
- **Counts**: `civitai_app_block_custom_events_total{outcome}` (no per-app
  label; the per-app breakdown is the table).

**The owner panel.** The app analytics panel (`AppAnalyticsPanel.tsx`) has a
"Custom events" card, read by its own procedure, `blocks.getMyAppCustomEvents`, for
one app (`src/server/services/blocks/app-custom-events.service.ts`). It has the same
scope, flag gate, ownership check and date range as `getMyAppAnalytics`. The team
(owner and accepted collaborators) sees aggregates only, never rows:

- every event the app's manifest declares, including ones never sent, with its
  event count, **signed-in viewers** (distinct signed-in viewers only; signed-out
  activity appears as an event count) and signed-out events;
- for a selected event, its series and a property breakdown: a count per declared
  enum value, count / sum / average / median / p95 for a number, and a true /
  false split for a boolean. Each covers only the events that carried the
  property;
- a banner when events arrived under names the approved manifest does not
  declare (`__undeclared__` rows).

The team's own activity (rows with `isOwner`: the owner or an accepted
collaborator was signed in, including dev-tunnel testing) is excluded by
default, from the drop count too; an "Include team activity" toggle adds it.
Rows written before collaborators were counted are flagged for the owner only,
so a collaborator's earlier activity still shows with the toggle off. Counts are
exact (there is no small-count suppression) and are lower bounds, since
client-side drops are never recorded. A ClickHouse failure shows "couldn't
load", never a zero.

### Buzz and per-account spend

Civitai Buzz is split into spendable pools — **blue** (purchased), **green**
(earned), and **yellow** (creator-program) — and blocks are per-account aware:

- **Read balance**: the host answers `GET_BUZZ_BALANCE` from the block-token-authed
  `blocks.getMyBuzzBalance` mutation, which returns `{ blue, green, yellow }` for
  the token's subject (other account types — red / cash / creator-program — are
  omitted). This backs the SDK `useBuzzBalance()` hook + the account picker.
  **Declare `buzz:read:self`** — this read requires it, like every other
  host-mediated buzz read. It used to be scope-free (gated on an authoring
  capability instead); that capability gate was removed from the runtime, and the
  user's own scope grant is the authority now. A token without the scope gets
  `block lacks buzz:read:self scope`.
- **Choose the funding pool**: a workflow body may carry `accountType`
  (`blue | green | yellow`) — top-level on `textToImage`, on both `kind: 'step'`
  arms (registered `step` id and pass-through `$type`) and once per
  `kind: 'workflow'` body (the orchestrator takes one currency list per workflow,
  so there is no per-step pick); under `params` on a `customComfy` recipe. It is
  honored **preferred-first**: the picked pool goes first and the rest of the
  app's allowed pools stay as fallback (an SFW app allows blue and green, a
  mature app blue and yellow), so a pick never widens the maturity policy. An
  out-of-set pick is a BAD_REQUEST on the estimate and the submit alike; absent →
  Auto, blue first (see `resolveBlockCurrenciesForAccount`). The estimate prices
  the same order the submit drains (the `customComfy` recipe estimate has no
  price quote but refuses a disallowed pick the same way). A confirmed step quote
  is bound to its pool: submitting it with a different `accountType` is refused
  as a changed body, and its consent dialog names the order ("Paid from Yellow
  Buzz first, then Blue."); with no pick the dialog has no pool line.
  A pick does **not** guarantee an unrestricted output: when the picked pool
  cannot cover the job the fallback pays, and a fallback to blue can still leave a
  mature output restricted.
- **Which pool actually paid**: the workflow status snapshot carries
  `spentAccountType` — the `accountType` of the largest _realized_ debit — so a
  block can attribute spend after the fact (internal-only accounts are omitted).

### The per-call budget

Every token carrying `ai:write:budgeted` also carries `buzzBudget`, the most one
single-step call may cost. A multi-step call (`kind: 'workflow'`, up to 8 steps) is bounded
as a whole: its total price, author fee included, may not exceed the budget times its step
count, nor `BLOCK_WORKFLOW_MAX_BUZZ_PER_CALL` (8,000 Buzz) whatever the budget. That total
is not divided per step, so one step may use more than the budget. The bound is on the
quoted price: a chained workflow can bill above its quote, and the settle then corrects the
cap counters up. A multi-step call the
orchestrator cannot price is reserved at that ceiling, and each step's timeout is an equal
share of it. The app declares it in its manifest (`page.buzzBudgetPerGen`); the mint clamps it to
`BUZZ_BUDGET_CAP` (5,000 Buzz) and uses `BUZZ_BUDGET_DEFAULT` (1,000 Buzz) when the manifest
declares none. Both live in `src/shared/constants/block-scope.constants.ts` and apply to
install, hub, dev, review and private-run tokens alike. The viewer consents to the scope,
not to this number, and is not asked again per call.

The mint response reports the budget the token carries (`buzzBudget`, absent when the token
carries no spend scope). The model-slot host forwards that value to the block as `token.buzzBudget`
on `BLOCK_INIT`, `TOKEN_REFRESH` and the `REQUEST_TOKEN` reply; it does not work the number
out from install settings, which are not all visible to the client. The page host does not
send `token.buzzBudget`.

It bounds one call only. The aggregate ceilings below and the review, private-run and
dev-session caps are checked separately on every submit, and some are lower than the
per-call cap: a call inside its budget is still refused when it would take the running
total past the aggregate it reserves against.

### The user's per-app spend limit (consent budget)

A viewer who grants `ai:write:budgeted` may also set a **daily Buzz limit for that
one app**, stored on their grant row (`app_user_scope_grants.buzz_budget_per_day`).
It is the only one of the three spend ceilings the user chooses:

| Ceiling                     | Scope of the key                  | Who set it   |
| --------------------------- | --------------------------------- | ------------ |
| Platform per-user daily cap | one user, ALL their apps          | the platform |
| Per-app aggregate cap       | one app, ALL its users            | the platform |
| **Consent budget**          | one (user, app) pair, per UTC day | **the user** |

- **Both apply; the tighter one binds.** The consent budget is bounded above by the
  platform per-user daily cap, so it can only ever narrow. `null` (the default, and
  the state of every grant made before the field existed) means "no limit of my own"
  and behaves exactly as it did before.
- **Set at consent time** in the permission modal (shown only when the scope being
  granted is `ai:write:budgeted` — a limit next to "read your username" bounds
  nothing), and **changed, cleared or simply read afterwards** on
  **Apps → Permissions** (`/apps/activity`). Both write through
  `blocks.grantScopes`, whose `buzzBudgetPerDay` input has three distinct states: a
  number sets/replaces, `null` clears, and an **omitted** key leaves the stored value
  alone (so re-consenting to an unrelated scope can never wipe a limit).
- **What an app sees when it binds.** The submit is refused before any spend with a
  `failed` snapshot whose error names the user's own number — e.g. `app Buzz limit
reached: 400 already spent today by this app on your behalf, this generation may
cost up to 150, your limit for this app is 500`. Unlike the platform per-app cap
  (a platform secret), this ceiling is the user's own setting, so telling the app is
  what makes the rejection actionable: surface it and let the user raise the limit.
- **Post-paid jobs reserve the CEILING and settle to actual**, on this counter exactly
  as on the platform one — so a job that reserves 5,000 and bills 200 gives back 4,800
  when it reaches a terminal state.

### Private and unpublished resources, and the `ecosystem` field

An app-built step or workflow that names a Private or unpublished (not Published) version has its
output capped at PG-13 with mature content refused, as `kind: 'textToImage'` is for any private
generation; `checkAppStepResources` returns that cap as `capOutput`.

<!-- @stopgap: app-step-ecosystem-cap (this paragraph and the heading's "and the `ecosystem` field") -->
A step's `ecosystem` field can cap it the same way, whether or not the step names a version.

### Generation input images (`kind: 'textToImage'`, `kind: 'step'` and `kind: 'workflow'`)

An image a generation input names must be an image stored on Civitai that has finished its
scan and may be used as a source, the viewer's own uploads included. For `kind: 'textToImage'`
that is each `sourceImage` / `sourceImages` entry.

- **Still being scanned.** An upload whose scan has not finished is refused by the estimate
  and the submit with a failed snapshot whose `errorCode` is `'source-scan-pending'`, before
  anything is reserved. Retry once the upload's scan completes: with `OPEN_IMAGE_UPLOAD`
  `asyncScan`, wait for the `scanned` verdict before using the image as a source.
- **Not usable as a source.** An image the scan did not clear is refused with
  `that image can’t be used as a generation source`. Choose a different image.
- **External hosts.** Image urls on hosts outside Civitai are being phased out of
  generation inputs; upload the image instead. Free text in a chat step's messages and tool
  schemas is not an image input.

### Prompt refusals (every generation `kind`)

When the site's prompt check refuses a generation submit's prompt, on any `kind`, the submit
returns the refusal as a failed snapshot an app can branch on, before anything is quoted or
reserved. This is the same over the bridge and over `POST /api/v1/blocks/workflows/submit`, which
answers `200` with the snapshot where it used to answer `400`:

- `errorCode: 'prompt-policy-refused'`: the check refused the prompt. `error` is the refusal
  reasons (`Your prompt was flagged: …`) and nothing else; show it and stop. Resubmitting the same
  prompt, or retrying it on another model, is refused again.
- `errorCode: 'prompt-check-unavailable'`: the check could not run. Nothing was submitted or
  charged. Retry no sooner than 30 seconds later, at most 3 times.

A stored refusal records the App Block that submitted it, so moderators reviewing it see that an
app sent the prompt. The submit-failure metric counts these as `prompt_refused`.

### Publishing to the shared grid (`PUBLISH_GENERATION_OUTPUTS`)

An app can publish outputs of its own workflows to its shared grid, on the page host only. The
host asks the viewer first, and only an explicit click publishes. For one workflow, request
`PUBLISH_GENERATION_OUTPUTS { requestId, workflowId, imageIndexes? }`. On a host whose
`BLOCK_INIT.capabilities` lists `publishBatch:v1`, request
`PUBLISH_GENERATION_OUTPUTS { requestId, items: [{ workflowId, imageIndexes }] }` for up to 20
workflows under one confirm, which states how many outputs it publishes. The answer is
`PUBLISH_RESULT { requestId, result?, error? }`; the server half is
`blocks.publishGenerationOutputs`.

- **Indexes, not urls.** `imageIndexes` are positions in the `outputs` list
  `queryAppWorkflows` returns. For a single workflow they may be omitted, which publishes every
  available output that is not restricted; every batch item must name them. The server
  resolves and fetches the media itself.
- **All checks before any fetch.** Every workflow must be the app's own and every named output
  usable. In a batch, one workflow that fails refuses the whole batch, and the error names it.
  A batch publishes at most 20 outputs in total; more is refused, not truncated.
- **Result.** `result.imageIds` lists the new images. A batch also returns
  `result.items[i] = { workflowId, published: [{ index, imageId }], failedIndexes }`, in
  request order. Fetching is best effort per output: the call fails only when every output
  failed.
- **Rows.** Each output becomes a bare image (no post) at default ingestion, so it is scanned.
  The publish rate limit counts outputs, charged before anything is fetched.
- **Without asking (flag `app-publish-standing-consent`).** A viewer can opt in per app from the
  confirm; the host then calls `blocks.publishGenerationOutputsStanding` instead. It needs the
  opt-in on the app's current approved version over a live spend grant, a token whose
  `runningVersionSha` is that version, and workflows submitted on the same app load (its
  `mountId`; a token without one, under that token). A
  BAD_REQUEST goes back to the block; any other refusal falls back to the confirm.
- **Kind.** Each available entry of the `outputs` list `queryAppWorkflows` returns carries
  `kind: 'image' | 'video'` when the orchestrator declared one (optional; `POLL_WORKFLOW`
  snapshots do not carry it). The confirm uses it to say what is published ("1 image",
  "3 clips"). When any selected output has no reported kind, the confirm gives the count alone.

### Private generation sources (`PERSIST_GENERATION_SOURCE`)

An app can keep one of its own finished generation outputs as a private, scanned source and
feed it back into a later workflow (img2img, a reference image), the page host only.
Request `PERSIST_GENERATION_SOURCE { requestId, workflowId, imageIndex }`; the answer is
`GENERATION_SOURCE_PERSISTED { requestId, result?: { url, width, height, imageId, ready },
error? }`, on every path. The server half is `blocks.persistGenerationSource`.

- **No confirm, nothing shared.** No host dialog opens. The image is stored for the viewer
  with no post and is stamped `blockGenerationSourceAppId`, which the app's shared grid
  (`getImagesByIds`), the post-from-app `published` source and the "Published with" credit
  do not accept. Use `PUBLISH_GENERATION_OUTPUTS` to put an output on the shared grid.
- **Gates.** The app needs `ai:write:budgeted` and the signed-in viewer must be the token's
  subject, as for publishing. The workflow must be the app's own (its `block_workflows` row
  and app tag) and finished; unlike publishing, there is no stand-in for a missing row on a
  dev-tunnel preview. `imageIndex` indexes the same output list
  `queryAppWorkflows` returns; an index out of range, or an output that is not available,
  is refused.
- **Scanned.** The output is re-stored on Civitai (downscaled to fit 2048 px if larger; an
  output under 64 px is refused) and goes through the normal image scan. The whole call has a
  30-second budget: a fetch or store still running at the end of it is stopped and answered
  with `the generation output took too long to save — try again`, and nothing is written. What
  is left of the budget is spent waiting for the scan. Expect the reply within about 30 seconds
  plus the workflow lookup; set the request timeout well above that. `ready: true` means a generation will accept `url` now;
  `ready: false` means the scan has not finished yet: call again with the same
  `workflowId` and `imageIndex`, which returns the same image without storing another, or
  submit later (a submit before the scan finishes is refused with `'source-scan-pending'`).
  An output the scan blocks, or holds for review, is answered with an error.
- **`url`, `width`, `height`** are in the shape a workflow's source image takes
  (`image.civitai.com`, 64..2048 px).
- **Limits.** 60 per hour per viewer, moderators included, and at most 2 calls in flight per
  viewer (a third is refused at once, and spends nothing of the hourly 60). The model slot
  host answers with an error. Review
  mode and a block that is not ready are answered with an error.
- Not available on App Assistant dev-tunnel previews yet: they have no `block_workflows`
  row, which this bridge requires.

### Picked generation sources as scanned rows (`app-block-source-scanned-rows`)

A source the viewer uploads through `OPEN_IMAGE_UPLOAD { purpose: 'generationSource' }`
(`useImageUpload({ purpose: 'generationSource' })`) or a single `OPEN_MEDIA_UPLOAD` image is
uploaded as a private consumer blob, as before. While the `app-block-source-scanned-rows`
flag is on, the generation gate refuses an orchestrator url from an app, so the host then has
`blocks.persistUploadedGenerationSource` copy that blob into a private, scanned row, through
the same writer as `PERSIST_GENERATION_SOURCE`, and replies with that row instead:

- **Reply.** The same `{ url, width, height }` (an `image.civitai.com` url, 64..2048 px), plus
  `imageId` and `ready` with the same meaning as above. A scan that blocks or holds the image
  is an upload error; the app gets no image. With the flag off the reply is the blob, as
  before, with no `imageId` or `ready`. An SDK that predates the two fields passes them
  through or ignores them; its source still works, and a submit before the scan finishes is
  refused with `'source-scan-pending'`.
- **Which path.** The host asks `blockImageUpload.generationSourceUsesScannedRows`, which reads
  the gate's own flag, after the upload. If that query fails (a pod without it, mid-rollout),
  the host asks for the copy anyway: the copy is refused while the flag is off, so a copy that
  succeeds is the reply, and a refused one leaves the blob. The gate stays the authority, so
  this never admits an unscanned source while the flag is on.
- **Gates.** The app needs `ai:write:budgeted`, the signed-in viewer must be the token's subject
  and Apps must be on for them, as for `PERSIST_GENERATION_SOURCE`. With the flag read as on, an
  app without the scope gets an upload error (never the blob). When the query failed, any
  refused copy (the scope, a limit) leaves the blob, which the gate refuses at submit if the
  flag is on. The url must be a consumer blob on the orchestrator host, as the upload returns it. The row
  is the viewer's own, at a fresh key, not on the shared grid and not postable.
- **Limits.** The same sizes as `PERSIST_GENERATION_SOURCE`'s, in buckets of its own: 60 per
  hour per viewer and at most 2 in flight, plus the per-user 60/h request limit.
- **Not covered.** `OPEN_MEDIA_UPLOAD_BATCH` images and `trainingData` uploads are still blobs.
  Training data is not a generation input. Batch images are refused by the gate while the flag
  is on.

### Inline ComfyUI graphs (`kind: 'customComfy'`, `mode: 'inline'`)

Some nodes are refused in an inline graph, by the estimate and the submit alike, with a
failed snapshot whose `errorCode` is `'inline-node-refused'`, before anything is reserved.
The check matches node class and input names and fails closed: a node whose name looks like
a path, folder or loader node is treated as one.

- a node that reads or writes a file path or directory, whatever the path's value;
- a loader that takes an input from another node instead of a literal value. The model,
  CLIP, LoRA, hook and strength inputs of the LoRA, hook, hypernetwork and diff-ControlNet
  loaders may still be linked;
- a loader input that names a local file or an upload key, or a URL that is not a public
  `https` address. Upload the media and pass its URL.

### Training runs (`kind: 'training'`)

A page app can train a LoRA (ai-toolkit engine) on images the viewer uploads, through
the same upload path and dataset shape as the Training Studio. Behind its own fail-closed
flag, `app-blocks-training-kind`. Page tokens only: dev, dev-tunnel and review-sandbox
tokens are refused, and so is an editor's read-only private run. The app owner's own
private run is allowed, under the private-run Buzz cap.

**Prerequisites.** The app is a page app (`/apps/run/<slug>`); the model slot has no
training bridge and answers `RUN_TRAINING` with an error. The manifest declares
`ai:write:budgeted`, and the viewer has granted it. `app-blocks-training-kind` is on for
the viewer, and the viewer is signed in. Steps 2–3 check these server-side.

1. **Upload** — `OPEN_IMAGE_UPLOAD { requestId, purpose: 'trainingData' }` opens a host
   modal where the viewer picks up to `BLOCK_TRAINING_DATASET_MAX_ITEMS` (50) PNG, JPEG or
   WebP images; each is uploaded as a consumer blob, as the Training Studio does. The
   reply is `IMAGE_UPLOAD_RESULT { requestId, selected: { images: [{ url, air }] } }`, or a
   bare `{ requestId }` when the viewer cancels. The host remembers every key it uploaded
   for the block; step 3 refuses a run naming any other.
2. **Estimate** — `ESTIMATE_WORKFLOW` with a `kind: 'training'` body (no `maxBuzz`):
   `{ kind, engine: 'ai-toolkit', model, params, triggerWord, samplePrompts, items }`,
   where `items` is 1 to 50 `{ air, caption }` entries. `air` is the uploaded blob's key
   or its `url` (the server keeps only the key); one blob may appear once, and a caption
   holds up to `BLOCK_TRAINING_CAPTION_MAX_CHARS` (8,192) characters. The reply carries
   `snapshot.trainingQuote: { quoteId, total, imageCount, expiresAt }`. The price is the
   orchestrator's quote for that exact step; an unknown or variable price is refused.
3. **Run** — `RUN_TRAINING { body: { …, quoteId } }`. The host reads the quote back from
   the server and replies `error: 'training data not uploaded here'`, with no dialog, when
   it names an image this host did not upload for the block. Otherwise it shows the
   server's copy of the quote with its own uploads as thumbnails, and on the viewer's
   confirm records it through `blocks.consentTrainingQuote` (signed-in session only) and
   then submits. A submit
   whose quote the viewer did not confirm is refused, so calling `SUBMIT_WORKFLOW`
   directly cannot start a run. If the outcome of the submit is unknown — the connection
   dropped, or the server attempted the run but could not confirm it — the host replies
   `error: 'submission-unconfirmed'`: the run may be running and charged, so check the viewer's
   trainings before offering a retry. When the server could not confirm the run, a retry of the
   same body (new estimate, new confirmation) reuses that run's orchestrator id; but after a
   dropped connection the server may already have started the run, and a retry of the same body
   then starts a second, separately charged run. The block cannot tell these cases apart.
4. **Follow the run** — `TRAINING_RESULT` carries the submit's `snapshot`; poll it with
   `POLL_WORKFLOW`, or list the app's runs with `QUERY_APP_WORKFLOWS`. Both carry
   `trainedEpochs: [{ $type, epochNumber }]` for the epochs whose checkpoint is ready,
   and only once the run's moderation status is `approved`; the field is absent until then.
5. **Publish** — the block sends the viewer to the training publish wizard,
   `/models/train/from-orchestrator?workflowId=…&epoch=…`, with an `epochNumber` from
   `trainedEpochs`. The checkpoint itself never reaches the block. Once the wizard has
   created the model, `publishedModel: { modelId, modelVersionId, published }` appears on
   the run (`published` is false while it is a draft).

A confirmed run may cost more than the token's per-call budget, up to
`BLOCK_TRAINING_MAX_BUZZ_PER_RUN` (5,000 Buzz). Every other ceiling above still applies.
A quote is single-use, expires after 15 minutes, and is re-priced at submit; a higher
re-price is refused, and so is a run the viewer's Buzz cannot cover (checked before anything is
reserved, when the balance can be read). Training charges no author fee.

The trigger word of every training step an app runs gets the same trigger-word check the
trainer and Training Studio use, at the estimate and again at the submit, before anything is
reserved. The trigger word is the body's `triggerWord` on a `kind: 'training'` body; on a
`kind: 'step'` step or a step of a `kind: 'workflow'` (inside a `repeat` too) it is
`input.triggerWord` for `$type: 'training'` and `input.loraName` for
`$type: 'imageResourceTraining'`. That field must be a literal string; a reference is refused.

If the viewer set a daily Buzz limit for the app and the run would exceed what remains of
it, the submit returns a failed snapshot with `errorCode: 'daily-limit-exceeded'` (the same
code a confirmed step uses). That holds for an ordinary viewer's page token. On an owner's
private run the submit reserves against the private-run cap instead and makes no daily-limit
check, and the training host does not check the limit before the confirm either — so a
training private run is bounded by the private-run cap, not by the viewer's daily limit.
Training and confirmed steps share one confirmation and submit path on the server; see
"Confirmed steps" below.

### Confirmed steps (one pass-through job above the per-call budget)

A pass-through `kind: 'step'` job (`{ $type, input, maxBuzz }`) whose price exceeds the
token's per-call budget is refused — unless the viewer confirms that exact price in host
chrome. Behind its own fail-closed flag, `app-blocks-confirmed-step`. It is the training
run's quote grant applied to any pass-through `$type` (the platform denylist still
applies). Page tokens only, under the same rule as training: dev, dev-tunnel and
review-sandbox tokens are refused, and so is an editor's read-only private run. The app
owner's own private run is allowed, under the private-run Buzz cap — it renders in the
same page host, so the owner sees the same confirm.

1. **Estimate** — `ESTIMATE_WORKFLOW` with the pass-through body. When the orchestrator
   quotes a **fixed** price (positive, not variable/metered) that is above the per-call
   budget and at most `BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB` (5,000 Buzz), the reply
   carries `snapshot.stepQuote: { quoteId, total, stepType, expiresAt }`. `total` is the
   price the viewer will confirm and be charged. No quote, a zero price or a variable price
   is never grantable: the viewer confirms what they are charged. Below the budget the
   estimate is unchanged and the job runs as before. An app whose budget is the 5,000
   cap is therefore never offered a confirm: no price is both above its budget and
   within the per-job limit.

   Three things to know as an author:
   - **Estimate it on its own.** Only the single `ESTIMATE_WORKFLOW` stores a confirmable
     quote. A batch estimate (`ESTIMATE_WORKFLOW_BATCH`) never persists anything, so its
     cells never carry `stepQuote`; price the grid in a batch, then estimate the one body
     you want to run.
   - **Plain JSON input only.** The quote is bound to the exact body, so `input` must be
     plain JSON — objects, arrays, strings, finite numbers, booleans and `null`. A `Date`,
     `Map`, `Set` or similar is refused (`a confirmed step needs plain JSON input … —
     body.input.<path> is a Date`), at the estimate and at the submit.
   - **Not for training.** A training `$type` (`training`, `imageResourceTraining`) is
     refused with `a training step type cannot run as a confirmed step — use
     kind:'training'`. Training runs have their own kind, with its own checks.
2. **Run** — `RUN_CONFIRMED_STEP { requestId, body: { …the same body, quoteId } }`. The host
   reads the quote back from the server (`blocks.previewQuoteGrant`), shows the price, and on
   the viewer's confirm records it through `blocks.consentQuoteGrant` (signed-in session
   only) and then submits. A submit naming a quote nobody confirmed is refused, so a block
   cannot start the job by calling `SUBMIT_WORKFLOW` itself. The reply is
   `CONFIRMED_STEP_RESULT { requestId, snapshot }` or `{ requestId, error }`; the host's
   own codes are `review-mode`, `block is not ready`, `sign in to run`,
   `invalid confirmed step request`, `no block token`, `declined`, `daily-limit-exceeded`
   and `submission-unconfirmed` (same meaning as on training).
3. **The viewer's daily limit binds.** If the viewer set a daily Buzz limit for the app
   and the job would exceed what remains of it today, the host explains that instead of
   offering a confirm, links to `/apps/activity` (where the limit is raised or removed), and
   replies `daily-limit-exceeded`. The submit enforces the same limit and returns a failed
   snapshot with `errorCode: 'daily-limit-exceeded'`. A viewer with no limit set (the
   default) is unaffected. On an owner's private run the submit reserves against the
   private-run cap instead of the daily counters, so there the host's check before the
   confirm is the only daily-limit check.

4. **"Don't ask me each job" (opt-in, per app).** Behind `app-confirmed-step-within-limit`
   (off by default). The confirm offers an unchecked checkbox. A viewer with a daily limit for
   the app ticks it as is; a viewer with none sets a limit in the same step (suggested
   `max(1,000, the job's price)`, never below the job's price). The price of the job on screen
   becomes the highest price that may run unasked. After that, `blocks.previewQuoteGrant`
   returns `standing: true` when the flag is on, the job costs no more than that ceiling, it
   fits what is left of the limit today, and it is not a private run. The host then shows no
   dialog. It calls `blocks.consentQuoteGrantStanding` (session only), which checks every
   condition again on the primary and takes a slot from a per-(viewer, app) burst bound of 5
   per 60 seconds. That bound fails closed when its store is unreachable. Any error from that
   call, including NOT_FOUND from an older server, makes the host draw the confirm instead. The
   submit accepts such a quote only with the flag on, the opt-in still in place at that price,
   a daily-limit reservation to bound it, and a slot from a second bucket of the same size
   taken at submit: a consented quote can be submitted later, so only the submit-time slot
   bounds how many jobs run in a minute. A pricier job asks again, and ticking the box on
   it raises the ceiling to its price. Re-consenting to spending, any limit change on
   `/apps/activity`, revoking spending, or "Ask me each job" there turns the opt-in off.
   Raising the limit from the raise dialog keeps it; that dialog then says "Jobs up to N Buzz
   that fit within the new limit will run without asking." Each submit records `consentKind: 'click' |
   'standing'` on its audit row, and `civitai_app_block_confirmed_step_submit_total{app_block_id,consent}`
   counts both. The per-app aggregate cap and velocity limit still apply.

A quote is single-use, bound to the viewer, app, install and exact body, expires after 15
minutes, and is re-priced at submit; a higher re-price, or one that is no longer fixed, is
refused. Every other ceiling above still applies, and the job charges no author fee.

Each confirmation is its own run: the orchestrator id is derived from the confirmed quote,
so confirming the same body twice starts two jobs. If a submit comes back
`submission-unconfirmed`, the job may have started; a retry needs a new estimate and
confirmation and would be a second job, so check the viewer's generations first.

The confirm button of both spend confirms (training and confirmed step) stays disabled for
about a second after the dialog appears, and again after the page regains focus or
visibility, so the viewer has a moment to read it. If more than one such dialog is open,
only the one in front counts down; the others start their wait when they come to the front.

**3D outputs.** A step that produces 3D models (`polyGen`) still lists every model url in
`imageUrls`; `model3dOutputs: [{ url, format, variant }]` says which is which — `format`
is the model's own format (`glb`, `fbx`, …) and `variant` the output field it came from
(`model`, `riggedFbxModel`, `basicAnimations.walkingModel`, …). The same field is on
`QUERY_APP_WORKFLOWS` items.

**Queue position, ETA and progress.** A non-terminal snapshot carries
`eta: { stepName, queuedAhead, startsAt, completesAt, progress, support }` for the step
the viewer is waiting on: the first step the orchestrator reports as queued, else the
first processing step. While queued, `queuedAhead` is the number of jobs ahead,
`startsAt` / `completesAt` are the orchestrator's estimates (ISO-8601) and `support` is
`available`, `unavailable` (no worker can take it right now) or `unsupported`; `progress`
is null. While running those four are null and `progress` is 0..1. Each `steps[]` entry
(`kind:'workflow'`) carries the same per step as `queue`, `progress`, `startedAt` and
`completedAt`. `progress` is reported only for image and video generation steps
(`textToImage`, `imageGen`, `videoGen`); other types, training among them, report a
fraction that restarts at each phase, so they get none. A field with nothing to report
is omitted, and a terminal snapshot has no `eta`; read absent as null. All of it is an
estimate. A held poll (`waitSeconds`) returns as soon as the workflow or one of its steps
changes, not only when it finishes, so the block re-polls to keep these current.

**Throttled polls.** A poll the host could not serve — the poll rate limit refused it, or
the host's request failed without an answer — is answered with
`{ workflowId, status: 'processing', throttled: true }`: a poll the host could not serve;
keep the previous snapshot's values (its `eta`, progress, images). The same placeholder
answers a cancel the rate limit refused; the cancel was not issued. A real snapshot never
carries `throttled`.

## Publish / review / deploy lifecycle (no trust on push)

The build + deploy of new iframe code is gated entirely on **moderator
approval**, never on a git push:

1. **submitVersion** (dev) — uploads a ZIP bundle. Validates the manifest,
   inserts an `app_block_publish_requests` row `status='pending'`, pushes the
   bundle to the _review_ org (`civitai-apps-review/<slug>`, NOT the build
   org). Nothing builds or deploys.
2. **approveRequest** (moderator, `/apps/review`) — re-validates the manifest,
   creates/updates the `app_blocks` row, commits the reviewed bundle to the
   _build_ org (`civitai-apps/<slug>:main`), **stamps the committed sha onto
   `app_blocks.current_version_sha`**, finalises the publish request
   (`status='approved'`, `forgejo_commit_sha=<sha>`), and **triggers the Tekton
   build itself**. → build-callback → apply Job → deploy.
   - **Agentic-review gate** (only when the `app-blocks-agentic-review` flag is on for the
     moderator; `checkAgentReviewBeforeApprove` in `publish-request-holds.service.ts`, UI
     `useAgentReviewApproveGate` / `AgentReviewApproveNotice` in
     `components/Apps/AgentReviewApproveGate.tsx`, used by `ReviewActionBar`): Approve is refused
     while the newest agent review report is running, and otherwise needs a typed override reason
     unless the newest report completed with every analysis and the impersonation check producing a
     result and no finding rated medium or worse, or unrated (so a failed, cost-capped or errored-analysis newest report needs
     one, as does no report at all). The impersonation check writes its result after the report
     completes, so Approve also waits for it, for up to `IMPERSONATION_CHECK_WAIT_MINUTES`; after
     that, or if the check failed, a reason is needed. This holds for every approver, the app's owner included.
     The gate is read again when the approve takes its claim, under the per-app lock an agent
     review start also takes, and a start refuses while that claim is live. The reason is stored in
     `app_block_publish_requests.agent_review_override_reason` (never in
     the developer-visible approval notes) and logged as a `publishRequestAgentReviewOverride`
     ModActivity row.
3. **git-push webhook** (`/api/internal/blocks/git-push`) — fires on every push
   to `civitai-apps/<slug>:main`, including the moderator's commit from (2).
   It **never auto-approves and never triggers a build**:
   - If the pushed sha is the moderator-approved one
     (`sha === current_version_sha`, or an `approved` publish request matches the
     sha as a race backstop) → no-op; the deploy is already in flight from (2).
   - Any **other** push (a direct push to the build repo by someone with Forgejo
     write access — a _different trust domain_ than civitai moderation) is
     treated as unreviewed: it is recorded as a `pending` publish request for the
     pushed sha (the same review artifact a submitVersion produces) and **does
     not deploy**. A moderator must approve it via (2) before it ships.

This closes the trust-on-push hole: a signature-valid push can no longer ship
arbitrary iframe code to a live, mod-page-embedded block. The HMAC signature,
the `civitai-apps` org/repo gate, the `app-blocks-enabled` flag gate, and
manifest validation are all still enforced on the webhook.

> Note: a webhook-recorded pending request has empty bundle pointers
> (`bundle_key=''`, `bundle_sha256=''`) — the webhook only receives the push
> event + the manifest, not the ZIP. The reviewable artifact is the Forgejo repo
> at `forgejo_commit_sha`; mods browse it directly. `approveRequest` approves
> against the existing `app_blocks` row + re-commits the (already-present) repo
> contents.

## Publisher-side notes

### How wide your app renders (`/apps/run/<slug>`)

**The page host imposes no width on your app.** It hands you the full viewport and
your app decides what to do with it. The host's own column is `width: 100%` and
declares no `max-width` of any kind, so your app is full width from a phone to an
ultrawide and there is no platform setting, ledger or manifest field involved.

Practically:

- **If you want a centred column, set one in your own CSS.** You are inside your own
  iframe document and control it completely — a `max-width` plus `margin-inline: auto`
  on your own root is all it takes, and you can pick the number that suits your
  layout instead of inheriting one. Nothing on the civitai side is needed, and there
  is no platform API to ask for.
- **If you want the whole width, do nothing.** That is the default now.
- Your app is handed a **normal viewport** inside the iframe: your own media queries,
  `100dvh`, `position: fixed` and so on all resolve against the iframe.

⚠️ **This changed, and if you read an older copy of this page you were told
otherwise.** The host used to cap a full-page app at `1600px` and centre it past
that, with a per-app CSS opt-out on the civitai side. The owner dropped the default
instead: the platform does not decide how wide a third-party app should be, because it
cannot see the app's layout, and the app is the only party that can. Concretely, the
old cap bound at any viewport wider than 1600 CSS px — ~10px of gutter a side at 1620,
~150px at a maximised 1080p desktop (1905), ~480px at 2560. So a phone, a tablet and a
1280/1366/1440/1536 laptop are completely unaffected and render exactly as before; a
1680, 1728 (MacBook Pro 16" at default scaling) or 1792 display was capped by (w − 1600) / 2
a side — 40px, 64px and 96px respectively — and now is not; and a wide desktop gets back the several hundred pixels it used to
be denied.

⚠️ **A follow-up change removed the per-app lever this page used to document.** An earlier
revision had an _"If an app needs to be capped by the platform"_ section with a copyable CSS
snippet, a warning about keying it on the wrong attribute, and a "Currently capped: nothing"
line. **There is now no way for the platform to set your app's width at all** — not a CSS
rule, not a ledger, not a manifest field, not an API. Nothing changes for you in practice:
no app was capped when it was removed, and the advice is the same as above — set your own
`max-width` if you want one, in your own document, on your own release schedule.

The snippet is deliberately not reproduced here, not even as an example of what was removed:
a selector spelled out in a doc is a selector someone copies, and this page would then be
the only place in the repo to copy one from. (The internal record of why the lever went
lives in `src/components/AppBlocks/PageBlockHost.tsx`, next to the code.)

### Manifest re-publish behavior

Every change to the manifest body (anything other than a byte-equal re-post)
resets `app_blocks.status` to `pending`. The block stops rendering until a
moderator re-approves. This includes **bumping `version`** even if nothing
else changes semantically — a version bump IS the publisher's signal that
something changed, and moderators get a chance to re-review.

CI pipelines that re-upload on every deploy should either:

- Keep `version` stable across no-op pushes (byte-equal short-circuit returns
  `{ unchanged: true, status: <prior> }`); or
- Accept the latency between push and re-approval.

`trustTier` and `renderMode` are NEVER changed by manifest upload — those
are admin-controlled fields. Any value supplied in the manifest body is
ignored on insert (forced to `unverified`/`iframe`) and 403'd on update
if it differs from the current row.

`iframe.src` is also platform-owned: the only valid value is the per-app
subdomain root (`https://<slug>.<APPS_DOMAIN>/`), so the developer **omits it**
and the platform stamps it from the slug at submit + approve + git-push (see
`server/services/blocks/manifest-normalize.ts`). Any dev-supplied `iframe.src`
is overwritten. Other `iframe` fields (`minHeight`, `sandbox`) stay
developer-authored. This is why a developer never has to hand-author a
subdomain that doesn't exist until their app is approved.

### Bundle contents

A submitted ZIP needs only **`block.manifest.json`** at the root plus your app
(`index.html` + `src/` + whatever your build emits). A `Dockerfile` /
`nginx.conf` are **not required** — the build pipeline injects its own
platform-owned recipe and ignores (and drops) any tenant-supplied build files
(audit A8/BUILD-1 Phase 2). Shipping them is harmless but inert.

### Per-scope justifications (optional)

A manifest MAY include an optional `scopeJustifications` object — a map of
scope-id → free-text rationale explaining WHY the app needs each requested
permission. It is surfaced to the moderator during review (`/apps/review`).

```jsonc
"scopes": ["models:read:self", "user:read:self"],
"scopeJustifications": {
  "models:read:self": "We render the page model in a comparison widget.",
  "user:read:self": "We greet the returning viewer by username."
}
```

Rules (enforced by `BlockManifestValidator` + the published schema): backward-
compatible (omit it and the manifest stays valid; `scopes` is unchanged); every
key MUST be a scope also listed in `scopes` (a justification for an un-requested
scope is rejected); each value is a non-empty string ≤500 chars. Authors can set
it in the submitted `block.manifest.json` or via the web manifest editor
(`/apps/<id>/edit-manifest`). NOTE: this only CAPTURES the developer's stated
rationale — the platform does not (yet) verify the claims.

## Known gaps before a moderator suspend/deprecate tool ships

The moderator review workflow itself has shipped (see "Publish / review /
deploy lifecycle" above — `/apps/review`, `approveRequest`). What has NOT
shipped is a moderator surface that transitions an already-approved block to
`suspended` / `deprecated`, plus the cache-invalidation work that transition
would need. The gap below is therefore latent — a constraint to satisfy WHEN
that takedown tool is built, not a live bug today.

### Cache invalidation on `app_blocks.status` transitions (audit-10 H3)

`BlockRegistry.listForModel` caches its per-`(model, slot)` result for 60s
(`CACHE_TTL_SECONDS` in `block-registry.service.ts`) and the SQL only filters
on `ab.status = 'approved'` at query time, not at cache-read time.
`invalidateModelCache(modelId)` (same file) is called only from the four
per-model mutation paths — `BlockRegistry.installOnModel`,
`uninstallFromModel`, `toggleEnabled` and `updateSettings`, which are its only
callers. It is NOT called on any `app_blocks.status` transition, because a
status change on a block doesn't know which models the block is installed on.

Two facts bound the actual risk today:

- **No suspend/deprecate path exists yet.** Nothing in `src/server` ever writes
  `status='suspended'` or `'deprecated'` — the `app_blocks` CHECK constraint
  permits those values (migration `20260524120000_app_blocks_initial`) but the
  moderator takedown/tier tool that would set them hasn't been built. The one
  transition that DOES exist, `pending`→`approved` in `approveRequest`
  (`publish-request.service.ts`), also doesn't invalidate the registry cache —
  but it's the harmless direction: a newly-approved block appears at most 60s
  late; it never keeps rendering after it should have stopped.
- **The emergency kill list is applied fresh on every cache hit**, so it is NOT
  subject to the 60s cache. `getKillList()` has its own 5s in-process TTL
  (`KILL_LIST_CACHE_TTL_MS` in `block-registry.service.ts`) and `listForModel`
  filters the cached rows against it on every read (the `kill.has(r.blockId)`
  filter on `listForModel`'s cache-hit branch). "Stop this block right now"
  (`sysRedis SET system:blocks:emergency-kill-list`) therefore
  takes effect within ~5s regardless of the registry cache.

So the real work item is: before shipping a moderator `suspend`/`deprecate`
transition, give it proper invalidation, since `invalidateModelCache(modelId)`
can't be reused (a status change spans an unknown set of models). Neither
candidate fix has been implemented:

- Issue a global flush across `REDIS_KEYS.BLOCKS.REGISTRY:*` on status change
  (`SCAN`-then-`DEL`, as `invalidateModelCache` already does per-model), or
- Include a `status_revision` in the cache key so a status change forces a miss
  without an explicit flush.

Until that transition exists, the emergency kill list is the takedown path and
its ~5s latency already covers the "take a runaway block down" case.

### Feature-flag launch posture (audit-10 M2)

`appBlocks` (Flipt key `app-blocks-enabled`) is registered with
`availability: ['mod']`. Non-moderators get `features.appBlocks ===
false` regardless of the Flipt flag, so the substrate is effectively
mod-canary until that availability is widened to `['public']`.

This is intentional for v1 launch — Flipt is the kill switch; the
availability gate is the canary posture. Flip to `['public']` when
launching generally.

## Phase 2 / 3 follow-ups

Still-open backlog. The moderator review workflow, App Storage (per-app KV),
per-account Buzz, and the review sandbox have all since shipped and are
documented above, so they're dropped from this list.

- **Admin-only trust-tier override tool.** `trustTier` is derived and stamped at
  approve time (`resolvedTrustTier` in `approveRequest`); there is no dedicated
  moderator surface to change it on an existing block afterward.
- **ClickHouse block telemetry.** Render tracking is wired
  (`Tracker.blockRender()` → the block-render insert, `sendBlockRender.ts`,
  `/api/track/block-render`) and workflow status is mirrored by `blocks.pollWorkflow`,
  but the analytics tables are still
  being stood up (the hosts note "until the … ClickHouse table exists"). Custom
  events are forwarded by both hosts, recorded, and shown to owners (see "Custom
  events").
- **Health-check job + auto-suspend on consecutive failures.** The
  `health_status` column exists (default `'unknown'`) but nothing populates it
  and there's no auto-suspend job (and no suspend transition — see the
  known-gap section above).
- **Per-jti denylist** if v2 volumes change the cost trade (deferred;
  per-instance revocation covers v1).
- **Audit log table** for install/uninstall/settings-change/manifest-upsert.
- **CSP `frame-src`** on model pages (defense-in-depth).
- **Per-app OAuth replacing `JOB_TOKEN`** for the developer
  manifest-registration endpoint. The primary publish path is now the mod-review
  workflow, but `/api/v1/developer/block-manifests` still authenticates with
  `JOB_TOKEN`.
- **DNS-rebinding gate at `assetBundleUrl` fetch time** (still lexical-only at
  submit — see the SSRF note in the threat model).
- **Per-slot install-cap race hardening.** The cap is enforced at install time
  (`MAX_BLOCKS_PER_SLOT`, checked in `BlockRegistry.installOnModel`) via a
  count-then-insert, not a row-locked transaction, so a rare concurrent double
  install can still exceed the cap; accepted for now.
