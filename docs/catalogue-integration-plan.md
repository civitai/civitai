# Catalogue integration plan

> 2026-10-22, updated 2026-11-04. How the explicit catalogue in
> `packages/civitai-shared/src/catalogue/explicit/` (tables and readers in `model.ts`, rows in
> `data.ts`, parity pinned by `packages/civitai-shared/src/__tests__/basemodel2.test.ts` and the app-side
> `src/shared/utils/__tests__/catalogue-*-parity.test.ts`) replaces what the site does today. The
> design is `docs/basemodel-catalogue-design.md`. Nothing is wired into the site; the replacement
> functions are staged (step 6).
>
> **End state:** the catalogue is the source of truth and `basemodel.constants.ts` is deleted, with
> every caller on the catalogue (closing condition). Until then the catalogue is a placeholder in
> code; it moves to Postgres only after the constants are gone (step 8, decided 2026-11-04).

## The model in one paragraph

A **base model** is a released weight set, with its own sampling, media types and licence; there
are no ecosystems or groups. **Support** rows say whether a base model generates, trains or is
auctioned, with which add-on types and settings. **Fit** rows say how add-ons cross from one base
model to another, one row per direction; nothing is inferred. An **accelerator** is a named recipe
(Turbo, Lightning, Hyper, LCM) by which a checkpoint of one base model, with a LoRA of that recipe
applied, samples as another base model. A **surface** is a picker entry (or a family of them)
listing base models. A **version** is filed against a base model and may override its sampling.
Few-step builds (Anima Turbo, ZImage Turbo, Flux.1 S) are base models of their own, with no
accelerator rows, so the generator offers them nothing and no flag is needed.

## Release order (decided 2026-11-06)

Several PRs, not one release:

1. **The generator first:** steps 1–3, 5 and 7, which own every ecosystem question (routing, the
   picker, presets saved under ecosystem keys).

   **Release checklist** (steps 1–3: LoRA settings, search index, generator):

   1. **Before it ships:**
      - Apply the settings backfill (`20261227120000_lora_accelerator_settings`) again, just
        before the deploy (decided 2026-11-10). Nothing in the release needs it, since a block
        alone still reads as kind turbo until the cleanup PR; item 4's run is the one that must
        come before that PR. First applied to prod on 2026-11-06, covering 128 versions with the
        block kept.
      - The search index needs nothing. `versions.accelerator` goes out ahead of the release, in
        its own PR to main (branch `feat/search-index-accelerator`). That PR's indexer reads a
        turbo block as `turbo`, so documents written before the release are already right.
        Once it deploys: apply the filterable attribute with
        `apply-models-index-filterable-attributes` (dry run first), which can take hours. Then
        queue the models with `queue-accelerator-models-reindex` (102 on 2026-11-06).
   2. **Just after it ships:**
      - Apply the settings backfill again, to catch what the previous release saved during
        the rollout.
   3. **Once a rollback is off the table**, also drop the stored checkpoint default turbo LoRA,
      which nothing reads any more:

      ```sql
      UPDATE "ModelVersion" SET settings = settings - 'generation' WHERE settings ? 'generation';
      ```

   4. **Once a rollback is off the table:** the cleanup PR. It stops writing the turbo block, and
      deletes `readAcceleratorSettings`, `writeAcceleratorSettings`, the old-block branch of
      `getLoraAccelerator`, and `turboSettingsSchema`. The generator step's compatibility goes with
      it: the resource search's `filterTurbo` and `versions.turbo` in the index (the picker's chip
      reads `versions.accelerator`). Apply the backfill once more before merging
      it, since a rollback or an open tab of the old editor may have saved a block alone.
   5. **Once the cleanup PR is deployed:** drop the `turbo` keys. This includes the `turbo: null`
      ones, which nothing reads by then:

      ```sql
      UPDATE "ModelVersion" SET settings = settings - 'turbo' WHERE settings ? 'turbo';
      ```

      Dropping them before that deploy would turn turbo off for any pod still reading the block.

2. **Then everything outside the generator, in one cutover:** the exports of
   `basemodel.constants.ts` keep their names and signatures but answer from the catalogue, so
   callers outside the generator change no imports. Parity is checked against a saved copy of
   today's answers, since the constants no longer answer independently.
   - **Groups become surfaces.** `getBaseModelGroup` and the other group exports return the surface
     key. That equals the ecosystem key for every base model except the split families (the Flux.2
     and Flux.3 Klein variants, LTXV 2/2.3/2.5, the Wan Video variants, Wan Image 2.7, ZImageTurbo and
     ZImageBase), whose group widens to their surface.
   - **The callers that read a group as a list of base models move in the same PR:** the App Blocks
     host (`IframeHost`, `PageBlockHost`), `blocks/checkpoint.service.ts`, and the auctions.
     They move to explicit base model lists or to `fit`.
   - **Open:** the one auction base keyed by a split ecosystem (`ZImageTurbo`) is re-keyed, or
     covers all of ZImage.
   - **The AIR key replaces the root ecosystem** (`getRootEcosystem`, `air.ts`). The one exception
     is Upscaler (root `upscaler`, AIR `other`).
3. **Then step 4's relabel,** which needs the few-step labels in the lookups. After that, the
   constants file is deleted (step 6), and then the catalogue moves to Postgres (step 8).
4. **After the cutover, the generator's hubs branch on surfaces** (step 9, decided 2026-11-10).

## Steps

### 1. LoRA settings: `accelerator` replaces `turbo`

Today a LoRA version's `settings.turbo` is a block (steps and CFG, each min, max, default)
whose presence is the flag. It becomes:

```ts
settings.accelerator?: AcceleratorKind // 'turbo' | 'lightning' | 'hyper' | 'lcm': the kind, not a row
settings.sampling?: Partial<Sampling>  // optional; the LoRA's own band over the target's
```

- The editor offers the kinds that have an accelerator row from the version's own base model:
  nothing where there is none, a checkbox labelled "<kind> LoRA" where there is one, a select
  where there are several. The uploader picks a kind by the name they already use, never a
  base model.
- The band inputs stay, optional, as the LoRA's own override. The recipe's target supplies
  any value left empty.
- The server refuses a kind with no accelerator row from the version's own base model.

**Data on prod (2026-11-06):** 97 Anima and 30 MOSS Image versions carry the turbo block
(on 2026-10-22, 42 and 25 with 9 and 7 distinct bands, so uploaders' bands differ and must be
kept), and 173 more carry `turbo: null`.

**Backwards compatible until the release settles.** The previous release reads only the turbo
block, mid-deploy and after a rollback. So:

