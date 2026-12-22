# Catalogue integration plan

**Status:** in progress. The generator steps (1–3, 5, 7 and 9) shipped in v5.1.682. The step 6
cutover (`feat/catalogue-cutover`) moved every caller to the catalogue and deleted
`basemodel.constants.ts`. Left: step 4's relabel, the `AuctionBase` re-key and gate-rule target
migration (closing condition 4), step 8a's decision, step 8 (the catalogue moves to Postgres),
then the cleanup PR and the `basemodel/` rename.

> 2026-10-22, updated 2026-12-21. How the explicit catalogue in
> `packages/civitai-shared/src/catalogue/explicit/` (tables and readers in `model.ts`, rows in
> `data.ts`, held to the data rules by `__tests__/rules.test.ts`) replaces what the site did with
> `basemodel.constants.ts`. The design is `docs/basemodel-catalogue-design.md`.
>
> **End state:** the catalogue is the source of truth, with every caller on it (closing
> condition). Until step 8 it lives in code (`data.ts`, edited by hand); it moves to Postgres only
> after the constants are gone (decided 2026-11-04).

## The model in one paragraph

A **base model** is a released weight set, with its own sampling, media types and licence; there
are no ecosystems or groups. **Support** rows say whether a base model generates, trains or is
auctioned, with which add-on types and settings. **Fit** rows say how add-ons cross from one base
model to another, one row per direction; nothing is inferred. A **sampling mode** (Turbo,
Lightning, Hyper, LCM) is what a LoRA of that mode switches a checkpoint of one base model to: it
samples with the mode's band. A **surface** is a picker entry (or a family of them)
listing base models. A **version** is filed against a base model and may override its sampling.
Few-step builds (Anima Turbo, ZImage Turbo, Flux.1 S) are base models of their own, with no
sampling mode row, so the generator offers no sampling mode option on them and no flag is
needed. A sampling mode LoRA applies only through that option, so on the graphs that mount it the plain
resource list's picker hides every one (one brought in by a remix stays), including on a build such as Anima Turbo that its fit rows reach (design doc decision 6).

## Release order (decided 2026-11-06)

Several PRs, not one release:

1. **The generator first:** steps 1–3, 5, 7 and 9, which own every ecosystem question (routing,
   the picker, gates, presets saved under ecosystem keys). Steps 7 and 9 land as one pass
   (decided 2026-11-10): the generator's picker, workflow config, gates, hubs and handlers work on
   surfaces and base models, with no interim layer between ecosystem keys and base models.

   **Release checklist** (steps 1–3: LoRA settings, search index, generator):

   1. **Before it ships:**
      - Apply `20261228120000_generation_preset_surface` (step 5). The release reads the column,
        so it must exist first; earlier releases ignore it.
      - Apply `20280103120000_generation_preset_base_model`. Nothing reads the column yet; it
        records each preset's base model while its `ecosystem` key can still be resolved, since a
        surface spans several.
      - Apply the settings backfill (`20261227120000_lora_sampling_mode_settings`) just before
        the deploy (decided 2026-11-10). Nothing in the release needs it while every stored
        `accelerator` key is `'turbo'` beside a block (checked on 2026-12-11; check again before applying), since the block alone
        still reads as the turbo mode until the cleanup PR; item 4's run is the one that must
        come before that PR. Its earlier version, which wrote `accelerator`, was applied to prod
        on 2026-11-06; this one moves that key into `samplingMode` and drops it, since the release
        no longer reads it.
      - The search index needs only #12180's after-deploy steps, before this release:
        `apply-models-index-filterable-attributes`, then `queue-sampling-mode-models-reindex`.
        Its indexer reads `samplingMode`, then `accelerator`, then a turbo block, so a reindexed
        document is already right. Turbo reads `versions.turbo`, which every document carries, in
        the server filter and, without `versions.samplingMode`, in the picker's version check, so
        only a non-turbo mode depends on the reindex.
   2. **Just after it ships:**
      - Apply the settings backfill again, to catch what the previous release saved during
        the rollout.
      - Once the rollout is done, run both preset migrations' `UPDATE`s again (not their
        `ALTER`s): they fill `surface` and `baseModel` on presets the previous release created in
        between.
      - Release feed-go (`pnpm run release:feed-go`), whose resource select reads
        `filterSamplingMode`. Until it is live, every sampling mode picker search falls back from
        feed-go to Node.
   3. **Not dropped** (was: drop the checkpoint default turbo LoRA after the cutover, decided
      2026-12-03): `settings.generation.turboLora` is Turbo's default again (2026-12-15), so it
      stays.

   4. **After the cutover:** the cleanup PR. It stops writing the turbo block, and
      deletes `readSamplingModeSettings`, `writeSamplingModeSettings`, the old-block branch of
      `getLoraSamplingMode`, and `turboSettingsSchema`. The generator step's compatibility goes with it: the resource
      search's `filterTurbo` and `versions.turbo` in the index, in Node and in feed-go's port. Before
      `versions.turbo` goes, the turbo branch of `filterSamplingMode` moves to
      `versions.samplingMode = 'turbo'` and the picker's version check drops its `turbo`
      fallback: today the server filter reads only `versions.turbo` for turbo. Apply the backfill once more before merging
      it, since a rollback or an open tab of the old editor may have saved a block alone.
   5. **Once the cleanup PR is deployed:** drop the `turbo` keys. This includes the `turbo: null`
      ones, which nothing reads by then:

      ```sql
      UPDATE "ModelVersion" SET settings = settings - 'turbo' WHERE settings ? 'turbo';
      ```

      Dropping them before that deploy would turn turbo off for any pod still reading the block.

