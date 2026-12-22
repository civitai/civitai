# apps/training-studio

**Follow [`docs/svelte-app-standard.md`](../../docs/svelte-app-standard.md)** — the shared conventions
for every SvelteKit app here (runes, derive-the-promise, keyed loops, form actions, `@civitai/ui`,
`text-dark-2`, placement, comments, the three review agents).

The Training Studio is the LoRA training UI — a slicker replacement for the in-app trainer
(`src/components/Training/**`), built as a **separate app** that can be extracted later. Its training
**data** comes from the orchestrator, not the repo DB. It follows the moderator app's spoke shape:
`@civitai/auth` (session gate), `@civitai/brand` (favicon), plus `@civitai/db` + `@civitai/redis`. The
redis shim (`src/lib/server/redis.ts`) builds a sys client and a cache client. On the sys client: the
session revocation check (`auth.ts`), the orchestrator token get-or-mint cache (`orchestrator-token.ts`,
`GENERATION.TOKENS` and `GENERATION.ORCHESTRATOR_TOKENS`), the from-price cache (`pricing.ts`,
`TRAINING.STUDIO_FROM_PRICES`). On the cache client (`getCacheRedis`): the dataset-rating cache, sent
markers and daily allowances (`REDIS_KEYS.TRAINING.STUDIO_DATASET_RATING*`). The caches on the sys
client predate the store rule and are not a pattern: new cached data goes on the cache client, never
the sys client. No `@civitai/clickhouse`.

## The flow (build to this)

The clickable design of record is checked in — **open it before writing UI**:
`docs/prototype/training-flow.html` (and `screen-*.html`). Four steps, then a decision:

1. **Select** — pick a **type** (Character/Style/Concept/Effect) → auto-recommends a base model. Cards
   are ecosystems grouped by media (image types show image models; Effect shows video), each with
   **versions** (latest-default + a **Custom…** option), a from-price, and a **label-type lock** (a
   dataset is tags *or* captions — mixing is disabled, explained on hover). Multi-run is a secondary
   "Add another model". ← **built** (`src/routes/SelectStep.svelte`)
2. **Data & labels** — upload / from-my-generations / reuse a dataset; auto-labeled free in the format
   the model needs (tags vs captions **derived from the model**, never asked); per-image edit + relabel;
   optional trigger word (model-dependent). ← next
3. **Review & start** — Steps as the primary field shown as **"each image seen ~N×"** with a low
   warning; type acts as a preset; advanced collapsed; sample prompts; whatif price; Start.
4. **Results (live)** — progress header (step/checkpoint, no loss/LR), a collapsible loss graph read
   from every epoch's trace, epoch cards stream in; then Publish / Generate / Save+Download / Train
   further / Remix.

Landing is **My trainings** (`src/routes/MyTrainings.svelte`) — the reconnect surface; "New training"
enters the flow.

## Architecture decisions (settled 2026-08-27 team review — don't re-litigate)

- **No database for training DATA. Orchestrator is the source of truth.** Draft workflows (30-day TTL,
  per-user gated) hold the in-progress dataset/captions/settings; Start turns the draft into a real
  workflow. (The `@civitai/db` dep is ONLY for minting the orchestrator token — an `ApiKey` row — never
  for training state.)
- **Per-blob upload, no zip.** Scan on upload (same policy as generation). Auto-label over signals.
- **Live training over signals** (step/checkpoint; near-real-time possible). Generate/Publish operate
  off the **workflow ID / AIR**, not a `ModelVersion`.
- **AI Toolkit by default**, with Kohya available for SD 1.5, SDXL (with Pony, Illustrious and NoobAI), Flux.1, Chroma and Anima behind the `training-studio-kohya` gate (`KOHYA_FLAG_KEY`: moderators only until the Flipt flag exists; the submit, continuation and quote paths refuse Kohya without it, not just the Select toggle). Both use the `training` workflow step; Kohya uses its own generated input contract. Trigger word is **model-dependent** (large/
  video models can't train it — check per model before enforcing).

- **Every submit calls the main app's trigger word check** (`POST /api/training-studio/check-text`,
  session cookie, `CIVITAI_URL`), and its licence check for a model with base model licence terms
  (`@civitai/shared/generation-license`); `submitTrainingBatch`/`continueTraining` refuse to run
  without a `checkText` hook, so outside the dev-login preview a local Studio needs a reachable main app.

## Model catalog

`src/lib/data/trainingModels.ts` is a **vendored mirror** of the main app's `src/utils/training.ts`
`trainingModelInfo` (an `apps/*` package can't import from the main app's `src/`). All ~21 ecosystems
are present, grouped by family with versions. Re-mirror by hand when the trainer's list changes; if
`trainingModelInfo` ever moves to a `packages/civitai-*`, import it instead.