- `getLoraAccelerator` (`src/shared/utils/lora-accelerator.ts`) reads `accelerator` where the
  key exists, and otherwise reads a turbo block as the turbo accelerator.
- Every save of a turbo LoRA, from the editor and on the server (`writeAcceleratorSettings`),
  also writes a full turbo block: the LoRA's own band over the target base model's catalogue
  band. For MOSS Image that equals the ecosystem preset the previous release filled in; for
  Anima it does not (Anima Turbo's band is wider and defaults to 8 steps), so a previous-release
  pod applies the catalogue band to an Anima turbo LoRA saved with blank bands. A previous-release server strips the new keys and keeps
  that block; a previous-release client's block is read as the accelerator.
- **Backfill** (`20261227120000_lora_accelerator_settings`, applied by hand, safe at any time):
  each turbo block with no `accelerator` beside it gains `accelerator = 'turbo'` and `sampling`
  (the block, unchanged), and **keeps the block**. Until the release, the live site's saves
  replace a version's settings with only the keys it knows. So an edit there drops
  `accelerator`/`sampling` (the version then reads from its block), and a new turbo LoRA arrives
  with only a block. When to apply it and when the cleanup follows: the generator release's
  checklist under "Release order".

**Built (2026-11-06):** schema, editor, server check, and the readers (the search index's
`versions.turbo`, the generator resource's kind and band) on `getLoraAccelerator`. The default
turbo LoRA check went with step 3, and the generator reads the target's band from the
catalogue; the ecosystem turbo presets are no longer read.

### 2. Search index and picker (folded into step 3)

The index side shipped to main ahead of the release: `versions.accelerator`, its filterable
attribute and the queue endpoint (see the release checklist). The picker's move from
`versions.turbo` to a kind filter is built with step 3, the only place that asks for a kind
(decided 2026-11-06).

### 3. Generator

- **The picker filters by kind.** The server's resource search takes a kind
  (`versions.accelerator = kind`) and still accepts `filterTurbo` from previous-release clients.
  The client sends both until the cleanup. The client-side version check and the generator
  resource data carry only the kind (decided 2026-11-10); a block alone still reads as kind
  turbo. Two accepted gaps: generator forms saved in the browser before the release hold a
  turbo LoRA as an ordinary LoRA until it is picked again, and a MOSS tab still running the
  previous release doesn't recognise a community turbo LoRA from its resource data until it
  reloads (it still recognises the family default and its own pick, and its Turbo only filter
  still works).
- One option per kind with an accelerator row from the checkpoint's base model, listing the
  LoRAs of that kind the fit rows say load on it, labelled with the kind. A Lightning LoRA filed
  under SDXL 1.0 is offered on Pony through Pony's own Lightning row. On Anima and MOSS that is
  the existing Turbo toggle.
- The LoRA pick is required while an option is on. **No default is stored**, so the
  checkpoint setting `settings.generation.turboLora` (one version on prod: MOSS Base) and the
  family default LoRA in `moss-image.graph.ts` are removed.
- Sampling with an accelerator LoRA applied is the target's band under the LoRA's own
  override (`samplingFor`). This replaces the ecosystem turbo presets and the clamp in
  `turbo.ts`.

**Built (2026-11-06)**, decided with Briant:

- **One option, on the graphs that mount the accelerator block (Anima, MOSS Image), wherever the
  checkpoint's base model has an accelerator row.** A new row on another base model also needs
  its graph to mount the block. It is named by the
  kind where there is one ("Turbo"), and called "Accelerator" with a kind choice where there are
  several. Anima base gains it. The MOSS toggle is the same option.
- **Switching it on opens the picker**, pinned to the kind and to the base models the fit rows
  load on the checkpoint. It is on once a LoRA is chosen; cancelling leaves it off.
- **Bands stay advisory.** With an accelerator LoRA on, the slider keeps the graph's range,
  widened (never narrowed) to take in the target's band, so Anima base reaches Anima Turbo's
  steps below 8. It recommends the LoRA's own band, clamped to that range since it is
  uploader-supplied, or else the target's band from the catalogue.
- `src/shared/form-graph/generation/accelerator.ts` replaces `turbo.ts`, and `AcceleratorRow`
  replaces `TurboRow`. The accelerator LoRA lives only in `resources`, so the `turboLora` form
  field and its checkpoint-switch swap are gone.
- **The checkpoint's `settings.generation.turboLora` is no longer accepted or read.** A
  version saved through the new release's server loses the key, whichever client sent it. A
  previous-release server then passes on no default for it, and a previous-release client's MOSS
  Turbo toggle starts on the family default LoRA.
- **The generator now loads the catalogue in the browser.** It measured 16.8 KB gzipped (2026-11-06), alongside
  `basemodel.constants` until that file is deleted.

### 4. Base models

- Few-step builds filed today under a full label move to their few-step base model: the
  official Anima-Turbo versions to an Anima Turbo base model, and community turbo merges by
  review queue.
- Each base model carries its own sampling, which replaces the slider literals in the
  family graphs as each family moves.
- **Pending SQL, not yet run (planning phase).** Once the app knows the few-step labels
  (decision 6 in `docs/basemodel-catalogue-design.md`), the official versions the graphs give
  their own sliders move to them. Two prerequisites: the Lookups group has moved (step 6), since
  the filters validate base models against the constants' list (`FiltersProvider.tsx`,
  `useModelFilters.ts`, `image-query-params.ts` use `z.enum(baseModels)`) and none of these
  labels is in it; and the labels have `GenerationBaseModel` rows, inserted in the same
  transaction, or the coverage view stops covering the moved versions. Each statement moves only
  versions still on the old label:

  ```sql
  UPDATE "ModelVersion" SET "baseModel" = 'Anima Turbo'    WHERE id IN (3108589)          AND "baseModel" = 'Anima';
  UPDATE "ModelVersion" SET "baseModel" = 'Ernie Turbo'    WHERE id IN (2863892)          AND "baseModel" = 'Ernie';
  UPDATE "ModelVersion" SET "baseModel" = 'Boogu Turbo'    WHERE id IN (3050010, 3113427) AND "baseModel" = 'Boogu';
  UPDATE "ModelVersion" SET "baseModel" = 'Lens Turbo'     WHERE id IN (2982241)          AND "baseModel" = 'Lens';
  UPDATE "ModelVersion" SET "baseModel" = 'MageFlow Turbo' WHERE id IN (3172039, 3172044) AND "baseModel" = 'MageFlow';
  ```

  Community turbo merges under these families need a review pass, not this statement.

- **Pending SQL, not written yet: per-version sampling.** The versions the graphs give their own
  sliders by id that are not few-step builds (Boogu Edit, HiDream-O1 Full and Dev, the Krea 2 API
  versions) get `ModelVersion.settings.sampling` (design doc, decision 6) before the graph
  literals are removed. A test pins each official version's sampling defaults before then (the
  day-one rule).