2. **Then everything outside the generator, in one cutover PR** (decided 2026-12-21, replacing a
   compatibility layer that kept the old exports answering from the catalogue): each caller moves
   to the catalogue function that answers its real question, and `basemodel.constants.ts` is
   deleted in the same PR, with its renderer and the parity tests that compared against it.

   - **Groups become surfaces.** A caller of `getBaseModelGroup` or another group export reads the
     surface key. That equals the ecosystem key for every base model except the split families (the
     Flux.2 and Flux.3 Klein variants, LTXV 2/2.3/2.5, the Wan Video variants, Wan Image 2.7,
     ZImageTurbo and ZImageBase), whose group widens to their surface.
   - **The callers that read a group as a list of base models move in the same PR:** the App Blocks
     host (`IframeHost`, `PageBlockHost`), `blocks/checkpoint.service.ts`, and the auctions.
     They move to explicit base model lists or to `fit`.
   - **Decided 2026-12-21:** an add-on auction matches a resource when its key is the resource's
     base model key, else its surface key (`getAddonAuctionKeys`), so `ZImageTurbo` keeps its own
     auction.
   - **The AIR key replaces the root ecosystem** (`getRootEcosystem`, `air.ts`), with no exception:
     the Upscaler base model's AIR is `other` (decided 2026-12-21).
   - **What each export answers from.** The old exports were in `basemodel.constants.ts`, except
     `getAirEcosystem` (`src/shared/utils/air.ts`) and the workflow ones
     (`src/shared/generation/config/workflows.ts`). The new functions are in
     `packages/civitai-shared/src/basemodel2/<file>.ts`, except `workflow-availability`
     (`src/shared/generation/config/workflow-availability.ts`):

     | Old export                                                                                     | Catalogue function               | File                  |
     | ---------------------------------------------------------------------------------------------- | -------------------------------- | --------------------- |
     | `baseModelByName.get`                                                                          | `getBaseModel`                   | catalogue             |
     | `baseModelRecords`, `baseModels`                                                               | `allBaseModels`                  | base-models           |
     | `getActiveBaseModels`, `activeBaseModels`                                                      | `getSelectableBaseModels`        | base-models           |
     | `DEPRECATED_BASE_MODELS`                                                                       | `disabledBaseModelKeys`          | base-models           |
     | `baseModelSelectData`                                                                          | `getBaseModelSelectData`         | base-models           |
     | `defaultBaseModel`                                                                             | `defaultUploadBaseModel`         | base-models           |
     | `getBaseModelMediaType`                                                                        | `getBaseModelMediaType`          | base-models           |
     | `getBaseModelSeoName`                                                                          | `getBaseModelSeoName`            | base-models           |
     | `getBaseModelLicense`                                                                          | `getBaseModelLicence`            | base-models           |
     | `getAirEcosystem`'s base model lookup                                                          | `getBaseModelAir`                | base-models           |
     | `baseModelHasFileSize`                                                                         | `hasPrunedFiles`                 | base-models           |
     | `baseModelSupportsClipSkip`                                                                    | `supportsClipSkip`               | base-models           |
     | `isModelSupported`, `isBaseModelGenerationSupported`, `hasGenerationSupport` (base model keys) | `isSupported`                    | base-models           |
     | `getCanAuctionForGeneration`                                                                   | `canAuction`                     | auctions              |
     | `getEcosystemDefaults`' model and lock, `isEcosystemExperimental`, the self-hosted list        | `getGenerationSettings`          | generation            |
     | `isModelLockedBaseModel`                                                                       | `isModelLocked`                  | generation            |
     | The hubs' default base model literals                                                          | `getDefaultBaseModel`            | generation            |
     | `getResourceGenerationSupport`, `getResourceEcosystemCompatibility`, `getGenerationSupport`    | `getAddonLevel`                  | generation            |
     | `getGenerationBaseModelResourceOptions`, `getGenerationBaseModels`                             | `getAddonOptions`                | generation            |
     | The ecosystem lookups in `inferBaseModel`                                                      | `resolveBaseModel`               | surfaces              |
     | `getCompatibleBaseModels`                                                                      | `getCompatibleAddonBaseModels`   | generation            |
     | `areResourcesCompatible`                                                                       | `areResourcesCompatible`         | generation            |
     | `filterCompatibleResources`                                                                    | `filterCompatibleResources`      | generation            |
     | `allEcosystemDefaultVersionIds`                                                                | `allDefaultVersionIds`           | generation            |
     | `getGenerationEcosystemsForMediaType` (answers ecosystems)                                     | `getGeneratingBaseModels`        | generation            |
     | `ecosystemFamilies`, as the picker reads it                                                    | `getSurfaceFamilies`             | surfaces              |
     | `getEcosystemDisplayItems`                                                                     | `getSurfaces`                    | surfaces              |
     | `getEcosystemGroupByKey`                                                                       | `getSurface`                     | surfaces              |
     | `isWorkflowAvailable`                                                                          | `isWorkflowAvailableFor`         | workflow-availability |
     | `getWorkflowsForEcosystem`                                                                     | `getWorkflowsFor`                | workflow-availability |
     | `getDefaultEcosystemForWorkflow`                                                               | `getDefaultBaseModelForWorkflow` | workflow-availability |
     | `getWorkflowModes`                                                                             | `getWorkflowModesFor`            | workflow-availability |

3. **Then step 4's relabel,** which needs the few-step labels in the lookups (the cutover puts them
   there), and then the catalogue moves to Postgres (step 8).

## Steps

### 1. LoRA settings: `samplingMode` replaces `turbo`

Today a LoRA version's `settings.turbo` is a block (steps and CFG, each min, max, default)
whose presence is the flag. It becomes:

```ts
settings.samplingMode?: SamplingMode // 'turbo' | 'lightning' | 'hyper' | 'lcm': the mode, not a row
settings.sampling?: Partial<Sampling> // optional; the LoRA's own band over the mode's
```

- The editor offers the modes the version's own base model offers (a build names it):
  nothing where there is none, a checkbox labelled "<mode> LoRA" where there is one, a select
  where there are several. The uploader picks a mode by the name they already use, never a
  base model.
- The band inputs stay, optional, as the LoRA's own override. The mode's band supplies any value
  left empty.
- The server refuses a mode the version's own base model does not offer.

**Data on prod (2026-11-06):** 97 Anima and 30 MOSS Image versions carry the turbo block
(on 2026-10-22, 42 and 25 with 9 and 7 distinct bands, so uploaders' bands differ and must be
kept), and 173 more carry `turbo: null`.

**Backwards compatible until the release settles.** The previous release's editor, server and
generator read only the turbo block, mid-deploy and after a rollback (its search indexer also
reads `samplingMode` and `accelerator`). So:

- `getLoraSamplingMode` (`src/shared/utils/lora-sampling-mode.ts`) reads `samplingMode` where
  the key exists, and otherwise reads a turbo block as the turbo mode.
- A save of settings that hold a mode or a turbo block writes the mode as `samplingMode` (even
  null). A save of a turbo LoRA,
  from the editor and on the server (`writeSamplingModeSettings`), also writes a full turbo block:
  the LoRA's own band over the mode's catalogue band. For MOSS Image that equals the ecosystem preset the previous release filled in; for
  Anima and Fibo 2.0 it does not (Anima Turbo's band, steps 1–15 and CFG 1–2, differs from it; Fibo 2.0 Turbo's runs steps 1–12
  with a default of 4), so a previous-release pod applies the catalogue band to an Anima or Fibo 2.0
  turbo LoRA saved with blank bands. A previous-release server strips the new keys and keeps
  that block; a previous-release client's block is read as the turbo mode.
- **Backfill** (`20261227120000_lora_sampling_mode_settings`, applied by hand, safe at any time):
  each version with no `samplingMode` and either an `accelerator` key or a turbo block gains one:
  its `accelerator` value where it has that key (even null), else `'turbo'`, and `sampling` from the
  block where it has none; it **keeps the block** and drops the `accelerator` key from every
  version, since this release no longer reads it. Until the release, the live site's saves
  replace a version's settings with only the keys it knows. So an edit there drops
  `samplingMode`/`sampling` (the version then reads from its block), and a new turbo LoRA arrives
  with only a block. When to apply it and when the cleanup follows: the generator release's
  checklist under "Release order".

