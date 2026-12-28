# Default generation resources: keeping them generatable

**Status:** decided (2026-12-07): D1 and C below, no app guard. D1 applied on prod 2026-12-07 (version
3432055 in `EcosystemCheckpoints`, signed-out `canGenerate: true`); C ships in this PR.

## Why

On 2026-12-07 a raw SQL update narrowed `Model.allowCommercialUse` on Remacri (model 3022421,
version 3432055, `DEFAULT_UPSCALER`, the Hi-res Fix and upscale default) from `{Image,RentCivit}`
to `{Image}`. The `GenerationCoverage` view's ordinary arm requires
`allowCommercialUse && ARRAY['RentCivit']`, so the version read `canGenerate: false` and most upscales
failed for about 12 hours, until `RentCivit` was restored and the version cache busted.

## How a default stays covered

`GenerationCoverage` (`packages/civitai-db-schema/prisma/migrations/20261231160000_generation_coverage_trained_files_need_epoch/migration.sql:36`)
covers a version through any of three arms:

| Arm      | Condition                                                                                                               | Licence-dependent |
| -------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `eco`    | `mv.id IN "EcosystemCheckpoints"` (commented "the generator's per-ecosystem default models")                            | no                |
| `ext`    | `usageControl = 'ExternalGeneration'`, Published, not PoI                                                               | no                |
| ordinary | Published (or private/trained), `allowCommercialUse && RentCivit`, base model in `GenerationBaseModel`, plus file tests | **yes**           |

Measured on the dev database (a copy): of the 73 ecosystem defaults (`allEcosystemDefaultVersionIds` at the time, now
`allDefaultVersionIds` in `packages/civitai-shared/src/basemodel2/generation.ts`), 71 are in `EcosystemCheckpoints`.
The other two: 3002140 (MAI Image, `ExternalGeneration`, so `ext` covers it with no licence test)
and 3432055 (Remacri, covered only by the ordinary arm). So Remacri is the one default a licence
edit can take out. A prod replica read confirmed neither is in `EcosystemCheckpoints`.

## Decisions

- **D1:** add 3432055 to `EcosystemCheckpoints`, through the reviewed prod data-change path, with a
  cache bust and a signed-out `/api/v1/model-versions/mini/3432055` readback. Six other candidates
  were checked and not added: MAI Image and three version-picker entries are `ExternalGeneration`;
  one is a Draft (a row would make it generatable for everyone, since `eco` has no status check);
  one is an image-metadata mapping, not a generator default.
- **No app guard.** After D1 it would fire for no current default, and it would add a confirm
  step to owner and moderator edits for a hypothetical. New defaults are covered by C, and by a
  separate scheduled probe that reads each default's `canGenerate`.
- **C:** `add-generation-support` and `onboard-generator-model` now require an `EcosystemCheckpoints`
  row for any non-`ExternalGeneration` version set as an ecosystem default. The `postgres-query`
  skill's write rules gain: "Touches licence/permission fields on a generator-default version?
  Check it is in `EcosystemCheckpoints` or `ExternalGeneration` first; after the write, bust the
  version cache and read signed-out `/api/v1/model-versions/mini/<id>` `canGenerate`."
- **One default list:** `allEcosystemDefaultVersionIds` (it already includes `DEFAULT_UPSCALER`
  through `ECO.Other`, pinned by `default-upscaler.test.ts:42`) is the list the probe uses. The
  `postgres-query` rule also names a graph's `defaultModelId`, which that list does not include.

## Existing systems checked

`allEcosystemDefaultVersionIds`; the `generation-coverage` skill (writes `EcosystemCheckpoints` and
busts the cache); `coverageModelFields` and `bustMvCache` in `upsertModel`
(`src/server/services/model.service.ts:3856,5313`); `notifyModAlert`
(`src/server/common/mod-alert.ts:31`); `resolveCanGenerateForVersions`
(`src/server/services/generation/generation.service.ts:1405`); `src/shared/generation/version-ids.ts`.
History: civitai/civitai#6967 (Remacri default moved to the CivitaiOfficial copy), civitai/civitai#4036
(the RentCivit rule), civitai/civitai#4261 (the coverage bust on save).