### 5. Generation presets

A preset is keyed by the picker entry it belongs to, `surface.key`, the same key as the
generator's per-user settings bucket. Today its `ecosystem` column holds the ecosystem key,
so presets saved on a child of a grouped family (the Wan versions, Flux.2 Klein, Flux.3 Klein
base, LTX, ZImage) carry a key that is not a surface key.

- **Visibility:** a preset shows in the entry whose key it carries. Elsewhere it shows only if
  its add-ons fit the current checkpoint through `fit` rows. The shared-root rule for
  settings-only presets goes away with ecosystems.
- **The column** keeps its name, `ecosystem`, and holds the surface key (decided 2026-11-10); a
  rename can come with step 8. Unique on (userId, ecosystem, name) as today.
- **Pending SQL, not yet run (planning phase).** Merging sibling keys can collide on that
  unique key, so a later duplicate is renamed first, with its old key appended:

  ```sql
  BEGIN;
  CREATE TEMP TABLE preset_surface(old text PRIMARY KEY, new text NOT NULL) ON COMMIT DROP;
  INSERT INTO preset_surface VALUES
    ('WanVideo1_3B_T2V','WanVideo'),
    ('WanVideo14B_T2V','WanVideo'),
    ('WanVideo14B_I2V_480p','WanVideo'),
    ('WanVideo14B_I2V_720p','WanVideo'),
    ('WanVideo-22-TI2V-5B','WanVideo'),
    ('WanVideo-22-I2V-A14B','WanVideo'),
    ('WanVideo-22-T2V-A14B','WanVideo'),
    ('WanVideo-25-T2V','WanVideo'),
    ('WanVideo-25-I2V','WanVideo'),
    ('WanVideo27','WanVideo'),
    ('WanImage27','WanImage'),
    ('Flux2Klein_9B','Flux2Klein'),
    ('Flux2Klein_9B_base','Flux2Klein'),
    ('Flux2Klein_4B','Flux2Klein'),
    ('Flux2Klein_4B_base','Flux2Klein'),
    ('Flux3Klein_base','Flux3Klein'),
    ('LTXV2','LTXV'),
    ('LTXV23','LTXV'),
    ('LTXV25','LTXV'),
    ('ZImageTurbo','ZImage'),
    ('ZImageBase','ZImage');

  UPDATE "GenerationPreset" gp
  SET name = gp.name || ' (' || gp.ecosystem || ')'
  FROM (
    SELECT gp2.id,
           row_number() OVER (
             PARTITION BY gp2."userId", COALESCE(m.new, gp2.ecosystem), lower(gp2.name::text)
             ORDER BY gp2."createdAt", gp2.id
           ) AS rn
    FROM "GenerationPreset" gp2
    LEFT JOIN preset_surface m ON m.old = gp2.ecosystem
  ) d
  WHERE d.id = gp.id AND d.rn > 1;

  UPDATE "GenerationPreset" gp
  SET ecosystem = m.new
  FROM preset_surface m
  WHERE gp.ecosystem = m.old;
  COMMIT;
  ```

  It runs after the deploy that resolves child keys to their surface, or presets saved under a
  child key vanish in between.

  Measured on prod 2026-10-23: the rewrite touches about 1,200 presets and renames 2. One
  preset carries a key for an ecosystem that no longer exists (`MiniMax`); it is already
  invisible and is left alone.

### 6. Replacing `basemodel.constants`

The explicit catalogue (`packages/civitai-shared/src/catalogue/explicit/`) becomes the source of
truth in code, shaped like the database tables it will become. Each export of
`basemodel.constants.ts` with a caller gets a new function written against the tables that does
the same job; its callers move; the export is deleted. The constants are not rebuilt from the
tables. Exports with no caller outside the file are deleted, not replaced. Until an export is
deleted, the parity tests check that the new function answers as the old one did.

**Until the constants are deleted** (temporary tooling): `data.ts` is generated from the constants
by `tablesFromConstants` (`from-constants.ts`) through
`pnpm exec tsx scripts/catalogue/render-explicit-catalogue.ts` (not `pnpm run tsscript`, which
fails on Windows), which also writes `workflow-base-models.ts`. Re-run it after every merge of
main that touches the constants, the trainers or the graphs. A re-render keeps each generation
row's `defaultVersionId` and `defaultFor` as `data.ts` declares them; everything else is
regenerated.

**After:** once the last caller has moved, the builder and renderer are deleted with the
constants, along with everything that compares against them: `basemodel2.test.ts`, the
`parity.test.ts` tests that read the constants, `catalogue-air-parity.test.ts`, and
`catalogue-sampling-parity.test.ts` with `graph-sampling.ts` once every family graph reads its
sampling from the catalogue (until then the two can drift). `catalogue-training-parity.test.ts`
(it reads only the trainers) and the workflow coverage test in `catalogue-workflow-parity.test.ts`
(every base model that generates offers a workflow, and every listed one generates) stay. `data.ts`
and `workflow-base-models.ts` are then edited by hand, starting from `addLike` and `supportLike`,
under the data rules in `catalogue/explicit/__tests__/rules.test.ts`, which reads no constants:
`supportProblems`, `baseModelProblems`, `tableProblems` (every id a row names exists; one fit row
per direction and type; one accelerator per kind and base model, whose target has sampling;
unique surface keys), and `familyDrift`. The licence guards (`base-model-license-parity.test.ts`,
`restricted-base-models-parity.test.ts` and the per-licence tests) read the constants' licences and
are re-pointed at the catalogue's `licence` rows, not deleted.

