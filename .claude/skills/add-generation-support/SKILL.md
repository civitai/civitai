---
name: add-generation-support
description: Wire an existing base model into the generation system. Adds its generation and auction rows and sampling to the catalogue (data.ts) and its workflow lists, creates graph and handler files, and wires them into the output hub and the handler dispatch. Use after add-ecosystem when you need the base model to show up in the generation form. Always checks @civitai/orchestration-client for model-specific types before writing the handler.
---

# Add Generation Support

Wires a base model that already exists in the catalogue
(`packages/civitai-shared/src/catalogue/explicit/data.ts`) into the generation form. Its `BM` id,
`baseModel` row, licence, surface and fit rows must already exist: use the **add-ecosystem** skill
first if any are missing.

## When to use

- After `add-ecosystem` for a new base model
- To re-enable generation for a base model whose generation row is switched off (`enabled: false`)
- When adding a new graph/handler pair for a surface that didn't have one

## Prerequisites check

Before starting, confirm in `data.ts`:

- `BM.<Name>` is defined, with a `baseModel` row
- its `surfaceId` names a `surface` row (the picker entry it is listed under)

If either is missing, stop and direct the user to run `add-ecosystem` first.

## Workflow (interactive after research)

### 1. Check @civitai/orchestration-client for ecosystem-specific types

The orchestrator client package is **`@civitai/orchestration-client`**. It replaced `@civitai/client`,
which can no longer be published to; the version line carries on unbroken in the new package. Nothing in
the repo imports the old name any more, so do not reintroduce it.

**Always** check the latest published client version, even if types aren't in the currently installed version.

```bash
# Check installed version (either package may be present)
grep -E '@civitai/(orchestration-)?client' package.json

# Check latest available
npm view @civitai/orchestration-client version
```

Search the **latest** version's types for the ecosystem:

```bash
cd /tmp && npm pack @civitai/orchestration-client@<latest-version> 2>/dev/null
tar -xzf civitai-orchestration-client-<latest-version>.tgz
grep -n "<EcosystemName>\|<ecosystem-name>" /tmp/package/dist/generated/types.gen.d.ts
```