**Built (2026-11-06):** schema, editor, server check, and the readers (the search index's
`versions.turbo`, the generator resource's mode and band) on `getLoraSamplingMode`. The default
turbo LoRA check went with step 3, and the generator reads the target's band from the
catalogue; the ecosystem turbo presets are no longer read.

### 2. Search index and picker (folded into step 3)

The index side shipped to main ahead of the release: `versions.samplingMode` (#12180), its filterable attribute and the queue endpoint (see the
release checklist). The picker's mode filter is built with step 3, the only place that asks for a
mode (decided 2026-11-06).

### 3. Generator

- **The picker filters by mode.** The server's resource search takes a mode
  (`filterSamplingMode`) and keeps `filterTurbo`, which previous-release clients send; Node and
  feed-go's port read either for turbo as `versions.turbo = true` and any other mode as
  `versions.samplingMode = mode`. The client sends both for turbo until the cleanup. The
  client-side version check and the generator resource data carry the mode (`samplingMode`;
  decided 2026-11-10), and the resource also carries `turbo: true` for a previous-release
  client, which the client reads back from one, including from form state the previous release saved
  in the browser (`turbo: true`, or the band in older state); a block alone still reads as mode turbo.
- One option per mode the checkpoint's base model offers, listing the
  LoRAs of that mode the fit rows say load on it, labelled with the mode. A Lightning LoRA filed
  under SDXL 1.0 is offered on Pony through Pony's own Lightning row. On Anima and MOSS that is
  the existing Turbo toggle.
- The LoRA pick is required while an option is on. Switching Turbo on adds the last turbo LoRA
  used with the checkpoint (the form's `turboLora` field, kept per checkpoint under the previous
  release's key), else the checkpoint's own `settings.generation.turboLora`, else the mode row's
  `defaultLoraVersionId`. With none of them, and for the other modes, it
  opens the picker.
- Sampling with a sampling mode LoRA applied is the mode's band (`getSamplingModes`) under the
  LoRA's own override
  (`samplingModeSlider`). This replaces the ecosystem turbo presets and the clamp in
  `turbo.ts`.

**Built (2026-11-06):**

- **One option, on the graphs that mount the sampling mode block (Anima, MOSS Image, Fibo 2.0),
  wherever the checkpoint's base model offers a sampling mode.** A new build for another base model
  also needs its graph to mount the block. It is named by the mode where there is one ("Turbo"),
  and called "Sampling mode" with a mode choice where there are several. Anima base gains it. The MOSS toggle is the same option.
- **Switching it on adds the remembered or default LoRA (above)**, or else opens the picker,
  pinned to the mode and to the base models the fit rows load on the checkpoint. It is on once a
  LoRA is chosen; cancelling leaves it off.
- **Bands stay advisory.** With a sampling mode LoRA on, the slider keeps the graph's range,
  widened (never narrowed) to take in the mode's band, so Anima base reaches Anima Turbo's
  steps below 8. It recommends the LoRA's own band, clamped to that range since it is
  uploader-supplied, or else the mode's band from the catalogue.
- `src/shared/form-graph/generation/sampling-mode.ts` replaces `turbo.ts`, and `SamplingModeRow`
  replaces `TurboRow`. The sampling mode LoRA lives in `resources`; the `turboLora` field
  remembers the turbo pick per checkpoint, and a checkpoint switch swaps the old checkpoint's
  default LoRA for the new one's (any other stays).
- **The generator reads the checkpoint's `settings.generation.turboLora`** as Turbo's default. Saves
  keep it if the checkpoint's base model offers the turbo mode and it is a Turbo LoRA that loads
  on the checkpoint by the fit rows (the previous release
  checked the ecosystem and refused the save; this one drops the key instead), and resource data
  still serves it. The checkpoint editor offers it where the base model has a turbo mode (removed
  2026-11-10, restored 2026-12-15).
- **The generator now loads the catalogue in the browser.** It measured 16.8 KB gzipped (2026-11-06), then
  alongside `basemodel.constants`, which the step 6 cutover deleted.

### 4. Base models

- Few-step builds filed today under a full label move to their few-step base model: the
  official Anima-Turbo versions to an Anima Turbo base model, and community turbo merges by
  review queue.
- Each base model carries its own sampling, which replaces the slider literals in the
  family graphs as each family moves.
- **Pending SQL, not yet run (planning phase).** Once the app knows the few-step labels
  (decision 6 in `docs/basemodel-catalogue-design.md`), the official versions the graphs give
  their own sliders move to them. Two prerequisites: the Lookups group has moved (done in the
  step 6 cutover: the filters, `FiltersProvider.tsx` and `image-query-params.ts`, validate against
  `baseModelKeys`, which has these labels); and the labels have `GenerationBaseModel` rows,
  inserted in the same transaction, or the coverage view stops covering the moved versions. Each statement moves only
  versions still on the old label:

  ```sql
  UPDATE "ModelVersion" SET "baseModel" = 'Anima Turbo'    WHERE id IN (3108589)          AND "baseModel" = 'Anima';
  UPDATE "ModelVersion" SET "baseModel" = 'Ernie Turbo'    WHERE id IN (2863892)          AND "baseModel" = 'Ernie';
  UPDATE "ModelVersion" SET "baseModel" = 'Boogu Turbo'    WHERE id IN (3050010, 3113427) AND "baseModel" = 'Boogu';
  UPDATE "ModelVersion" SET "baseModel" = 'Lens Turbo'     WHERE id IN (2982241)          AND "baseModel" = 'Lens';
  UPDATE "ModelVersion" SET "baseModel" = 'MageFlow Turbo' WHERE id IN (3172039, 3172044) AND "baseModel" = 'MageFlow';
  ```

  Community turbo merges under these families need a review pass, not this statement.

  Until it runs, these five builds are not gate targets (`UNGATEABLE_BASE_MODELS` in
  `src/shared/generation/gates.ts`): a submit selects the label its checkpoint carries, so a rule
  on a build would match nothing. After it, delete that list.

- **Pending SQL, not written yet: per-version sampling.** The versions the graphs give their own
  sliders by id that are not few-step builds (Boogu Edit, HiDream-O1 Full and Dev, the Krea 2 API
  versions) get `ModelVersion.settings.sampling` (design doc, decision 6) before the graph
  literals are removed. A test pins each official version's sampling defaults before then (the
  day-one rule).

### 5. Generation presets

A preset shows under a picker entry, `surface.key`, the same key as the generator's per-user
settings bucket. Its `ecosystem` column holds an ecosystem key, so presets saved on a child of a
grouped family (the Wan versions, Flux.2 Klein, Flux.3 Klein base, LTX, ZImage) carry a key that
is not a surface key.

- **No preset data is rewritten** (decided 2026-11-11). `GenerationPreset` gains a nullable
  `surface` column, filled from `ecosystem` by the migration
  (`20261228120000_generation_preset_surface`); `ecosystem` keeps its value. A save writes both:
  the surface, and the ecosystem key earlier releases file by (an older client's own, else the
  base model's, `legacyEcosystemsOf`). Reads follow `ecosystem` (`presetSurfaceOf`): every release
  writes it, while one without the column can move a preset and leave its `surface` stale;
  `surface` answers only for a key the catalogue no longer resolves. Unique on (userId, ecosystem,
  name) as today, so no preset is renamed.
- **Visibility** is unchanged in effect. The picker (`getAvailable`) shows a preset only under its
  surface. The `getForEcosystem` endpoint, which no in-repo client queries, also returns presets
  from other surfaces: one with resources when they all fit the base model the requested key
  resolves to, and a settings-only one when its ecosystem shares a root with the requested key (a
  split family's surface key resolves through its default base model).
- **The migration runs before the deploy**: the regenerated client selects `surface`, so the
  release fails on a database without it.

### 6. Replacing `basemodel.constants`

Done in the cutover PR. The explicit catalogue (`packages/civitai-shared/src/catalogue/explicit/`)
is the source of truth in code, shaped like the database tables it will become. Each export of
`basemodel.constants.ts` with a caller got a function written against the tables that does the
same job, its callers moved, and the file was deleted with its shim. Exports with no caller outside
the file were deleted, not replaced.

`data.ts` was generated from the constants (`from-constants.ts`,
`scripts/catalogue/render-explicit-catalogue.ts`) until the cutover; both went with the constants,
along with the tests that compared against them (`basemodel2.test.ts`, the constants-reading
`parity.test.ts` cases, `catalogue-air-parity.test.ts`). Its ids become permanent once this PR merges; until then a merge of main renumbers them to match
main. The step 8 seed takes them. `data.ts` and `workflow-base-models.ts` are edited by hand, starting from `addLike` and
`supportLike` (`authoring.ts`), under the data rules in `catalogue/explicit/__tests__/rules.test.ts`:
`supportProblems`, `baseModelProblems`, `tableProblems` (every id a row names exists; one fit row
per direction and type; one sampling mode row per base model and mode, whose build has a band and
takes its add-ons by a fit row; unique surface keys), and `familyDrift`. The onboarding skills
(`add-ecosystem`, `add-generation-support`, `add-training-support`) say which rows a new base model
needs. Kept: `catalogue-training-parity.test.ts` (it reads only the trainers), the workflow coverage
test in `catalogue-workflow-parity.test.ts`, and `catalogue-sampling-parity.test.ts` with
`graph-sampling.ts` until every family graph reads its sampling from the catalogue (until then the
two can drift). The licence guards (`base-model-license-parity.test.ts` and the per-licence tests)
read the catalogue's `licence` rows.

| Group              | Old exports                                                                                                                                                                                                                                                                                                                                                                                            | Replaced from                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| Lookups            | `baseModels`, `baseModelRecords`, `activeBaseModels`, `getActiveBaseModels`, `baseModelByName`, `baseModelSelectData`, `DEPRECATED_BASE_MODELS`, `defaultBaseModel`, `isHiddenBaseModel`, `BaseModel` (becomes `string`), `Range` (the catalogue's)                                                                                                                                                    | `base_model`, by `hidden` and `disabled`       |
| Compatibility      | `getCompatibleBaseModels`, `areResourcesCompatible`, `filterCompatibleResources`, `getResourceGenerationSupport`, `getGenerationBaseModelResourceOptions`                                                                                                                                                                                                                                              | `fit` (`compatibleAddons`, `addonLevel`)       |
| Generation support | `getGenerationSupport`, `isModelSupported`, `isBaseModelGenerationSupported`, `isBaseModelGenerationDisabled`, `hasGenerationSupport`, `getEcosystemDefaults`, `allEcosystemDefaultVersionIds`, `getGenerationEcosystemsForMediaType`, `isModelLockedBaseModel`, `isEcosystemExperimental`, `getCanAuctionForGeneration`, `SELF_HOSTED_ECOSYSTEM_KEYS`, `isSelfHostedEcosystem`, `getEcosystemSetting` | `base_model_support` and its settings          |
| Surfaces           | `getEcosystemDisplayItems`, `EcosystemDisplayItem`, `getEcosystemGroupByKey`, `getEcosystemGroup`, `ecosystemGroups`, `ecosystemFamilies`, `ecosystemFamilyById`, `ecosystems`, `getEcosystemSupport`                                                                                                                                                                                                  | `surface`, `base_model.surfaceId`              |
| Per base model     | `getBaseModelMediaType`, `getBaseModelSeoName`, `getBaseModelLicense`, `baseModelHasFileSize`, `baseModelSupportsClipSkip`, `MODEL3D_ECOSYSTEM_KEYS`                                                                                                                                                                                                                                                   | `base_model` columns and `settings`, `licence` |
| Routing            | `BaseModelGroup`, `ecosystemByKey`, `ecosystemById`, `getEcosystem`, `getRootEcosystem`, `ECO`, `getBaseModelsByEcosystemId`, `getBaseModelGroup`, `getBaseModelsByGroup`, `getBaseModelConfig`, `getBaseModelEngine`, `getBaseModelGenerationConfig`, `getGenerationBaseModelAssociatedGroups`, `workflowConfigs` (in `generation/config/workflows.ts`)                                               | `base_model.key` (step 7)                      |
| Turbo              | `getEcosystemTurboSettings`, `TurboSettings`                                                                                                                                                                                                                                                                                                                                                           | `samplingMode` (steps 1–3)                     |

`DEFAULT_UPSCALER` and `DEFAULT_UPSCALER_AIR` name a version, not a base model, and moved
unchanged to `src/shared/constants/upscalers.constants.ts`. The other exports had no caller
outside the file and were deleted, as were `getResourceEcosystemCompatibility` and
`getGenerationBaseModels`. `isBaseModelGenerationDisabled`, the generator's off switch
(`generation.service.ts`), became `isGenerationSwitchedOff`: true for a disabled base model or one
whose generation row is switched off (Ideogram 4.0), false for an unknown one, which neither
`isBaseModelDisabled` nor `!isSupported` matches. `DEPRECATED_BASE_MODELS` became the `disabled`
base models; there is no separate `deprecated`.

**Licences had a second copy in the app**, in `src/server/common/constants.ts` (`baseLicenses`,
`baseModelLicenses`), which decided most enforcement while the package's copy served the generator
footer and creator-studio's licensing-fee check. #7785 made the two agree; the cutover deleted the
app copy, and everything reads the catalogue's `licence` rows through `getBaseModelLicence`: the
licence a version page shows (`getDisplayedBaseModelLicense`), the commercial-use override
(`getEffectiveCommercialUse`, `nonCommercialBaseModels`) and same-licence enforcement
(`requiresSameLicenseBaseModel`, `sameLicenseBaseModels`). Every base model except the ODOR, Other
and Upscaler catch-alls has a licence; the catalogue-only Turbo builds take their original's.
MiniMax H3's agreement with Civitai (`civitaiLicenseAgreements`) is the base model's
`settings.agreement` (`getBaseModelAgreement`).

Non-commercial flags stay exactly as main has them (decided 2026-11-04). Some licences named non-commercial leave the flag off on purpose: CircleStone (Anima), FLUX.1 [dev] (Flux.1 D) and CC BY-NC 4.0 (YuE2).

Decided 2026-11-04:

- **A licence is optional.** A base model can have none: today only the catch-alls (ODOR, Other, and the Upscaler for upscale models) do.
- **Selling generation means Civitai holds an agreement.** Every base model the generator offers is covered by one, whatever its public licence says about hosting, revenue caps or commercial use. The catalogue does not track the agreements themselves until it is in Postgres (step 8, decided 2026-12-04); until then it records an agreement only where the product shows it (MiniMax H3's notice).
- **Attribution is set per base model, not on the licence.** The string a base model must show ("Built on NVIDIA Cosmos" for Anima, "Powered by PurpleSmartAI, INC" for Pony V7) depends on that model's lineage or agreement, not on the licence text another model could share. It moves to the base model's settings, beside Civitai's own agreements, and the licence keeps name, link, notice and its restriction flags. Built: `baseModelSettingsSchema` has `attribution` and `poweredBy` (`getBaseModelAttribution`, `getBaseModelPoweredBy`), set on each base model in `data.ts`, and `LicenceRow` no longer carries them.

**The mature restriction is set per base model, not on the licence.** Main replaced the licence's `disableMature`, `nsfwRestrictedBaseModels` and the `RestrictedBaseModels` table with one list on the base model record, `matureRestricted?: ('generation' | 'models' | 'images')[]`, read through `isMatureRestricted(baseModel, surface)`. The catalogue's `base_model` row carries it, read through `isMatureRestricted` and `matureRestrictedBaseModels` in `base-models.ts`. `capsGenerationOutput` caps a submit on its selected `baseModel`; the ecosystem rule ("every base in it restricts") stays only for callers that send an ecosystem key (App Blocks).

**Database tables that copy base model facts.** Two tables hold base model lists today, kept
by hand at onboarding. They are derived from the catalogue once it is in the database (step 8,
decided 2026-11-04); until then onboarding keeps writing them:

- `GenerationBaseModel`: the base models whose community checkpoints and LoRAs the coverage view
  counts as generatable. Derived from the enabled generation rows that are not API-only. The step
  4 relabel inserts its rows first.
- `EcosystemCheckpoints`: per-version coverage overrides. A new base model's `defaultVersionId`
  generates only once covered, which the catalogue does not check (design doc, decision 2a).

**The readers: `packages/civitai-shared/src/basemodel2/`** (exported as
`@civitai/shared/basemodel2`, renamed `basemodel/` at the end), one file per area: `base-models.ts`
(lookups and per-base-model facts), `generation.ts` (support, defaults, compatibility, add-on
options, sampling modes), `training.ts` (the training AIR lookups), `auctions.ts`, `surfaces.ts`.
Functions are written by intent, keyed by base model key, not as copies of the old exports: a
caller of an old export with no counterpart (`getBaseModelGroup`, `getBaseModelsByGroup`) moved to
whatever answers its question, usually a surface or the base model itself.

**Behaviour changes that ship with the cut-over.** These are deliberate, so the caller that moves
onto the new function changes behaviour with it; each is part of the final state, and none is to
be fixed in today's constants first:

- **Auctions are managed by the catalogue's auction rows** (`canAuction`), and a disabled base
  model takes no bids (the old `getCanAuctionForGeneration` never looked at `disabled`). Callers
  (`BidModelButton.tsx`, `auction.utils.ts`, the `handle-auctions` job) use `canAuction`. An
  add-on bids into the auction keyed by its base model, else its surface (`getAddonAuctionKeys`;
  `ZImageTurbo` keeps its own); a key that is both is read as the surface. The server applies the
  same rule (`auctionTakesBaseModel`) to a new bid, a moved recurring bid, the daily recurring
  charge (an ineligible bid is skipped) and settling (an ineligible bid is refunded as a loser).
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
  under model3d; they also leave crucible's image checks and the tag gate. The Models and Images
  base-model filters still list them.
- **An add-on is offered only where it can generate.** Today's resource options
  (`getGenerationBaseModelResourceOptions`) list AuraFlow LoRAs on Pony V7, which generation then
  refuses because AuraFlow does not generate LoRAs; `getAddonOptions` leaves them out, as the
  picker's own list (`getCompatibleBaseModels`) already does. The resource options likewise still
  list Ideogram 4.0, switched off per base model (`supportOverrides`). They also narrow the post
  editor's resource picker (`AddedImage.tsx`), which drops checkpoints from the list and treats an
  empty list as unfiltered. `getAddonOptions` answers nothing for Ideogram 4.0, which does not
  generate, and only checkpoints for Ideogram 4.5, which takes no LoRAs, so that picker becomes
  unfiltered for images of either.
- **A sampling mode samples with its build's band** (design doc, decision 5).
  A turbo LoRA with no band of its own samples as Anima Turbo or Fibo 2.0 Turbo does, not as
  today's preset. A LoRA saved before this release carries the band the previous editor filled in
  (the preset, unless its uploader changed it) as its own, and keeps it. The
  catalogue reads Fibo 2.0 Turbo's band from its graph at its Edit Turbo version, where it had
  copied Fibo 2.0 Dev's.
- **Each few-step build the graphs give their own version ids** (`FEW_STEP_BUILDS`, built from the
  graphs' version constants) **names its first version as its default checkpoint**, so it is
  prefetched with the others.
- **Nothing takes an ecosystem key**, except a value written for the previous release
  (`getLegacyEcosystemKey`) or a stored or received old value being read (`resolveBaseModel`,
  `baseModelsOfEcosystem`, `baseModelsOfSpelling`). Groups become surfaces, so a split family's
  group widens to its surface. An unknown key is refused rather than given a fallback.
- **The catalogue-only Turbo builds are visible** (accepted): they appear in upload selects,
  filters, the public enums, the sampler API's `baseModels` map, their family's lineage keys
  (`eco:Anima`), the SEO page stats (Anima, MOSS Image), crucible's required-model checks and Anima
  Turbo's sampler presets. Their add-ons go to their source's auction, Anima Turbo,
  Boogu Turbo and MOSS Image Turbo join the checkpoint auction list, and each takes its source's licence.
- **No engine column:** remixes resolve the video workflow from the base model (every video base
  model still defaults to txt2vid); a stored `meta.engine` passes through.
- **Daily-challenge compatibility reads fit alone** (`getFitLevel`, ignoring on-site support), so
  the catalogue keeps fit rows the generator never acts on, and `addonLevel` checks generation
  support itself. Identical to the old rule over every pair; the Turbo builds now get real answers.
- **App Blocks:** an unknown `baseModelGroup` hint is refused, not widened: the resource picker
  replies with an `error`, and the checkpoint picker with its bare reply (it has no error reply, so
  the block reads it as a dismiss); an empty one does not narrow, and a
  known one narrows to its whole surface. An unknown checkpoint is refused (no SDXL fallback), as is
  one whose base model does not generate. Block graphs run on the checkpoint's own base model
  (Flux.1 S runs as itself, not as Flux.1 D); a pinned checkpoint pairs only within its surface; the
  popular-checkpoint cache is keyed by surface; the hosted model catalog's `WanImage27` key becomes
  `WanImage`. The sampler API (`/api/v1/blocks/generation-samplers`) keeps its response shape,
  keyed by legacy ecosystem keys (step 8a).
- **Stored lineage preferences** (`eco:<legacyKey>`) keep validating, with no migration.
- **`/ecosystems/<key>` SEO pages** keep their URLs; each config entry lists its base models.
- **Remix engines** carry a base model key (`RemixEngine.baseModel`); stored rows with old keys
  still resolve. Remix add-ons are filtered on the checkpoint's own base model.
- **Epochs:** "Generate with this epoch" no longer refuses flux2klein, wan, ltx2, ltx23, ltx25,
  ace_step_15 and ace_step_15_xl runs (ideogram4 has no enabled training row and still is). The
  Training Studio's custom-checkpoint picker narrows for training names that matched nothing before.
- **Prompt enhancement** refuses an unknown base model (400).
- **Presets with no resources** match by shared AIR, so Upscaler and Other cross-match.
- **Narrowing by base model:** `getModelVersionsByModelType({ baseModel })` with a base model key
  narrows to its surface; base-model filter groups take the surface or family name; Creator
  Studio's market overview groups by surface.
- **Post editor resource picker** (`AddedImage`): partial-fit base models appear when the first
  resource is an add-on.
- **`ResourceSelectCard`'s `isPartiallySupported` warning is removed:** it was never set
  (`StepProvider` was never mounted).
- **feed-go snapshots:** `basemodels.json`'s generation list drops ecosystem keys that are not base
  model keys (no stored version carries one: prod check, 2026-12-21); `air.json` drops Haiper and
  Lightricks, and `WanVideo` becomes `wanvideo-25-t2v`.
- **The generator queue filters by base model** (`MarkerFiltersDropdown.tsx`, decided 2026-12-21),
  grouped by family; a stored filter value resolves through `resolveBaseModel`, and an unknown one
  is dropped.

**Rules for the move:**

- **`base_model.key`** replaces the ecosystem key the graphs and orchestrator handlers branch on;
  display names and ids are not branched on. Once the handlers branch on a key that is data, a
  fallback for an unknown key is reachable, so an unknown base model throws (`stable-diffusion.handler.ts`,
  and the ZImage and Flux.2 Klein graphs and handlers through `zImageModeOf` / `flux2KleinModeOf`).
- **Two functions named `getBaseModelFromResources`:** the catalogue's (`basemodel2/generation.ts`:
  a resource set's base model key, used by `generation.service.ts` and `legacy-metadata-mapper.ts`)
  and `src/server/redis/caches.ts`'s (a checkpoint's raw `baseModel`, used by `image.service.ts`).
  `blocks.router.ts` relied on an unknown key answering `'Other'` to refuse App Block LoRA and
  checkpoint pairs, so the port refuses both an unknown key and Other (`isUnknownOrOtherBaseModel`).
- **One fit row per direction and model type** (decision 3; the primary key is (from, to, type);
  `tableProblems` checks it while the rows live in code).
- **The seed is made from what is deployed.** `data.ts` on main is the source, and the database is
  seeded from it (step 8), never from a copy on an earlier branch. A check compares against that
  run's own output, never a fixed count: a pinned row count turns correct data into a failure.
- **AIR checks.** `orchestration-new.service.ts` compares a caller-supplied AIR segment on a
  training-epoch blob with the blob's own (two call sites), so an owned blob cannot be relabelled
  under another base model. With AIR per base model, several base models share a segment (`sdxl`
  among them), so there is no single row to find: the port checks that some base model carries
  the segment and compares segments directly, and must not pick one base model by segment for
  that check. The generator's epoch handoff (`raw-air-seed.ts`) is different: it needs one base
  model to seed, and picks it with `getBaseModelsByTrainingAir` (step 7). The segment on an epoch AIR is not an AIR segment at all:
  the Training Studio builds it from the training run's orchestrator ecosystem name
  (`loraBlobAir(d.ecosystem, …)`), and the old lookup (`getEcosystemByAirSegment`) matched that
  name against ecosystem keys. Several training names matched none (`flux2klein`, `wan`, `ltx2`,
  `ltx23`, `ltx25`, `ace_step_15`, `ace_step_15_xl`, `ideogram4`), so those runs'
  "Generate with this epoch" hand-off was refused. Since step 7 the handoff seeds them, and since
  the cutover the server's epoch check accepts them too (`ideogram4`, with no enabled training
  row, is still refused). No alias list: the port looks base models up by
  `getBaseModelsByTrainingAir`, over the training row's `trainingAirs` (design doc, decision 2a).
- **Authoring helpers ship with the admin UI** (step 8). `addLike` and `supportLike` write every row a new
  base model needs from one like it. Without them each base model is hand-authored, and a wrong
  family assignment writes a wrong row per pair (`familyOf` requires full both ways for every
  shared type, in the mock-up).
- **`FEW_STEP_BUILDS` has left the package**: it sits beside the graphs
  (`src/shared/form-graph/generation/few-step-builds.ts`), built from their version constants.
  Its version ids are also inputs to the step 4 relabel, where a stale id matches nothing
  silently.
- **Ecosystem-keyed readers main added after the 2026-11-04 sweep** moved with the App Blocks
  callers: the popular-checkpoint cache (`blocks/checkpoint.service.ts`) is keyed by surface, and
  Creator Studio's market overview (`apps/creator-studio/src/lib/analytics/market-overview.ts`)
  groups sales by surface. The sampler catalog for blocks (`src/shared/generation/sampler-options.ts`)
  keeps its legacy ecosystem keys (step 8a). The App Blocks output cap
  (`ecosystemFieldsCapOutput`, `blocks/app-step-resources.ts`) reads orchestrator ecosystem
  spellings, which stay. The generation licence terms (`@civitai/shared/generation-license`) are
  keyed by base model since step 7; the app's `getGenerationLicenseTerms` still accepts an older
  client's ecosystem key.
- **Onboarding skills** (`add-ecosystem`, `add-generation-support`, `add-training-support`,
  `add-trainer-model`, `onboard-generator-model`, `official-model-admin`,
  `add-prompt-enhancement-guide`, `ecosystem-seo-page`, `generation-gate-rules`) were rewritten in
  the cutover to add every row a base model needs to `data.ts`: base model (with its `BM` id),
  licence or none, support (with `defaultFor` and `trainingAirs` where they apply), fit, sampling
  mode, surface, the `workflow-base-models.ts` entry, and, until step 8, the `GenerationBaseModel`
  and `EcosystemCheckpoints` rows.

### 7. Generation routing

The generation form, its graphs and the orchestrator handlers branch on the ecosystem key today.
They move to the base model key (decided 2026-11-02, after a sweep of the form, client and
server).

**The base model is the form's value; the surface is derived.**

- The form field is `baseModel`, a base model key, declared on each output hub. Each hub
  derives `surface` from it and branches on that (step 9). A surface is a list in the picker: choosing one sets `baseModel` to the surface's `defaultBaseModelId`, and the model opens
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
  model on the surface (default first, then the surface's order). A surface whose base models
  are all hidden drops out; one with none open shows the weakest gate among them (member-only if
  any is).
- Graphs with no `model` field (Grok, the 3D graphs) sit on surfaces with one generating base
  model, which is the value. Standalone workflows (upscale, remove background, interpolate, video
  enhance, avatar) have no base model and keep branching on the workflow.
- The graphs keep their selection logic and are re-keyed, not redesigned. A split family (Klein,
  LTX, Wan, ZImage, Flux.3 Klein, Wan Image) is one arm reading `baseModel` for its variant.
  Wan's version picker sets the base model its version generates with (`wanBaseModelFor`), and
  its backend base model (`deriveWanBackendBaseModel`) and LTX's effective base model emit
  `baseModel`; sd's effective surface emits `surface`.
- The hub tables are re-keyed: `VID_QUANTITY_BASE_MODELS` by base model,
  `SDCPP_SUPPORTED_SURFACES` and `EXPERIMENTAL_MODE_SUPPORTED_SURFACES` by surface.
- Guards: every base model with an enabled generation row has a surface (`supportProblems`;
  MOSS Image Turbo, which had none, is listed on the MOSS Image surface), and every generating
  surface reaches a hub arm under each workflow its base models offer (`surface-arms.test.ts`).
- The Training Studio epoch handoff (`raw-air-seed.ts`) and the legacy metadata mapper read
  workflow availability by base model too: an epoch's AIR segment lands on a base model that
  trains under it and generates, the surface the segment names first (exactly, then by prefix).
- The surface follows from the base model and is never read back from params: generations
  record it in the hub's `surface` field, except on sd, where the effective surface is a computed
  value and is stripped from stored params. `normalizeSelection` reads only `baseModel` and
  `ecosystem`. It names the per-user
  settings bucket (every bucket string today already equals a surface key) and the preset key
  (step 5).

**Built (2026-11-10), steps 7 and 9 as one pass:**

- Each output hub's `baseModel` field is the selection, stored at `baseModel@<output>`
  (`migrateSelectionStorage` copies the older `ecosystem@<output>` once and keeps it for a
  rollback). The hubs branch on the derived `surface` (`surfaceDef`), and the handlers dispatch
  on it and pick variants from `baseModel`. Per-family settings scopes are surface keys, which
  every old bucket key already was.
- The picker lists surfaces (`BaseModelInput`); a pick sets the surface's default base model,
  and the field moves a hidden one to the first open base model on the surface. The workflow
  config is read by base model (`workflow-availability.ts`); compatibility, the workflow
  picker's aliases and labels, and the compatibility modal follow it.
- Old ecosystem keys are read only where stored data comes in: `normalizeSelection` for raw
  payloads (`reconcileSelectors` before every parse, and the server's `normalizeInput`),
  `resolveBaseModel` for a key written into `baseModel`, `baseModelsOfEcosystem` for gate
  rules and generator messages with no `baseModels` (saved before them, or a skill rule on an ecosystem) and for the self-hosted list a server of the previous release
  sends (`selfHostedDisabledBaseModelsOf`), and `presetSurfaceOf` for every preset row
  (its `ecosystem` first), and the preset service's `rootOf` (`getRootEcosystem`) for settings-only
  preset visibility. They are also written, for the previous release, whose submit graph, presets
  and never-rated video check read only `ecosystem`: by `withLegacyEcosystem` (submits, price
  checks, stored params and preset values) and by `legacyEcosystemsOf` (the preset row's
  `ecosystem` column, gate rules' and generator messages' `ecosystems` copies, the config's
  `selfHostedDisabledEcosystems`, the licence accept). Drop them with the cleanup PR.
- Gate rules target base models (`GateRule.baseModels`; decided 2026-11-10, base models rather
  than surfaces, so a rule on one Flux.2 Klein build leaves the others open). An older rule's
  `ecosystems` are read as every base model of each, so no rewrite is needed; the moderator
  editor opens them as base models and saves them that way, with their ecosystem keys alongside
  for a rollback (below). A surface is gated when every base
  model it offers is; the field, `refuseGatedSelection` and `canGenerate` read the base model's
  own state. `rulesToStates` is cached on the rules list. Generator messages target base models
  the same way, with the same rollback copy. The self-hosted toggle switches off the base models
  whose generation row is not `apiOnly` (`selfHostedBaseModels`), and the config sends their
  ecosystems beside them for a client of the previous release.
- Removed: the workflow preference store (no writer since the data-graph lane was retired, so it
  only returned stale values) and the group preference store (a surface pick sets its default).
- Not built: the single selection resolver proposed for the gate phase. The four mechanisms
  (the field's `correct`, `selectorCoherence`, `modelSelectorRules`, `reconcileSelectors`) now
  read base models, but remain four. Moving the selection logic into a `selection.ts` was tried
  and rejected: it did not read better.

**Params keep the field name `baseModel`.** New generations record the base model key there, in
place of `ecosystem`. Old params and `Image.meta` hold an ecosystem key in `ecosystem` or
`baseModel`, so one function reads any of them: a `baseModel` that is a base model key is kept;
otherwise `ecosystem`, then `baseModel`, goes through `resolveBaseModel`: a surface key is the
surface's default base model (even where an older base model shares the key, `LTXV`), then a
base model key, then a base model's `legacyEcosystemKey`, then the AIR of exactly one base model. Every ecosystem key in the
constants that has a base model resolves to one on its own family's surface; the split families'
keys, `Flux2Klein_*` included, resolve through `legacyEcosystemKey`. (`Haiper` and `Lightricks` have no base model and resolve to nothing.)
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
under both, since the graph picks the T2V or I2V backend from the mode. Held in `workflow-base-models.ts` (edited by
hand) and `workflow-availability.ts` in `src/shared/generation/config/`; `catalogue-workflow-parity.test.ts`
checks that every base model that generates offers a workflow and every listed id generates (a
base model switched off, such as Ideogram 4.0, offers none, where its old ecosystem list still did).

**Gate rules** target `baseModels` (built, above). **Generator messages** target
`baseModels` the same way (`targetBaseModels`); their `ecosystems` are read only when
`baseModels` is empty, and the editor saves them beside the base models for a rollback.
The `generation-gate-rules` skill writes base models for `--base-model` and the ecosystem key
for `--ecosystem` (read as its base models, so a later one is gated too), and runs under `tsx`
to check both against the catalogue.
The moderator editor saves base models plus each one's ecosystem key: a rule's base models win
over its ecosystems, which are there for a rollback (a release without `baseModels` gates each
ecosystem whole, so the rule fails closed; a Turbo build only the catalogue knows takes its
surface's key). The skill's `remove --ecosystem --from-rule` refuses a rule with base models. A
gate on one base model also refuses a checkpoint of that base model run under a sibling
(`validateAndEnrichResources`).
`base_model.hidden` is not a gate: MOSS Image Turbo is hidden and generates.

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

The backfill sets `kind`, and the auction's key to its current value: a surface key for every
add-on auction except `ZImageTurbo`, which stays keyed by that base model (decided 2026-12-21);
slugs stay. An add-on auction
accepts the union of `getAddonOptions` over its surface's base models, which keeps today's
cross-family partial fits (the Pony auction takes SDXL LoRAs) and adds the Turbo siblings (Anima
Turbo, Boogu Turbo, SDXL Turbo). It also drops add-on types a surface's base models no longer
generate: on Ideogram the union is empty (4.0 does not generate, 4.5 takes no LoRAs), and an empty
list leaves the auction's picker unfiltered while the server refuses every bid (`Invalid model
type for this auction.`). The cutover moved add-on auctions onto surfaces, so an add-on
`AuctionBase` keyed by such a surface would behave this way; none of the active ones on prod is
(checked 2026-12-21: Anima, Boogu, Flux1, Illustrious, Krea2, Misc, MossImage, NoobAI, Pony, SD1,
SDXL, ZImageTurbo; SD3 and SD3_5M are inactive). Give such a surface an explicit answer before
activating an auction for it. The bid button sends a resource to the auction keyed by its base model, else by its
surface (an SDXL Lightning LoRA to `SDXL`, a ZImageTurbo LoRA to `ZImageTurbo`), and the auctions
page groups by surface. The
checkpoint auction stays one auction across surfaces; a winner's base model is read from its
version, never copied. Surfaces change only when base models are added, so an auction's scope is
stable.

**Also moving:**

- **SD draft mode** stays in code (`getSdDraftMode`), keyed by base model, outside the sampling mode
  work.
- **Raw AIR landing** (`/generate?air=`, `raw-air-seed.ts`) lands on the AIR's resource, and the
  model decides the base model; it never picks one by segment.
- **Prompt enhancement** sends `base_model.air` to the orchestrator's guide lookup for every
  ecosystem (`promptEnhancement.ts` sends `getAirSegment(input.ecosystem)`, not only for LTX). An
  unnormalised value misses the guide and permanently registers a bogus entry, so never send a
  base model key there.
- **Ecosystem SEO pages** (`ECOSYSTEM_SEO`, keyed by ecosystem key, and
  `ecosystem-seo.service.ts`, which lists base models by ecosystem id) move to surfaces, keeping
  their public slugs (`slug`, else the key lower-cased). The `ZImageTurbo` entry, whose surface is
  `ZImage`, keeps `/ecosystems/z-image`.
- **Saved browser state.** The form's `ecosystem@<output>` selection is copied once to
  `baseModel@<output>` (`migrateSelectionStorage`), and the old key is kept for a rollback; the recent
  list (`recent-surfaces.store.ts`) keeps its stored name and reads the older
  `generation-recent-ecosystems` key once. The workflow and group
  preference stores are deleted. Still to map when the old checkpoint key is retired:
  `workflow-history.store` and the old `generation-graph.ecosystem.<key>` checkpoint key.
- **Old values elsewhere:** the lineage passthrough that returns old params unchanged runs them
  through the function, and the queue filter matches orchestrator workflow tags by old ecosystem
  keys as well as new base model keys, since old tags are permanent.
- **Readers to reassign:** `QueueItem` and `MetadataExtractionPanel` stop writing
  `params.ecosystem` and send only the model; the hard-coded `PolyGen` replays and the
  `ecosystem_*` correction reasons feeding the substitution metric move to `baseModel`. (The reset
  exclude lists name `baseModel` since step 7.)
- The `imageGen` input's `ecosystem` is each handler's engine name and stays as it is.

### 8. The catalogue moves to Postgres

After the constants are deleted and every caller reads the catalogue (decided 2026-11-04). Which
database holds it, and how other apps and the orchestrator read it, is decided when this step
starts (2026-12-04). The
tables are created by a migration under `packages/civitai-db-schema/prisma/migrations/`, applied
by hand, and seeded from `data.ts`, which is the source by then. In the same step:

- `GenerationBaseModel` is derived from the catalogue's generation rows, not kept by hand, and the
  event engine's feed copies read the same source. `EcosystemCheckpoints` either becomes a check that each `defaultVersionId` is covered,
  or the coverage view reads the defaults.
- Readers that import `data.ts` statically read through a cached service instead.
- feed-go reads the catalogue at runtime too. Today it embeds two snapshots generated from Node's
  functions, `internal/modelfeed/basemodels.json` (`scripts/feed-go-basemodels.ts`) and
  `internal/v1models/air.json` (`scripts/feed-go-air.ts`), kept in step by their schema-drift tests.
  A snapshot changes only with a feed-go release, so a catalogue row edited in the admin UI would
  not reach Go until then. Both snapshots are replaced by a cached read of the tables, and the
  generator scripts and drift tests are deleted. `basemodels.go` and `modelversion_air.go` load them into
  package globals when the package loads, so the read needs a loader that tests can give a fixture
  table.
  The Go tests that assert a catalogue fact (which gate targets reach a base model, which model
  types it generates, its AIR ecosystem) move to that fixture. Tests that pass a base model name
  through as data (feed inputs, hydrated rows, served versions) stay as they are, since
  `ModelVersion.baseModel` stays a string.
- The admin UI ships, with `addLike` and `supportLike`.

Licences go first (decided 2026-12-04), in this order:

1. The `licence` table moves, and is the admin UI's first page.
2. The licence row gains what the licence permits (hosting, generating, training, commercial use,
   posting outputs) and its territory exclusions, separate from the support rows, which say what
   Civitai offers. The values come from a legal reading of each licence, done then, not before.
3. An agreement table records partner terms: the partner, a link to the terms, what they cover,
   and any attribution they require. A row names a base model or, for terms on one fine-tune, a
   version. With the licence's permissions beside the support rows, "the licence allows hosting
   but we don't generate" can be expressed. MiniMax H3's agreement, and attribution an agreement
   requires (Pony V7's), move into it from the base model's settings; attribution that comes from
   lineage (Anima's) stays there. A fine-tune's own community terms stay the creator's permissions
   on `Model` (`allowCommercialUse` and the rest).

### 8a. The App Blocks sampler API's keys (to decide)

`/api/v1/blocks/generation-samplers` (`src/shared/generation/sampler-options.ts`) keeps the
response shape block authors read: families keyed by old ecosystem key (`getLegacyEcosystemKey`),
with a `baseModels` map from base model keys onto them. Re-keying it by base model or surface would
retire the last old keys in a public response, but it is an API change for block authors, so it is
decided on its own, not as part of the cutover. Until then it is one of the readers that keep
`legacyEcosystemKey` on the base model rows.

### 9. The hubs branch on surfaces

Built with step 7 (above). Each hub branches on `surface`, derived from `baseModel`; a split
family is one arm reading `baseModel` for its variant, and handlers choose the orchestrator model
from the base model. Not branching on `baseModel` itself: every base model would become an arm
literal, most arms would repeat their surface, and the inferred types would grow with the
catalogue. `legacyEcosystemKey` stays on the base model row while stored data carries old keys.

### 10. A checkpoint's recommended settings drive the sliders (after the release)

Not needed for the generator release; each item waits on a product decision. A checkpoint's
`settings.sampling` (or `recommendedSettings`) becomes its slider default and recommended zone,
read as an adopted default and never stored as the user's value, and what the user sets is kept at
that checkpoint's scope. Three pieces are missing:

- **Per-checkpoint slider scope everywhere.** Steps and CFG are kept per checkpoint
  (`perModelSlider`, `samplingModeSlider`, `comfyResourceBlock`) only in the comfy families
  (Anima, Boogu, Ernie, Fibo 2.0, Flux.3 Klein, Ideogram, Krea 2, Lens, MageFlow, MOSS Image,
  ZImage). The SD graph (SD 1.x and SDXL, with Pony and Illustrious checkpoints), Flux.1,
  Flux.2, Flux Kontext, Chroma, HiDream, HiDream O1, Ming, Pony V7, Qwen and YuE2 keep one value
  per surface, so a value set on one checkpoint follows the user to the next; Flux.2 Klein keys
  its steps by variant. Moving them to `perModelSlider` changes what users see, so it is decided
  per graph.
- **A version's sampling is read.** `VersionSettings.sampling` is in the schema (`model.ts`), but
  `data.ts` has no version rows and nothing reads one. The only per-resource band the generator
  reads is a sampling mode LoRA's own `recommendedSettings` (`samplingModeSlider`).
- **The checkpoint's own band with no sampling mode on.** Built on the unmerged
  `feat/base-model-turbo-variant` branch, in the `turbo.ts` this branch replaced with
  `sampling-mode.ts`, so it is ported, not merged. The rest of that branch is superseded: few-step
  builds are catalogue base models, their bands are the base model's `settings.sampling`, and
  the build a sampling mode names carries the turbo band.

## The day-one rule

Compatibility answers are preserved exactly; the evidence-backed differences recorded in
`docs/basemodel-weights-lineage-research.md` are later, reviewed data changes. Sampling
defaults per official version and toggle state are not yet pinned by a test (step 4).

## Closing condition

Done when all of these hold, and the catalogue's data rules (`rules.test.ts`) pass:

1. `packages/civitai-shared/src/basemodel.constants.ts` and its shim
   `src/shared/constants/basemodel.constants.ts` are deleted (done in the cutover), and
   `basemodel2/` is renamed `basemodel/`.
2. `git grep -nE "UNGATEABLE_BASE_MODELS|FEW_STEP_BUILDS|withLegacyEcosystem|legacyEcosystemsOf|settings\.turbo|getEcosystemTurboSettings|versions\.turbo|baseModelLicenses|baseLicenses|civitaiLicenseAgreements|getEcosystemByAirSegment|ecosystemGroups"`
   over `src apps packages .claude/skills` finds nothing. `withLegacyEcosystem` and
   `legacyEcosystemsOf` write old keys for a rollback to the pre-catalogue release, and go with
   the cleanup PR once that rollback is off the table; `UNGATEABLE_BASE_MODELS` goes after step 4's
   relabel. `FEW_STEP_BUILDS` goes with step 4's relabel, and `versions.turbo` (search-index
   documents indexed before `samplingMode`) goes once the index is rebuilt. `getLegacyEcosystemKey` and the rows' `legacyEcosystemKey` stay: stored data, the
   `eco:<key>` lineage preferences and the sampler API (8a) still read old keys.
3. The step 1 and 4 SQL has run: on prod no `ModelVersion.settings` has a `turbo` key. Step 5's
   migration has run, and no `GenerationPreset` has a null `surface`.
4. No stored gate rule has an `ecosystems` target, and `AuctionBase.ecosystem` is dropped.
5. Step 8 is done: the catalogue is in Postgres, and `GenerationBaseModel` is derived from it.

Delete this file then.