| Group              | Old exports                                                                                                                                                                                                                                                                                                                                                                   | Replaced from                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Lookups            | `baseModels`, `baseModelRecords`, `activeBaseModels`, `getActiveBaseModels`, `baseModelByName`, `baseModelSelectData`, `DEPRECATED_BASE_MODELS`, `defaultBaseModel`, `BaseModel` (becomes `string`), `Range` (the catalogue's)                                                                                                                                                | `base_model`, by `hidden` and `disabled`       |
| Compatibility      | `getCompatibleBaseModels`, `areResourcesCompatible`, `filterCompatibleResources`, `getResourceGenerationSupport`, `getGenerationBaseModelResourceOptions`                                                                                                                                                                                                                     | `fit` (`compatibleAddons`, `addonLevel`)       |
| Generation support | `getGenerationSupport`, `isModelSupported`, `isBaseModelGenerationSupported`, `isBaseModelGenerationDisabled`, `hasGenerationSupport`, `getEcosystemDefaults`, `allEcosystemDefaultVersionIds`, `getGenerationEcosystemsForMediaType`, `isModelLockedBaseModel`, `isEcosystemExperimental`, `getCanAuctionForGeneration`, `SELF_HOSTED_ECOSYSTEM_KEYS`, `getEcosystemSetting` | `base_model_support` and its settings          |
| Surfaces           | `getEcosystemDisplayItems`, `EcosystemDisplayItem`, `getEcosystemGroupByKey`, `getEcosystemGroup`, `ecosystemGroups`, `ecosystemFamilies`, `ecosystemFamilyById`, `ecosystems`, `getEcosystemSupport`                                                                                                                                                                         | `surface`, `base_model.surfaceId`              |
| Per base model     | `getBaseModelMediaType`, `getBaseModelSeoName`, `getBaseModelLicense`, `baseModelHasFileSize`, `baseModelSupportsClipSkip`, `MODEL3D_ECOSYSTEM_KEYS`                                                                                                                                                                                                                          | `base_model` columns and `settings`, `licence` |
| Routing            | `BaseModelGroup`, `ecosystemByKey`, `ecosystemById`, `getEcosystem`, `getRootEcosystem`, `ECO`, `getBaseModelsByEcosystemId`, `getBaseModelGroup`, `getBaseModelsByGroup`, `getBaseModelConfig`, `getBaseModelEngine`, `getBaseModelGenerationConfig`, `getGenerationBaseModelAssociatedGroups`, `workflowConfigs` (in `generation/config/workflows.ts`)                      | `base_model.key` (step 7)                      |
| Turbo              | `getEcosystemTurboSettings`, `TurboSettings`                                                                                                                                                                                                                                                                                                                                  | `accelerator` (steps 1–3)                      |

`DEFAULT_UPSCALER` and `DEFAULT_UPSCALER_AIR` name a version, not a base model, and move to the
generation constants unchanged. The other exports of `basemodel.constants.ts` have no caller
outside the file (swept 2026-11-04, after the table gained `BaseModel`, `BaseModelGroup`, `Range`,
`baseModelRecords` and `isBaseModelGenerationDisabled`) and are deleted, as are
`getResourceEcosystemCompatibility` and `getGenerationBaseModels`, which have none either;
re-sweep before deleting. `isBaseModelGenerationDisabled` is the generator's off switch
(`generation.service.ts`): it answers true for a disabled base model or one whose generation an
override switches off (Ideogram 4.0), and false for an unknown one, which neither
`isBaseModelDisabled` nor `!isSupported` matches. Tests that import the constants for their own
assertions (the training-wiring, upscaler, self-hosted and licence tests) move to the new
functions or go with the export. The file is deleted with its re-export shim,
`src/shared/constants/basemodel.constants.ts`. The first five groups move independently. `DEPRECATED_BASE_MODELS` becomes the
`disabled` base models; there is no separate `deprecated`.

**Licences have a second copy in the app, and most enforcement reads that copy.** It lives in `src/server/common/constants.ts` as `baseLicenses` and `baseModelLicenses`, keyed by base model name. That copy decides:

- the licence a version page shows (`getDisplayedBaseModelLicense`, plus the licence slug in `model-version.controller.ts`);
- the commercial-use override (`getEffectiveCommercialUse`, `nonCommercialBaseModels`);
- the mature restriction (`nsfwRestrictedBaseModels`);
- same-licence enforcement (`getEffectiveDifferentLicense`, `sameLicenseBaseModels`).

The package's licences (`getBaseModelLicense`) have two readers: the generator footer (`FormFooter.tsx`) and creator-studio's licensing-fee check (`apps/creator-studio/src/lib/server/monetization/licensing-fee.ts`), which refuses a fee on any base model whose licence is `nonCommercial`. The app copy decides commercial use everywhere else, so the two can answer differently for the same base model.

Both copies move to the catalogue's `licence` table with the per-base-model group, and the app copy is deleted. #7785 checked every licence row against its source and made the two copies agree: every base model except the ODOR, Other and Upscaler catch-alls has a licence, and `src/server/__tests__/base-model-license-parity.test.ts` fails on any field the copies disagree on. Left for the move:

- **Turbo builds:** the Anima, Ernie, MOSS Image, Boogu, Lens and MageFlow Turbo base models exist only in the catalogue, on their original's licence row. The app copy needs no entry for them, since it is deleted at the move.
- **Mature:** the app lists the mature levels (`restrictedNsfwLevels`) where the package sets `disableMature`. Both restrict the same levels, so `restrictedNsfwLevels` goes.
- **Agreements:** `civitaiLicenseAgreements` (MiniMax H3's agreement with Civitai) has no catalogue home yet. It moves to the base model's settings, with attribution (below).

Non-commercial flags stay exactly as main has them (decided 2026-11-04). Some licences named non-commercial leave the flag off on purpose: CircleStone (Anima), FLUX.1 [dev] (Flux.1 D) and CC BY-NC 4.0 (YuE2).

Decided 2026-11-04:

- **A licence is optional.** A base model can have none: today only the catch-alls (ODOR, Other, and the Upscaler for upscale models) do.
- **Selling generation means Civitai holds an agreement.** Every base model the generator offers is covered by one, whatever its public licence says about hosting, revenue caps or commercial use; the catalogue does not track the agreements themselves. It records an agreement only where the product shows it (MiniMax H3's notice).
- **Attribution is set per base model, not on the licence.** The string a base model must show ("Built on NVIDIA Cosmos" for Anima, "Powered by PurpleSmartAI, INC" for Pony V7) depends on that model's lineage or agreement, not on the licence text another model could share. It moves to the base model's settings, beside Civitai's own agreements, and the licence keeps name, link, notice and its restriction flags. Not built yet: `LicenceRow` still carries `poweredBy` and `attribution`, and `baseModelSettingsSchema` has no key for either.
- **The catalogue gets no mature-generation flag.** API-only models do not allow mature generation, so neither vendor use policies nor a generation-support setting add one. The licence's `disableMature` stays for what it does today: restricting the content posted on that base model's versions (`nsfwRestrictedBaseModels`).

**Database tables that copy base model facts.** Three tables hold base model lists today, kept
by hand at onboarding. They are derived from the catalogue once it is in the database (step 8,
decided 2026-11-04); until then onboarding keeps writing them:

- `GenerationBaseModel`: the base models whose community checkpoints and LoRAs the coverage view
  counts as generatable. Derived from the enabled generation rows that are not API-only. The step
  4 relabel inserts its rows first.
- `RestrictedBaseModels`: the mature-restricted list the hourly `reconcile-restricted-images` job
  and the image feeds read, with copies in `apps/event-engine`'s feed constants and the
  `event-engine-common` submodule. Derived from `licence.disableMature`.
  `restricted-base-models-parity.test.ts` keeps them in line until then.
- `EcosystemCheckpoints`: per-version coverage overrides. A new base model's `defaultVersionId`
  generates only once covered, which the catalogue does not check (design doc, decision 2a).

**Staging: `packages/civitai-shared/src/basemodel2/`** (exported as `@civitai/shared/basemodel2`),
one file per area: `base-models.ts` (lookups and per-base-model facts), `generation.ts` (support,
defaults, compatibility, add-on options, accelerators), `training.ts`, `auctions.ts`, `surfaces.ts`. Functions are
written by intent, keyed by base model key, not as copies of the old exports: a caller of an old
export that has no counterpart (`getBaseModelGroup`, `getBaseModelsByGroup`) moves to whatever
answers its question, usually a surface or the base model itself. `training.ts` holds the
training AIR lookups; the trainer's parameters join it when the trainer moves.
`packages/civitai-shared/src/__tests__/basemodel2.test.ts` holds each function to the export it
replaces for every base model. Written: `resolveBaseModel`, `getDefaultBaseModel` and the
workflow availability (step 7). Not written yet: the rest of the routing group (the graph arms,
handlers and gate rules). A grouped picker entry names each member as its ecosystem did ("LTX
Video 2" for LTXV2), which the generation row keeps as `label` (`getGeneratorLabel`); the base
model's own `name` stays as the select lists show it today.

**Behaviour changes that ship with the cut-over.** These are deliberate, so the caller that moves
onto the new function changes behaviour with it; each is part of the final state, and none is to
be fixed in today's constants first:

- **Auctions are managed by the catalogue's auction rows** (`canAuction`), and a disabled base
  model takes no bids. Today `getCanAuctionForGeneration` hard-codes the rule and never looks at
  `disabled`, so the disabled base models still appear in auctions. Its callers
  (`BidModelButton.tsx`, `auction.utils.ts`, the `handle-auctions` job) move to `canAuction`, and
  add-on auctions are keyed by surface (step 7).
- **Other has no media type or preset settings:** it stands for an unknown architecture.
  Today's resolver already answers no media type for it.
- **No lock on base models that do not generate** (LTXV, Mochi, the original Wan Video ones, and
  Ideogram 4.0, switched off by an override); today's list carries their ecosystems' unused
  settings, which nothing acts on.
- **No default checkpoint on ecosystems that do not generate** (LTXV, Mochi, Other), so the
  compatibility modal stops prefetching their three versions.
- **No experimental flag on base models that do not generate:** the catalogue keeps it on the
  generation row, and SD 3 and 3.5 have none. Re-enabling SD 3 means setting it again.
- **The 3D models answer `model3d`** (decision 2), and a base model with several media types
  answers the item's own (Grok). So the 3D entries leave the picker's image list and appear only
  under model3d.
- **An add-on is offered only where it can generate.** Today's resource options
  (`getGenerationBaseModelResourceOptions`) list AuraFlow LoRAs on Pony V7, which generation then
  refuses because AuraFlow does not generate LoRAs; `getAddonOptions` leaves them out, as the
  picker's own list (`getCompatibleBaseModels`) already does. The resource options likewise still
  list Ideogram 4.0, switched off per base model (`supportOverrides`). They also narrow the post
  editor's resource picker (`AddedImage.tsx`), which drops checkpoints from the list and treats an
  empty list as unfiltered. `getAddonOptions` answers nothing for Ideogram 4.0, which does not
  generate, and only checkpoints for Ideogram 4.5, which takes no LoRAs, so that picker becomes
  unfiltered for images of either.
- **An accelerator samples as its target's band** (design doc, decision 5). Anima's turbo LoRAs
  move from today's preset (steps 8–16, CFG 1–1.4) to the Anima Turbo checkpoint's band (steps
  1–15, CFG 1–2); a LoRA whose owner set its own band keeps it.
- **Each few-step build the graphs give their own version ids** (`FEW_STEP_BUILDS`) **names its
  first version as its default checkpoint**, so it is prefetched with the others.
- Nothing takes an ecosystem key. Old functions that accept "base model name or ecosystem key"
  are replaced for base model keys only; ecosystem-key callers move with routing.

**Rules for the move:**

- **`base_model.key`** replaces the ecosystem key the graphs and orchestrator handlers branch on;
  display names and ids are not branched on. Once the handlers branch on a key that is data, a
  fallback for an unknown key is reachable, so the commit that moves them makes these throw, as
  `stable-diffusion.handler.ts` already does: `z-image.handler.ts` (`?? 'turbo'`),
  `flux2-klein.handler.ts` (`?? '9b'`), `flux2-klein.graph.ts` (`ecosystemToMode[…] ?? '9b'`) and
  `zimage.graph.ts`'s `modeOf` (`default: 'turbo'`).
- **`getBaseModelGroup` has callers a grep for its name misses:** two wrappers in
  `generation.constants.ts` call it. `getBaseModelSetType` is called by the bid button,
  `ResourceSelectCard`, `blocks.router.ts`, and the App Block checkpoint and workflow services.
  `getBaseModelFromResources` is called by `caches.ts`, `generation.service.ts`,
  `image.service.ts` and `legacy-metadata-mapper.ts`. (`getBaseModelFromResourcesWithDefault`
  has no callers; only `getResourceGenerationType`'s parameter type names it.) `blocks.router.ts` relies on an unknown key
  answering `'Other'` to refuse App Block LoRA and checkpoint pairs, so the port refuses both an
  unknown key and Other. None of the `getIs*` helpers there have callers; they are deleted, not
  ported.
- **One fit row per direction and model type** (decision 3; the primary key is (from, to, type);
  `tableProblems` checks it while the rows live in code).
- **The seed is made from what is deployed.** Every merge of main re-renders `data.ts` from the
  constants actually on main, never a copy from an earlier branch, until the constants are
  deleted; after that `data.ts` is the source and the database is seeded from it (step 8). A check
  compares against that run's own output, never a fixed count: a pinned row count turns correct
  data into a failure.
- **AIR checks.** `orchestration-new.service.ts` compares a caller-supplied AIR segment on a
  training-epoch blob with the blob's own (two call sites), so an owned blob cannot be relabelled
  under another base model; `raw-air-seed.ts` uses the same lookup. With AIR per base model,
  several base models share a segment (`sdxl` among them), so there is no single row to find. The
  port checks that some base model carries the segment and compares segments directly; it must
  not pick one base model by segment. The segment on an epoch AIR is not an AIR segment at all:
  the Training Studio builds it from the training run's orchestrator ecosystem name
  (`loraBlobAir(d.ecosystem, …)`), and today's lookup (`getEcosystemByAirSegment`) matches that
  name against ecosystem keys. Several training names match none (`flux2klein`, `wan`, `ltx2`,
  `ltx23`, `ltx25`, `ace_step_15`, `ace_step_15_xl`, `ideogram4`), so by the code those runs'
  "Generate with this epoch" hand-off is refused today. The child keys the lookup also accepts
  (`pony`, `illustrious`, `flux2klein_9b` and others) are names no hand-off sends. So no alias
  list: the port looks base models up by `getBaseModelsByTrainingAir`, over the training row's
  `trainingAirs` (design doc, decision 2a).
- **Authoring helpers ship with the admin UI** (step 8). `addLike` and `supportLike` write every row a new
  base model needs from one like it. Without them each base model is hand-authored, and a wrong
  family assignment writes a wrong row per pair (`familyOf` requires full both ways for every
  shared type, in the mock-up).
- **`FEW_STEP_BUILDS` leaves the package.** Its version ids are inputs to the step 4 relabel, and a
  stale id matches nothing silently. They move into the relabel SQL, and the package keeps only
  the base models.
- **Onboarding skills.** `add-ecosystem`, `add-generation-support`, `add-training-support`,
  `add-trainer-model`, `onboard-generator-model`, `official-model-admin`,
  `add-prompt-enhancement-guide`, `ecosystem-seo-page` and `generation-gate-rules` write or read
  `basemodel.constants` or ecosystem keys. They are rewritten before the constants are deleted to
  add every row a base model needs: base model (with its id, today's `BM`), licence or none,
  support (with `defaultFor` and `trainingAirs` where they apply), fit, accelerator, surface, the
  `workflow-base-models.ts` entry, and, until step 8, the `GenerationBaseModel`,
  `RestrictedBaseModels` and `EcosystemCheckpoints` rows.

### 7. Generation routing

The generation form, its graphs and the orchestrator handlers branch on the ecosystem key today.
They move to the base model key (decided 2026-11-02, after a sweep of the form, client and
server).

**The base model is the form's value; the surface is derived.**

- The form field is `baseModel`, a base model key, declared on each output hub. The
  `ecosystem` the arms, family graphs and handlers read is derived from it (decided 2026-11-10),
  so they keep branching on today's keys unchanged. A surface is a list in the picker: choosing one sets `baseModel` to the surface's `defaultBaseModelId`, and the model opens
  on that base model's `defaultVersionId`.
- Two reusable rules keep `baseModel` and `model` in line. A `baseModel` the model does not match
  moves the model to that base model's default version; a model of another base model moves
  `baseModel` to it (today's `modelWins`). Picking an SD 1.5 LCM checkpoint while on SD 1.5 moves
  `baseModel` to SD 1.5 LCM.
- **A base model without a default checkpoint** (decided 2026-11-10): the picker offers surfaces,
  and each surface's default base model is what a pick sets, so a sibling such as SDXL Lightning
  is reached only by picking one of its checkpoints. Where a surface's default base model has no
  default checkpoint, the model field stays empty and submitting without one is a form error.
  Where gate rules hide the default base model from a user, a pick sets the first usable base
  model on the surface (default first, then the surface's order); with none usable the surface
  shows disabled.
- Graphs with no `model` field (Grok, the 3D graphs) sit on surfaces with one generating base
  model, which is the value. Standalone workflows (upscale, remove background, interpolate, video
  enhance, avatar) have no base model and keep branching on the workflow.
- The graphs keep their selection logic and are re-keyed, not redesigned. Wan's version picker,
  T2V/I2V switch and v2.1 resolution already pick the variant and move the model with it
  (`deriveWanBackendEcosystem`). The picker sets `baseModel` (phase 2, built 2026-11-10). The
  ZImage, Klein and Qwen modes only read the family key; a model pick (ZImage, Klein) or a picker
  entry (each Qwen version is its own surface) sets `baseModel`. Re-keying `wanVersionDefs` to
  base model keys, and the sd/ltx/wan derived values emitting `baseModel` in place of
  `ecosystem`, go with step 9: the handlers read the emitted `ecosystem`, so moving it earlier
  would add a translation to each handler that step 9 removes again.
- The arms stay keyed by the derived `ecosystem`, and so do the tables that read it
  (`VID_QUANTITY_ECOSYSTEMS`, `SDCPP_SUPPORTED_ECOSYSTEMS`, `EXPERIMENTAL_MODE_SUPPORTED_MODELS`,
  the sampler compatibility table). Re-keying them per base model is not needed for parity
  (decided 2026-11-10).
- A guard: every base model with an enabled generation row has a surface (`supportProblems`,
  live) and reaches exactly one arm per hub (not written yet: it comes with the re-keyed arms in
  step 9). MOSS Image Turbo, which had none, is listed on the MOSS Image surface.
- The surface is never stored in params; it follows from the base model. It names the per-user
  settings bucket (every bucket string today already equals a surface key) and the preset key
  (step 5).

**Built (2026-11-10), phase 1 of the step:** each output hub's `baseModel` field is the selection,
stored at `baseModel@<output>`, and its `ecosystem` is derived from it
(`src/shared/form-graph/generation/base-model.ts`: the surface key, or the base model row's
`legacyEcosystemKey`, set on the split families).
`ecosystem` is a field corrected to follow `baseModel`, so sd, ltx and wan keep emitting their
own derived value. An ecosystem key `set()` on the store as `ecosystem` (`legacySelectionRules`) or
as `baseModel` (the field's `correct`), sent to the server or any parse caller (`normalizeSelection`,
which `reconcileSelectors` runs before every parse), or saved at `ecosystem@<output>` (`migrateSelectionStorage`, which keeps
the old address for a rollback) is read as its base model. The keys a workflow offers reach the
same arm as before; the legacy root key `WanVideo` now resolves to its surface's default (Wan 2.5)
rather than the workflow default. A model pick moves `baseModel` to the model's own base model,
siblings included, except where `modelWins` already refused (a locked model slot, a family that
serves no workflow).

Not in phase 1, because the selection still opens on its family's checkpoint and gates name
family keys: a surface pick setting the base model's own `defaultVersionId`, the empty model and
form error where it has none, and the first usable base model of a gated surface. They come when
the defaults and gate targets move (the cutover and the gate phase). When gate targets move to base model
keys, the field's input and output checks and the server's `refuseGatedSelection` move in the
same change: all three gate on the family key today, which agrees with the gate targets only
while the family keys equal the constants' ecosystem keys (pinned in `base-model.test.ts`). The picker still lists
ecosystems through the constants until the cutover.

**The gate phase, redesigned (proposed 2026-11-10, not built).** Phase 1 left the selection hard
to read. Its field holds three jobs (gate availability, workflow compatibility, and the
base model to family key translation), and the policy that workflow, base model and model agree
is split across four mechanisms whose order matters. The stored `GateRule` shape (one named gate,
any number of targets) stays; what changes is how it is used. The gate phase builds two things,
then moves the targets to catalogue keys on them:

- **Availability, resolved once.** One cached value per context (keyed on the gate rules and the
  self-hosted toggle, so no context builder changes): `stateOf(kind, key)` and
  `offer(workflow)`, the ordered options a workflow offers, each a base model with its surface
  and state, hidden ones left out. The self-hosted toggle is folded in there as one more source.
  Every reader of gate states uses it instead of folding the rules itself (`rulesToStates` runs
  at about eight sites today), and the picker renders `offer(workflow)` in place of the
  compatible, hidden and states lists it is handed now.
- **One selection resolver.** A pure `resolveSelection({ workflow, baseModel, model },
availability)` returns the corrected `{ workflow, baseModel }` and notes on what moved. It
  replaces the field's `correct`, `selectorCoherence`, `modelSelectorRules` and the policy in
  `reconcileSelectors`: the store attaches it as one rule on the three keys, and the parse boundary
  and the server call it. The `baseModel` field is left with a plain input (drop what is not
  offered) and output (refuse what is disabled).
- **Then the targets move** to surface and base model keys, with the post-deploy rewrite of
  stored rules, and the translation in every check goes. The legacy key paths stay until no
  stored value needs them; the derived `ecosystem` stays until step 9.

Files it touches (a sizing from a sweep, to confirm when it is built):

| Area                          | Files                                                                                                                                                                                        |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Availability                  | `shared/generation/gates.ts`, `form-graph/generation/ecosystem-gates.ts` (replaced), `checkpoint.ts` (version gates), the workflow field in `hub.graph.ts`                                   |
| Gate readers in the UI        | `generation_v2/inputs/workflow-visibility.ts`, `generation_v2/gate-block.ts`, `Generation/footer-parts.tsx`, `generation_v2/inputs/BaseModelInput.tsx` (renders the offer)                   |
| Selection resolver            | `form-graph/generation/reconcile.ts`, `selector-coherence.ts`, `shared.ts` (`baseModelDef`), the image and video hubs, `video/ltx.graph.ts` and `image/sd.graph.ts` (`effectiveEcosystemOf`) |
| Server                        | `orchestration-new.service.ts` (`refuseGatedSelection`, `validateInput`), `generation.service.ts` (`canGenerate` blocked targets)                                                            |
| Callers of the parse boundary | `WhatIfProvider.tsx`, `legacy-metadata-mapper.ts`, `field-probe.ts`                                                                                                                          |
| Tests                         | the reconcile, base-model-selection, gates and ecosystem-correction suites; test contexts keep their shape                                                                                   |

**Params keep the field name `baseModel`.** New generations record the base model key there, in
place of `ecosystem`. Old params and `Image.meta` hold an ecosystem key in `ecosystem` or
`baseModel`, so one function reads any of them: `ecosystem` first, then `baseModel`; a base model
key is that base model; a surface key is the surface's default base model; otherwise the AIR of
exactly one base model is that base model (`resolveBaseModel`). Every ecosystem key in the
constants that has a base model resolves to one on its own family's surface, except the four
`Flux2Klein_*` keys, whose base models share the AIR `flux2`: those params always carry a model,
which decides. (`Haiper` and `Lightricks` have no base model and resolve to nothing.)
An old value cannot be
told from a new one (`Anima` was the ecosystem and is now the base model), and need not be: both
land on the same surface, and the selected model decides the base model wherever there is one.
The same function reads `ENGINE_TO_BASE_MODEL`'s results, presets' saved `values.ecosystem`, and
an `ecosystem` sent by API callers (`generateFromGraph`, `whatIfFromGraph`), App Blocks and preset
image generation, which is accepted as a deprecated alias until those callers move. Readers that
show `meta.baseModel` as a base model label (the bounty page, `model.controller.ts`) become
correct for new images.

**Defaults per output type.** The generation row's settings gain `defaultFor: OutputType[]`, set
on one base model per output type: ZImageTurbo (image), MiniMax H3 (video), ACE Audio (audio),
PolyGen (model3d), the picks hard-coded in the hubs today. `getDefaultBaseModel(outputType)` reads
it, and `supportProblems` refuses a missing or second default and a default that does not
generate its type.

**Workflow availability** keeps today's shape, each workflow listing what offers it, but lists
base model ids instead of ecosystem ids, in code beside the graphs. Base models that inherit a
workflow through their ecosystem today (SDXL Lightning and Hyper under SDXL) are listed
explicitly, and the `aliases` entries fold into the lists. The Wan `workflowGroups` override,
which shows T2V and I2V on every Wan base model, folds in too: every Wan base model is listed
under both, since the graph picks the T2V or I2V backend from the mode. Staged as `workflow-base-models.ts` (written by the
renderer) and `workflow-availability.ts` in `src/shared/generation/config/`; a parity test holds
them to today's functions for every base model that generates (a base model switched off, such as
Ideogram 4.0, offers no workflow, where today its ecosystem's list still offers it), and checks that every base model that generates offers a workflow and
every listed id generates.

**Gate rules and generator messages** target `surfaces` and `baseModels`, beside `workflows` and
`modelVersionIds`. A surface target covers every base model on the surface, including later ones.
The stored rules (`gateRuleSchema` in `src/shared/generation/gates.ts`, whose `ecosystems`
target this replaces) are rewritten once, by a script run after the deploy that reads the new
targets and before `ecosystems` is dropped: an ecosystem key that is a surface key becomes a
surface target (`SDXL`, `Flux1`), and a narrower key becomes base model targets
(`WanVideo-25-I2V` becomes Wan Video 2.5 I2V), so each rule covers what it covers now; rule ids
stay, including the gates held for onboardings in flight. The moderator
generation-config page, the experimental targets and the `generation-gate-rules` skill move with
them. `base_model.hidden` is not a gate: MOSS Image Turbo is hidden and generates.

**Auctions.** `AuctionBase` gains `kind` (`addons`, `misc`, `checkpoints`) and `surface`, set only
for `addons`; `ecosystem` is dropped once its readers move. That is a migration and a backfill:
an enum `kind` deploys the regenerated client first, and the unique key `(type, ecosystem)`
becomes `(type, kind, surface)`. The three kinds today, all keyed by
`ecosystem`:

| `ecosystem`      | Auction                    | Accepts                                                               | Special handling                                                               |
| ---------------- | -------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| an ecosystem key | `featured-resources-<key>` | that ecosystem's add-on options, checkpoints excluded                 | none                                                                           |
| `Misc`           | `featured-resources-misc`  | the `miscModelTypes` (ControlNet, Upscaler, Poses, …), any base model | listed last; base model not checked                                            |
| null             | `featured-checkpoints`     | checkpoints of base models that can be auctioned                      | the auction job writes winners to `CoveredCheckpoint`, making them generatable |

The backfill sets `kind`, and `surface` to the ecosystem key, which is already a surface key for
every add-on auction except `ZImageTurbo` (becomes `ZImage`); slugs stay. An add-on auction
accepts the union of `getAddonOptions` over its surface's base models, which keeps today's
cross-family partial fits (the Pony auction takes SDXL LoRAs) and adds the Turbo siblings (Anima
Turbo, Boogu Turbo, SDXL Turbo). It also drops add-on types a surface's base models no longer
generate: on Ideogram the union is empty (4.0 does not generate, 4.5 takes no LoRAs), and an empty
list leaves the auction's picker unfiltered, so such a surface needs an explicit answer before it
moves (open). The bid button sends a resource to the auction of its base
model's surface (an SDXL Lightning LoRA to `SDXL`), and the auctions page groups by surface. The
checkpoint auction stays one auction across surfaces; a winner's base model is read from its
version, never copied. Surfaces change only when base models are added, so an auction's scope is
stable.

**Also moving:**

- **SD draft mode** stays in code (`getSdDraftMode`), keyed by base model, outside the accelerator
  work.
- **Raw AIR landing** (`/generate?air=`, `raw-air-seed.ts`) lands on the AIR's resource, and the
  model decides the base model; it never picks one by segment.
- **Prompt enhancement** sends `base_model.air` to the orchestrator's guide lookup for every
  ecosystem (`promptEnhancement.ts` sends `getAirEcosystem(ecosystem)` today, not only for LTX). An
  unnormalised value misses the guide and permanently registers a bogus entry, so never send a
  base model key there.
- **Ecosystem SEO pages** (`ECOSYSTEM_SEO`, keyed by ecosystem key, and
  `ecosystem-seo.service.ts`, which lists base models by ecosystem id) move to surfaces, keeping
  their public slugs (`slug`, else the key lower-cased). The `ZImageTurbo` entry, whose surface is
  `ZImage`, keeps `/ecosystems/z-image`.
- **Saved browser state** is mapped once by the function above: `workflow-preferences.store`,
  `workflow-history.store` and the old `generation-graph.ecosystem.<key>` checkpoint key.
  `ecosystem-group-preferences.store` is deleted. (The form's `ecosystem@<output>` selection is
  mapped in phase 1.)
- **Old values elsewhere:** the lineage passthrough that returns old params unchanged runs them
  through the function, and the queue filter matches orchestrator workflow tags by old ecosystem
  keys as well as new base model keys, since old tags are permanent.
- **Readers to reassign:** `QueueItem` and `MetadataExtractionPanel` stop writing
  `params.ecosystem` and send only the model; the hard-coded `PolyGen` replays and the
  `ecosystem_*` correction reasons feeding the substitution metric move to `baseModel`. (The reset
  exclude lists name `baseModel` since phase 1.)
- The `imageGen` input's `ecosystem` is each handler's engine name and stays as it is.

### 8. The catalogue moves to Postgres

After the constants are deleted and every caller reads the catalogue (decided 2026-11-04). The
tables are created by a migration under `packages/civitai-db-schema/prisma/migrations/`, applied
by hand, and seeded from `data.ts`, which is the source by then. In the same step:

- `GenerationBaseModel` and `RestrictedBaseModels` are derived from the catalogue (generation rows,
  `licence.disableMature`), not kept by hand, and the event engine's feed copies read the same
  source. `EcosystemCheckpoints` either becomes a check that each `defaultVersionId` is covered,
  or the coverage view reads the defaults.
- Readers that import `data.ts` statically read through a cached service instead.
- The admin UI ships, with `addLike` and `supportLike`.

`docs/base-model-constants-management.md` is an older database plan built on ecosystems and
groups; this step and the design doc replace it.

### 9. The hubs branch on surfaces

After the cutover (decided 2026-11-10). Until then each output hub branches on `ecosystem`, the
old ecosystem key derived from `baseModel` (step 7), because handlers, the sd/ltx/wan wire field,
saved params, remix data and presets all carry those keys.

- Each hub's `branch('ecosystem', …)` becomes `branch('surface', …)`, on the surface key derived
  from `baseModel`. A split family is one arm, and reads `baseModel` for its variant (Klein
  9B/4B/-base, the Wan and LTX versions, ZImage Turbo/Base).
- Handlers choose the orchestrator model from the base model, not the arm's `ecosystem` literal.
- Deleted with it: `legacyEcosystemKey` on the base model row, and `normalizeSelection`'s
  ecosystem-key paths once no stored value needs them.
- Not branching on `baseModel` itself: every base model would become an arm literal, most arms
  would repeat their surface, and the inferred types would grow with the catalogue.

Phase 2 of step 7 moved the last store write inside an arm (the Wan version picker) to
`baseModel`. The sd/ltx/wan derived values still emit `ecosystem` for the handlers, and move with
them here.

## The day-one rule

Compatibility answers are preserved exactly; the evidence-backed differences recorded in
`docs/basemodel-weights-lineage-research.md` are later, reviewed data changes. Sampling
defaults per official version and toggle state are pinned by a test before cut-over (not written
yet; step 4).

## Closing condition

Done when all of these hold, and the catalogue's data rules (`rules.test.ts`) pass:

1. `packages/civitai-shared/src/basemodel.constants.ts` and its shim
   `src/shared/constants/basemodel.constants.ts` are deleted, with `basemodel2.test.ts`, and
   `basemodel2/` is renamed `basemodel/`.
2. `git grep -nE "settings\.turbo|turboLora|getEcosystemTurboSettings|versions\.turbo|baseModelLicenses|baseLicenses|civitaiLicenseAgreements|getEcosystemByAirSegment|ecosystemGroups"`
   over `src apps packages .claude/skills` finds nothing.
3. The step 1, 4 and 5 SQL has run: on prod no `ModelVersion.settings` has a `turbo` key, and no
   `GenerationPreset.ecosystem` holds one of step 5's child keys.
4. No stored gate rule has an `ecosystems` target, and `AuctionBase.ecosystem` is dropped.
5. Step 8 is done: the catalogue is in Postgres, and `GenerationBaseModel` and
   `RestrictedBaseModels` are derived from it.

Delete this file then.