Note what you find (or don't find):

- **Ecosystem-specific types** (e.g., `SeedanceVideoGenInput`, `ComfyErnieStandardCreateImageGenInput`): use them — they give you the exact field shape and strict enum literals
- **Multiple variant types** (e.g., standard vs turbo): the handler will branch on model version and return the appropriate typed input
- **No types at all**: fall back to the generic `ImageGenStepTemplate` / `VideoGenStepTemplate` with a string `engine` field

If the installed version is older than the latest and the latest has useful types, bump it to the same
exact version in **every** `package.json` that lists it, then install:

```bash
git grep -l '"@civitai/orchestration-client"' -- '*package.json'
pnpm install
```

A bump in the root alone leaves two copies installed, and
`src/__tests__/orchestration-client-single-version.test.ts` fails.

Import new types from `@civitai/orchestration-client` rather than hand-rolling them.

### 2. Research model defaults

If the user hasn't already pointed you at docs, check the HuggingFace or official model card for:

- **Model version IDs** on Civitai (the user usually has these — ask if not)
- **Recommended aspect ratios / resolutions** (exact dimensions)
- **Recommended guidance scale / cfg scale**
- **Recommended inference steps**
- **Supports LoRAs?** (drives resources node)
- **Supports negative prompts?**
- **Fixed sampler/scheduler** (if the provider locks these, hardcode in the handler rather than exposing UI controls)
- **Media type**: image-only, video-only, or mixed

### 3. Decide on graph structure

Based on research, pick the right shape:

- **Single model, simple**: one `sliderDef` per parameter, one aspect ratio set. Seedance is a good reference.
- **Multiple versions with same controls but different defaults**: use `createCheckpointGraph` with `versions.options`. Parameter defaults can vary via `ctx.model?.id` checks. Seedream is a reference.
- **A version that runs only some workflows** (one does reference-to-video, another keyframes): give `checkpointDef` a per-workflow `versions.options` list and `defaultModelId`. On a `modelLocked` base model the picker then hides the other versions and swaps a stale pick to that workflow's default, with no custom `correct`. When the user is gated from that default, `checkpointDef` falls back to the base model's default, which may not run the workflow, so the handler must still refuse a workflow/version pair it cannot serve (`createFlux3VideoInput`). Qwen (`image/qwen.graph.ts`) and Flux 3 Video (`flux3VideoVersionsFor`) are references.
- **Multiple versions with different capability sets**: use a computed `<name>Variant` discriminator and branch into separate subgraphs. Ernie is a reference — base has LoRAs, turbo doesn't.
- **Model-dependent defaults on the same node key**: if both variants have `cfgScale` but different defaults, just declare each branch arm with its own `sliderDef` defaults. **Do NOT add a `.effect()` that calls `set('cfgScale', ...)` on variant change** — see "Don't use `.effect()` to reset slider values across variants" below.

### 4. Confirm the plan with the user

Summarize:

```
Adding generation support for: <base model key> (surface <SurfaceKey>)

Graph: src/shared/form-graph/generation/<image|video|audio|model3d>/<name>.graph.ts
- Versions: <list with IDs>
- Aspect ratios: <list>
- Sliders: cfgScale (<range>, default <n>), steps (<range>, default <n>)
- Features: [resources, negativePrompt, images for I2V, etc.]
- Structure: [single graph | discriminator with subgraphs | version-dependent defaults]

Handler: src/server/services/orchestrator/form-graph/<name>.handler.ts
- Types: <from @civitai/orchestration-client, or generic>
- Step type: <imageGen | videoGen>
- Fixed params: sampler=<x>, scheduler=<y> (if applicable)

Catalogue (data.ts):
- generation row: modelTypes <list>, defaultVersionId <id>, modelLocked <bool>, apiOnly <bool>
- sampling: <the graph's slider bands, or none>
- auction row: <yes | no (model-locked)>
- sampling mode rows: <none | turbo → <build>>

Wiring:
- shared/generation/config/workflow-base-models.ts: add to <txt2img | img2img:edit | txt2vid | …>
- <modality>/hub.graph.ts: add the branch arm
- form-graph/index.ts: import, re-export, createStep case
```

Wait for confirmation.

### 5. Make the changes

All files listed below are required edits. Make them in one pass.

#### 5a. `packages/civitai-shared/src/catalogue/explicit/data.ts`

1. **The generation row** in `baseModelSupport` (shape: `generationSupportSettingsSchema` in
   `model.ts`):
   ```ts
   {
     baseModelId: BM.<Name>,
     support: 'generation',
     enabled: true,
     modelTypes: ['Checkpoint', 'LORA'],
     settings: { defaultVersionId: <default version ID>, modelLocked: false, apiOnly: true },
   },
   ```
   - `modelTypes`: what it generates with. `['Checkpoint']` for closed providers (Seedance, Kling),
     `['Checkpoint', 'LORA']` for open models that take community LoRAs (Flux, Wan), the SD set
     (`['Checkpoint', 'LORA', 'DoRA', 'LoCon', 'VAE', 'TextualInversion']`) for SD-like models.
   - `settings` omits a flag at its default, and **the defaults fail closed**: `modelLocked` is
     `true` (only the default checkpoint generates) and `apiOnly` is `false` (runs on our workers,
     so the self-hosted toggle switches it off). An API model sets `apiOnly: true`; a model with
     several user-selectable checkpoints sets `modelLocked: false`. `experimental: true` warns in the
     generator. `defaultFor` names the one base model the generator opens on per
     output type; leave it alone.
   - `defaultVersionId` is required on the base model its surface opens on (`defaultBaseModelId`),
     when it generates checkpoints. A sibling on an existing surface may have none: it is reached by
     picking one of its checkpoints.
   - A base model generating like an existing one: print `supportLike(data, <new id>, BM.<Like>)`
     (`authoring.ts`), which copies the rows without the default checkpoint, its lock and
     `defaultFor`, and fill those in. The `pnpm exec tsx -e` command in `add-ecosystem` step 4.5
     prints it the same way.
   - There is no engine column: the handler names its engine.
2. **`settings.sampling`** on the `baseModel` row: the steps and CFG sliders the graph shows at its
   default version (`{ cfgScale: { min, max, default, step }, steps: { … } }`); none for an API
   model with no sliders. `catalogue-sampling-parity.test.ts` checks it against the graph.
3. **The auction row**, which lets its checkpoints be bid into the featured-checkpoints auction
   (`canAuction`). Every base model that is not `modelLocked` has one, except the Other catch-all; a
   locked one generates only its default checkpoint, so an auction would sell nothing.
   ```ts
   { baseModelId: BM.<Name>, support: 'auction', enabled: true, modelTypes: ['Checkpoint', 'LORA'], settings: null },
   ```
4. **Fit rows** are `add-ecosystem`'s; add any it left out now (its "The test").

#### 5b. `src/shared/generation/config/workflow-base-models.ts`

- Add `BM.<Name>` to the list of each workflow option it offers (`txt2img`, `img2img:edit`,
  `txt2vid`, `img2vid`, `img2vid:first-last`, …). A list's first entry is the base model that
  workflow opens on, so append unless it should become that default. A workflow absent from the file
  is standalone (upscale, remove background) and offered everywhere.

#### 5c. Create the graph file

`src/shared/form-graph/generation/<image|video|audio|model3d>/<name>.graph.ts`. Build it with
`defineGraph<FamilyExt>({ scope: familyScope })`. Field helpers come from `../shared`
(`familyResources`, `perModelSlider`, `promptOnlyTextBlock`) and `../defs`. Ideogram 4
(`e680364460`) is a compact reference for the whole set.

A field whose def depends on graph values (`({ version }) => ...`) must not build zod schemas
inline, or it rebuilds them on every keystroke. Hoist the def, or wrap it in `cachedFactory` keyed
on the values it reads (`tripoFaceLimitDef` in `model3d/tripo.graph.ts`). `no-churning-field-def`
fails otherwise.

**Reuse an existing field name before adding one.** List the field names already in use
(`grep -rhoPz "\.field\(\s*'\w+'" src/shared/form-graph/generation | tr '\0' '\n' | grep -oP "'\K\w+" | sort | uniq -c`;
prettier often puts the name on the line after `.field(`) and give each API parameter the field that
means the same thing to the user, even when the API calls it something else. The handler translates
(Flux 3 Video v3.1 sends the existing `turbo` field as the API's `fast`). A field the modality's
`*GenerationForm.tsx` under `src/components/form-graph/generation/` does not render yet
(`grep -n 'name="<field>"'` it) needs a node there, even when another modality's graph already uses
the name. Nothing checks that every field has one, so a missing node fails silently: the control
never appears.

Exports: always export `<name>VersionIds` (as a `const` object) so the handler can import it for
version-to-model-string mapping.

#### 5d. Register the graph

Add it to that modality's `hub.graph.ts` as a `branch` arm — `[['<Name>'], <name>]`, where `<Name>` is
the surface key — placed with its family grouping.

#### 5e. Create the handler file

`src/server/services/orchestrator/form-graph/<name>.handler.ts`:

```ts
import type { <StepTemplateType>Writable } from '@civitai/orchestration-client';  // ImageGenStepTemplateWritable | VideoGenStepTemplateWritable
import type { <EcosystemSpecificInputType>Writable } from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import { <name>VersionIds } from '~/shared/form-graph/generation/<modality>/<name>.graph';
import { defineHandler } from '../handlers/handler-factory';
import { resourcesToLoras, type SurfaceData } from './types';

export const create<Name>Input = defineHandler<SurfaceData<'<Name>'>, [<StepTemplateType>Writable]>(
  (data, ctx) => {
    if (!data.aspectRatio) throw new Error('Aspect ratio is required');

    return [
      {
        $type: '<imageGen | videoGen>',
        input: removeEmpty({
          engine: '<engine>',
          prompt: data.prompt,
          seed: data.seed,
        } satisfies <EcosystemSpecificInputType>Writable),
      },
    ];
  }
);
```

Key points:
- Use `removeEmpty` to strip undefined values
- Type the input with `satisfies` the ecosystem-specific `…Writable` type, never a cast, so TypeScript
  checks field names and enum values. A top-level input field fed by an earlier step takes a
  `StepReference` (`{ $ref, path }`); nested fields (e.g. a control net's `image`) do not
- For resources, use `ctx.airs.getOrThrow(resource.id)` to get the AIR string, or `resourcesToLoras`
  for the common LoRA shape

#### 5f. `src/server/services/orchestrator/form-graph/index.ts`

Add the import, the re-export, and the `createStep` case:

```ts
case '<Name>':
  return create<Name>Input(data, handlerCtx);
```

### 6. Regenerate the feed-go snapshots

The Go model feed answers `canGenerate` from a committed snapshot of the generation rows:

```bash
pnpm exec tsx scripts/feed-go-basemodels.ts
```

Go reads it only after a feed-go release (`pnpm run release:feed-go`, which needs the user's
approval); until then it answers from the old snapshot.

### 7. Typecheck and tests

```bash
pnpm run typecheck
cd packages/civitai-shared && pnpm exec vitest run src/catalogue/explicit/__tests__ && cd ../..
pnpm exec vitest run --project 'unit*' src/shared/utils/__tests__/catalogue-workflow-parity.test.ts src/shared/utils/__tests__/catalogue-sampling-parity.test.ts src/shared/form-graph/generation/__tests__/surface-arms.test.ts scripts/__tests__/feed-go-basemodels.schema-drift.test.ts
pnpm exec vitest run --project 'unit*' src/server/services/orchestrator/__tests__/form-graph-step-input.test.ts
```

`rules.test.ts` checks the rows (a locked row with no default, a surface opening on a base model
with no default checkpoint, one `defaultFor` per output type); `catalogue-workflow-parity` that
every generating base model is in a workflow list and only those; `catalogue-sampling-parity` that
`settings.sampling` matches the graph; `surface-arms` that every generating surface reaches a hub
arm under each workflow its base models offer.

If there are errors, iterate until clean. Common failures:

- **Model-specific type not found in @civitai/orchestration-client**: the orchestrator has not published it yet. Wait for a client release that has it rather than casting to a generic type.
- **Discriminator value not in union**: verify the key in the modality's `hub.graph.ts` `branch` arm matches the case in `form-graph/index.ts` exactly (case-sensitive): both are the surface key.
- **Graph context missing a key**: the hub's shared fields (`prompt`, `enhancedCompatibility`) expect certain keys — don't redefine them in your subgraph.

### 8. Verify in the form (optional but recommended)

If a dev server is running (check via the `dev-server` skill), ask the user to:
- Select the new surface in the form
- Verify controls render correctly
- Verify the whatIf query returns without errors

## Post-onboarding: generation coverage & auction featurability (manual DB steps)

Three DB tables are keyed by base model key, surface key or version id but are **not derived from the catalogue** — nothing reconciles them until the catalogue moves to Postgres (step 8 of `docs/catalogue-integration-plan.md`), so they must be hand-seeded. Miss one and the feature silently half-works (the generation form still lights up from the catalogue, so it *looks* done). This bit us with Anima and Krea 2. None of these tables are written by app code today; each needs a raw SQL INSERT run against each environment (preview → prod) per our manual-migration rule.

### 0. First: which branch of `GenerationCoverage` covers this version — and under which rule?

**`GenerationCoverage` is the one view the app reads**, and it carries both rules as columns: `covered` (live) and `coveredNext` (staged — community checkpoints qualify on their own and are downloaded on demand). The Flipt boolean `generation-coverage-next` picks the column per request, globally, default **off**. `GenerationCoverageNext` still exists in the database but no app code reads it and it is dropped after this deploys — querying it tells you nothing about what the site will do. **Read the live definition before writing any SQL** — `SELECT pg_get_viewdef('"GenerationCoverage"'::regclass, true)` — because which branch applies decides which table you need, and picking the wrong one produces SQL that runs cleanly and changes nothing.

**A top-level `m.mode IS NULL` sits above every branch of BOTH rules** (new as of `20260923140000` for the live rule): a model a moderator has archived or taken down is covered by none of them.

| Branch | Condition | Typical ecosystem |
| --- | --- | --- |
| 1 | `mv.id IN "EcosystemCheckpoints"` — **no status check, no `NOT m.poi` guard** | file-less API checkpoints, `usageControl = 'Generation'` |
| 2 | `usageControl = 'ExternalGeneration' AND status = 'Published' AND NOT m.poi` | file-less API checkpoints, mod-published |
| 3 | files + `allowCommercialUse` + `baseModel IN "GenerationBaseModel"` (or `type = 'Upscaler'`); a **Checkpoint** qualifies differently per rule — see below | downloadable weights |

Branch 3 is where the two rules part. Under `coveredNext` a checkpoint needs a scanned **SafeTensor** weight file, because the loader serves nothing else; under `covered` it needs a `CoveredCheckpoint` row instead. The file-format test differs too: `covered` excludes Diffusers for every type, `coveredNext` accepts it for everything but checkpoints. Branches 1 and 2 are identical under both.

⚠️ **The view does not know about `modelLocked`, and a covered checkpoint there is still not generatable.** `isGenerationEligible` holds a Checkpoint on a `modelLocked` base model (`isModelLocked`) to the LIVE column whichever rule is live, because `createCheckpointGraph` rewrites any foreign checkpoint id back to the workflow default — server parse included — so it could never reach the orchestrator. Branch 1 (an `EcosystemCheckpoints` row) is on the live column, so a base model's own default checkpoints are unaffected however locked it is, as is an auction winner (branch 3 under the live rule). Do not add a coverage row expecting it to make a community checkpoint generatable on such a base model.

`GenerationBaseModel` is consulted by **branch 3 only**. For a file-less API model the row is inert — correct to add for the future, but it is not what makes the model generatable, so don't stop there and assume you're done.

`CoveredCheckpoint` is read by the **live** rule only (`covered`): a checkpoint that fails the SafeTensor test is still covered if the weekly auction put it on the list. The **staged** rule (`coveredNext`) ignores the table entirely. So while `generation-coverage-next` is off, a row there can make a checkpoint generatable — and the moment the flag flips, it stops. Never add one to grant coverage: it is the auction's to write, and it buys nothing under the rule we are moving to. `/api/v1/model-versions/mini/[id]` also reads the table for `isPromoted`, which is not a coverage read.

### 1a. `EcosystemCheckpoints` — covers a specific VERSION unconditionally

Keyed by `ModelVersion.id`, not by base model. Needed when the version has no files and is `usageControl = 'Generation'` (branch 2 won't fire). `name` is a free-text label with no behaviour attached — match the base model display name.

```sql
INSERT INTO "EcosystemCheckpoints" (id, name) VALUES (3207633, 'Qwen 3') ON CONFLICT (id) DO NOTHING;
```

**This is an unconditional override.** Branch 1 has neither a status check nor a PoI guard, so the version stays covered even if it's later unpublished or the model is flagged. That cuts both ways: it's the only way to exercise generation against a **Draft** version pre-publish, and it's a footgun if you expected coverage to track publish state. When the version is `ExternalGeneration`, prefer letting branch 2 handle it — publishing is then the only step, and unpublishing correctly revokes coverage.

**A generator default must not depend on its model's licence.** Any version you set as a generation row's `defaultVersionId`, as a graph's `defaultModelId`, or as `DEFAULT_UPSCALER` that is not `ExternalGeneration` gets an `EcosystemCheckpoints` row, even when it has files and branch 3 already covers it. Branch 3 requires `RentCivit` in `Model.allowCommercialUse`, so a licence edit — through the app or raw SQL — would take every user's default out of generation. The default upscaler went down for about 12 hours that way on 2026-12-07.

Note that sibling versions on one model page routinely land on **different branches** (e.g. Qwen Image 2.0 via branch 1, 3.0 via branch 2; Seedance 2.0 via branch 1, 2.0 Mini via branch 2). That's expected, not drift.

### 1b. `GenerationBaseModel` — makes downloadable resources GENERATABLE

One of branch 3's inputs is a plain list of base-model strings in `GenerationBaseModel`. A new base model that isn't in this list is **not generatable** even with full form support (this is what silently broke Krea 2).

- **`baseModel` must equal the base model's `key`** (what `ModelVersion.baseModel` stores), e.g. `'Krea 2'`, `'Anima'` — **not** its surface key (`Krea2`).
- It is for hosted weights: once the catalogue is in Postgres the table is derived from the enabled generation rows that are not `apiOnly`, so add a row for exactly those.

```sql
INSERT INTO "GenerationBaseModel" ("baseModel") VALUES ('Krea 2') ON CONFLICT DO NOTHING;
```

### 2. `AuctionBase` — makes a surface's add-ons FEATURABLE in auctions (only if it should be a paid featured surface)

`AuctionBase` is the FK anchor for `Auction`/`Bid`/`BidRecurring` (Buzz money + history) and holds runtime economics. **There is no `createAuctionBase` mutation** — a new add-on auction can only be created by raw SQL INSERT today. This is a **deliberate, product-gated step, not automatic**: *generatable ≠ should be featured*. Skip it for video / `modelLocked` / experimental base models unless product wants a paid featured auction for them. Admins tune `active`/`minPrice`/`quantity` afterward via `updateAuctionBase` at [moderator/auctions.tsx](src/pages/moderator/auctions.tsx) (no deploy). Checkpoints are not auctioned here: the catalogue's auction row (step 5a) admits them to the featured-checkpoints auction.

- **`kind = 'addons'`, and `addonKey` must equal the surface key** (`'Anima'`, `'Krea2'`), or a base model key for an auction of that base model alone (`'ZImageTurbo'`). The bid button sends an add-on to the auction keyed by its base model, else by its surface (`getAddonAuctionKeys`); a key that is both is read as the surface. **Not** the display name.
- **Don't touch the two sentinel rows:** `kind = 'checkpoints'` (Featured Checkpoints) and `kind = 'misc'` are hand-managed, not per-surface.
- Conventions from existing rows: `type = 'Model'`, default economics `quantity 40, minPrice 100, runForDays 1, validForDays 1, active true`; `name = 'Featured Resources - <displayName>'`; `slug = 'featured-resources-<keylowercased>'` (e.g. key `Krea2` → slug `featured-resources-krea2`).

```sql
INSERT INTO "AuctionBase" (type, kind, "addonKey", name, quantity, "minPrice", active, slug, "runForDays", "validForDays")
VALUES ('Model', 'addons', 'Krea2', 'Featured Resources - Krea 2', 40, 100, true, 'featured-resources-krea2', 1, 1);
```

**Operational gotcha — new rows don't appear until an `Auction` instance exists.** The `/auctions` sidebar lists currently-running `Auction` instances, not `AuctionBase` rows. New instances are only spawned by the daily `createNewAuctions` step in `handle-auctions.ts` (`startAt <= now < endAt`). So a fresh `AuctionBase` is invisible for **up to 24h**. To surface it immediately, also insert a live `Auction` mirroring the current window (same `startAt`/`endAt` as today's other auctions):

```sql
INSERT INTO "Auction" ("startAt","endAt","quantity","minPrice","auctionBaseId","validFrom","validTo","finalized")
SELECT date_trunc('day', now()), date_trunc('day', now()) + interval '1 day', ab.quantity, ab."minPrice", ab.id,
       date_trunc('day', now()) + interval '1 day', date_trunc('day', now()) + interval '2 day', false
FROM "AuctionBase" ab
WHERE ab.kind = 'addons' AND ab."addonKey" = 'Krea2';
```

Surface every INSERT above to the user as SQL that needs to be applied manually to each environment — do not assume they auto-run. State which coverage branch you determined applies, so the reader can check your reasoning rather than just running the SQL.

## Add-ons across base models: fit rows

Whether add-ons made for one base model work on another ("Pony LoRAs on Illustrious checkpoints") is
a `fit` row in `data.ts` and nothing else: one row per direction and model type, `full`, `partial`
or `none`. A shared surface, family or AIR segment implies nothing: the Flux.2 Klein variants share
the `flux2` AIR segment and one surface, and their LoRAs do not cross. `add-ecosystem` ("The test")
writes them; the generator acts on a row only where the add-on's base model generates that type and
the checkpoint's generates at all (`addonLevel`), so rows for off-site use stay.

## Gotchas

### Always use the `images` node — never `sourceImage` or a singular `image` node

**Uniformity decision:** every image input in a generation graph uses the shared `imagesDef` (`.field('images', imagesDef({ slots }))`), even when a workflow accepts exactly one image — give it a single slot instead of introducing a singular `sourceImage` (or `image`) field. Handlers read `data.images[0]`.

- Single-image example: see `img2imgImages` in `src/shared/form-graph/generation/defs.ts`.
- `normalizeInput` (in `orchestration-new.service.ts`) folds any legacy `sourceImage` into `images[]`, so older stored/remixed data still resolves — do **not** reintroduce or depend on `sourceImage`.
- Exception: a per-entry `image` field *inside a list node* (controlnet entries, Krea2 style references, Flux 3 keyframes) is a different shape and stays `image`; those are not top-level source images. For images that each carry a setting (strength, frame position), use `imageEntryListDef({ fields, defaults, limit, noun })` from `defs.ts` (entries without an image are dropped on output) and render it with `ImageEntryListInput` (`src/components/form-graph/generation/inputs/`). Wrap it as `Krea2StyleReferencesInput` and `Flux3KeyframesInput` do; don't write a new schema, dropzone or row markup. Any image object schema is `imageObjectSchema` from `~/shared/generation/values`, not a local `z.object({ url, width, height })`.

### Don't use `.effect()` to reset slider values across variants

Tempting pattern (DO NOT use):

```ts
// ❌ WRONG — clobbers user values
.effect(
  (ctx, _ext, set) => {
    const isTurbo = ctx.variant === 'turbo';
    set('cfgScale', isTurbo ? 1 : 5);
    set('steps', isTurbo ? 4 : 20);
  },
  ['variant']
)
```

Why it's wrong:

1. **It overwrites localStorage values.** The user's tuned cfg/steps for the variant they actually use get wiped on every graph evaluation.
2. **It runs server-side too.** When the submission is validated through the graph on the server, the effect fires and overwrites whatever the user just submitted — they get the defaults instead of their input.
3. **It's unnecessary.** `sliderDef` already clamps via `snapToStep(val, step, min, max)` in its zod transform ([defs.ts](src/shared/form-graph/defs.ts)), so an out-of-range value persisted from one variant gets auto-corrected to the new variant's range on the next pass. No effect needed.

Correct pattern: declare the defaults on each branch arm's `sliderDef` and let zod handle clamping.

```ts
// ✅ CORRECT — defaults live on the slider def itself
const normal = defineGraph<FamilyExt>({ scope: familyScope })
  .field('cfgScale', sliderDef({ min: 1, max: 20, defaultValue: 5, step: 0.5 }))
  .field('steps', sliderDef({ min: 1, max: 50, defaultValue: 20 }));

const turbo = defineGraph<FamilyExt>({ scope: familyScope })
  .field('cfgScale', sliderDef({ min: 1, max: 2, defaultValue: 1, step: 0.1 }))
  .field('steps', sliderDef({ min: 1, max: 12, defaultValue: 4 }));
```

The `.effect()` mechanism is fine for *derived* state that the user shouldn't be editing directly (e.g. computed flags). It is NOT fine for slider values the user has agency over.

### Turbo/distilled variants need per-model storage scoping

When the new ecosystem ships a **turbo (or distilled) variant alongside a base variant** with meaningfully different `cfgScale` / `steps` ranges, the variants will trample each other's stored values without an extra step. Example: a user sets cfg=8 on base, switches to turbo (max=2), `snapToStep` clamps to 2 and persists; switching back to base now shows cfg=2 instead of the prior 8.

The fix is per-FIELD, not per-ecosystem: declare those sliders with `perModelSlider` from
[`shared.ts`](src/shared/form-graph/generation/shared.ts) instead of `sliderDef`. It appends the
model version id as a relative scope segment to the family bucket the graph inherits, so each
variant stores `cfgScale`/`steps` under its own address. There is no ecosystem list to register in.

```ts
import { perModelSlider } from '../shared';

.field('cfgScale', perModelSlider({ min: 1, max: 20, defaultValue: 5, step: 0.5 }))
.field('steps', perModelSlider({ min: 1, max: 50, defaultValue: 20 }))
```

`minimax-turbo-scope.test.ts` pins the behaviour.

Skip this if the variants share the same slider ranges (e.g. version bumps with identical capabilities) — there's nothing to trample in that case.

### Sampling modes and few-step builds

Read this when the model ships a turbo (lightning, hyper, LCM) **checkpoint**, or a LoRA that
switches a normal checkpoint to few-step sampling. Background: `docs/basemodel-catalogue-design.md`,
decisions 5 and 6.

- **A few-step checkpoint is its own base model** ("<Name> Turbo"), added with `add-ecosystem` on its
  source's surface, with its own band in `settings.sampling`, a generation row whose
  `defaultVersionId` is its first version, and a `partial` LoRA fit row from the source (nothing
  back). A turbo checkpoint version still filed under the full base model's label, which the graph
  gives its own sliders by version id, also needs a `FEW_STEP_BUILDS` entry in
  `src/shared/form-graph/generation/few-step-builds.ts`, written with the graph's version
  constants; `catalogue-sampling-parity.test.ts` checks the build opens on its first version.
- **A sampling mode is a `baseModelSamplingMode` row** in `data.ts`,
  `{ baseModelId: BM.<Source>, mode: 'turbo', buildId: BM.<Source>Turbo, defaultLoraVersionId? }`:
  a LoRA of that mode on the base model's checkpoints samples with the build's band, under the
  LoRA's own band where its uploader set one. `defaultLoraVersionId` is the LoRA version the option
  starts on when neither the user's last pick nor the checkpoint names one. Without a row, the
  version editor offers no mode for that base model's LoRAs and the server refuses one.
- **`rules.test.ts` checks the row:** one row per base model and mode, the build has a band, and a
  fit row offers the base model's add-ons on the build.
- **The generator shows the option only on graphs that mount the shared block:**
  `samplingModeBlock` and `samplingModeSlider` (Anima), or `comfyResourceBlock` (MOSS Image,
  Fibo 2.0), all from `src/shared/form-graph/generation/sampling-mode.ts`. On those graphs the plain
  resource picker hides every sampling mode LoRA. A graph without the block shows no option.
- 🔴 **A sibling with no default checkpoint is checked against the wrong sliders, silently.**
  `catalogue-sampling-parity.test.ts` reads a base model's sliders from its graph at its
  `defaultVersionId`, else at its surface default's, in the first workflow that keeps that
  checkpoint (Fibo 2.0's txt2img swaps Edit Turbo back to Dev). Where the graph gives the sibling
  its own sliders by version id, that reads the default's band, and a band copied from the default
  passes: Fibo 2.0 Turbo once carried Dev's steps 4–60 that way. Give such a base model a
  `defaultVersionId` (as Krea 2 Turbo has) or a `FEW_STEP_BUILDS` entry, and write its band from
  its own version.

## Common patterns reference

| Pattern | Reference file |
|--------|----------------|
| Simple image ecosystem (comfy) | `form-graph/chroma.handler.ts`, `image/chroma.graph.ts` |
| Image ecosystem with version variants (different types per variant) | `form-graph/ernie.handler.ts`, `image/ernie.graph.ts` |
| Image ecosystem with version-dependent defaults (same shape) | `form-graph/seedream.handler.ts`, `image/seedream.graph.ts` |
| Simple video ecosystem | `form-graph/seedance.handler.ts`, `video/seedance.graph.ts` |
| Complex video ecosystem (txt/img/ref variants) | `form-graph/vidu.handler.ts`, `video/vidu.graph.ts` |
| Image+video on one ecosystem | `form-graph/grok.handler.ts`, `image/grok.graph.ts` + `video/grok.graph.ts` |
| Images with a per-image setting (style strength, frame position) | `image/krea2.graph.ts` (`styleReferencesDef`), `video/flux3-video.graph.ts` (`img2vid:keyframes`) + `imageEntryListDef` in `defs.ts`, `inputs/ImageEntryListInput.tsx` |

## Notes

- **Always check `@civitai/orchestration-client` first.** Skipping this step leads to hand-rolled types that drift from the orchestrator API.
- **`engine` string conventions**: `'comfy'` uses a separate `ecosystem` field; most other engines (`'sdcpp'`, `'seedance'`, `'vidu'`, etc.) use the engine string directly.
- **Sampler/scheduler**: if the provider recommends a single fixed sampler+scheduler, hardcode them in the handler rather than creating UI controls. Simpler UX and avoids bad user choices.
- **Model-locked base models**: a generation row is `modelLocked` unless its settings say `modelLocked: false`, which a base model with several user-selectable checkpoints needs. This is **not** only a form setting — `isGenerationEligible` reads the same flag through `isModelLocked` and holds every Checkpoint on the base model to the LIVE coverage column, so the staged expansion stops making community checkpoints there generatable or loadable (an `EcosystemCheckpoints` row or an auction win still does). Clearing the flag restores them on the next request. Nothing else to update: no migration, no view change, no backfill.
- **Aspect ratio source**: prefer HuggingFace model card recommended resolutions over round-number guesses. They affect output quality significantly.
- **~1M-pixel diffusion models (SDXL-style bucketing)**: don't write a bucket list. Use `SDXL_FULL_AR` (from `../defs`) — the nine SDXL buckets 21:9 → 9:21 with a 3:2 / 1:1 / 2:3 first row. Before you do, read the width/height attributes on the engine's input class in `civitai-orchestration` (`Grains.Abstractions/Workflows/Steps/ImageGen/**`): the comfy inputs take `[Range(64, 2048)] [DivisibleBy(16)]`, so all nine fit, but a provider API can be tighter — BFL's `flux1-pro` caps each side at 1440, so Flux.1 Pro uses `FLUX1_PRO_AR`, which drops 21:9 and 9:21. Any ratio that fits the engine's limits is valid; the buckets are about quality, not acceptance.
- **Custom width × height**: the `SDXL_FULL_AR*` / `FLUX1_PRO_AR` defs carry `custom` limits from `generation.constants.ts` (SD1 passes `sd1CustomDimensionLimits` itself in `sd.graph.ts`), which add a "Custom" entry to the picker. A request opts in with `value: CUSTOM_ASPECT_RATIO` and is fitted by `fitCustomDimensions` (step, side range, area and ratio caps) in the def's `input` and `correct` — so the server enforces it on every parse. Pick the group from what the model's authors document, not from what the engine accepts: `sdxlCustomDimensionLimits` / `SDXL_FULL_AR` (~1 MP: warn past 1 MP, cap 1536²), `twoMegapixelCustomDimensionLimits` / `SDXL_FULL_AR_2MP` (documented to ~2 MP: warn past 2), `fourMegapixelCustomDimensionLimits` / `SDXL_FULL_AR_4MP` (documented to ~4 MP). MP is `MEGAPIXEL` = 1024² px, and **no image may pass 4 MP = 2048²** — a product rule. `maxArea` is enforced; `recommendedArea` only warns. The Custom segment opens `CustomDimensionsModal`: its sliders grey what `sideRange` rules out, and its ratio buttons (`atRatio`) change the shape at the current pixel count. An ecosystem without `custom` snaps a custom value to its nearest bucket. Users can save custom sizes (`GenerationSizePreset`): one list per user, offered on every model whose limits accept a size unchanged and greyed out where they don't, so a new limits object needs nothing extra; add it to `allCustomDimensionLimits` so the server accepts sizes only it allows.
- **Aspect ratio order**: declaration order does not matter — `AspectRatioInput` sorts every list widest first, and a pick from "More" takes its neighbour's slot in that order. Declare widest first anyway, so the data reads the way it displays.
- **Aspect ratio `priorityOptions`**: when an ecosystem exposes more than ~5 aspect ratios, pass `priorityOptions` to `aspectRatioDef` so the UI shows a standard preferred subset up front and tucks the rest behind the "More" overflow. Use the standard preferred set `['16:9', '4:3', '1:1', '3:4', '9:16']` (as Lens and NanoBanana do) when the ecosystem supports those ratios; substitute the nearest available ratio for any it lacks (e.g. Krea2 uses `4:5` in place of `3:4`). Without `priorityOptions`, the picker fills the row from the middle of the sorted list, which is rarely the set you'd choose. On a phone, "More" opens the shared `MobileMenuDrawer` bottom sheet rather than a popover — nothing to wire.