A card's `flagKey` (its per-model Flipt gate), the Kohya gate, the Kohya warning and the Manage tags find-replace gate — together `hostFlagKeys()` — are
evaluated by the shell in `/new`'s load, but the main-app embed can't ask Flipt: every key must also be
in `studioModelFlagFeatures`
(`src/utils/training.ts`), or the card is hidden on `/training-studio` for everyone. That is pinned by
`src/utils/__tests__/new-training-models.test.ts` in the **root** unit suite — this app's own `test`
does not run it. Every gate falls back to moderators when Flipt can't answer, except
`NO_MODERATOR_FALLBACK_FLAG_KEYS` (the Kohya warning), which is off for everyone: its main-site feature is `availability: []`.

## Tests

Node-env vitest over the plain modules only (`vitest.config.ts`, project `app:training-studio`; run
with `pnpm --filter @civitai/training-studio-app test`, or from the root `pnpm run test:apps:run`).
They cover what the UI can't be typechecked into: the flow's param/prompt rules (`trainingFlow.test.ts`),
the workflow readers and archive entries (`trainingRows.test.ts`), the submit wire shape and its
required `checkText` hook (`train-core.test.ts`), the standalone server's call to the main app's text
check (`src/lib/server/text-check.test.ts`), and the trace/loss parsers (`trace.test.ts`, `loss.test.ts`).
`$env/dynamic/private` is aliased to `src/test/env.mock.ts` in `vitest.config.ts` (this config doesn't
load the SvelteKit plugin), so modules importing it can run under test. `@civitai/orchestration-client` is mocked by hand there — its dist imports a directory, which
Node's ESM loader refuses when a `vi.mock` factory spreads `importOriginal`.

## Previewing the UI without OAuth

`hooks.server.ts` has a **dev-only** bypass: in `vite dev` with `TRAINING_STUDIO_DEV_LOGIN=1` (set in
`.env`) it injects a stub user and skips the guard (dead code in the built server). `pnpm dev:training-studio`
→ http://localhost:5173. Screenshot with a headless browser to iterate. To sign in for real through the
local auth hub instead, leave that unset and run `node .claude/skills/dev-server/cli.mjs start --app
training-studio` (port 5176; the hub holds 5173).

## Deltas

- **Auth allows any signed-in user.** Training is a normal user feature, so the spoke guard in
  `src/lib/server/auth.ts` requires only a resolved session (`(user) => !!user`) — NOT `isModerator`.
  `hooks.server.ts` sends an unauthenticated page load to this app's `/api/auth/authorize` and a forbidden one to
  civitai.com.

- **No form actions.** The flow UI also ships as a web component embedded in the main app, so every
  read and write goes through the `StudioBackend` seam (`$lib/backend.ts`; the shell's `/api` routes
  or the element host), never `use:enhance`. Flow code imports host concerns from `$lib/host.ts`, never
  `$app/*` or `$env/*`. The three review agents know this delta.

## Non-negotiables

Duplicated in every SvelteKit app's `CLAUDE.md` because this file always loads and the standard is one
link away. Full reasoning: [`docs/svelte-app-standard.md`](../../docs/svelte-app-standard.md).

- **Derive the promise; never fetch in `$effect` and assign to `$state`.** It gives a stuck spinner, a
  re-run loop, or a stale response landing on a newer lookup. `const x = $derived(browser ? fetch(...).then(r => r.json()) : new Promise(() => {}))`, then `{#await x}`. The server half is a promise that never settles, **never `null`**: null renders `{:then}` on the server while the browser hydrates `pending`, and the browser's content then sits outside its block — when a parent `{#key}`/`{#if}` swaps the panel, it stays on the page and the new one renders under it (the model reports "stuck preview" bug, 2026-10-14). `{#if x}{#await x}` with `: null` is also safe.
- **Every `{#await}` needs a `{:catch}`.** Without one a rejection is silent and the panel never fills in.
- **Key every `{#each}` on something unique.** An unkeyed or duplicate-keyed loop reuses the wrong DOM
  node, so a row's action button ends up wired to a different row. Correctness, not lint.
- **A custom `use:enhance` callback must call `applyAction`.** It replaces the default handling, so
  without it every `fail()` is discarded and a refused action looks like a successful one.
- **Optimistic UI must revert on failure.**
- **Treat 0 affected rows as a failure, not a success.**
- **A `$bindable` prop passed one-way can latch.** Use function bindings —
  `bind:checked={() => expr, (v) => handler(v)}` — whenever the parent owns the state.
- **`typecheck`, never `check` — and `build` is not a check.** Both run `svelte-kit sync`, which fights
  the dev server's watcher. Read `svelte-check`'s **WARNING** lines too: `state_referenced_locally` is a
  real bug and appears nowhere else.
- **Before calling a segment done**, run `svelte-correctness-review`, `svelte-idiom-review` and
  `svelte-abstraction-review` (or the `/svelte-review` skill) — then **look at the page**.
