---
name: add-ecosystem
description: Add a new base model to the catalogue (packages/civitai-shared/src/catalogue/explicit/data.ts) — its row and id, its licence (an existing one, a new one, or none), the picker entry (surface) and family it is listed under, and the fit rows that say which add-ons cross to and from it. Use when onboarding a new model line (Baidu's Ernie, a new Flux release) or a new base model of an existing line. Generation, training and auction rows belong to add-generation-support and add-training-support. Optionally triggers add-generation-support at the end.
---

# Add Ecosystem (a base model in the catalogue)

The skill keeps its old name; the catalogue has no ecosystems. It is
`packages/civitai-shared/src/catalogue/explicit/`: row shapes and the rules the rows are held to in
`model.ts`, the rows in `data.ts`, authoring helpers in `authoring.ts`, read everywhere through
`@civitai/shared/basemodel2`. `data.ts` is edited by hand; `__tests__/rules.test.ts` holds it to the
rules. Design: `docs/basemodel-catalogue-design.md`.

What a base model needs, and who adds it:

| Row | Where | Skill |
| --- | --- | --- |
| `BM.<Name>` id and the `baseModel` row | `data.ts` | this one |
| `licence` row, if no existing one fits | `data.ts` | this one |
| `surface` row (picker entry) and its family, if new | `data.ts` | this one |
| `fit` rows (which add-ons cross, each direction) | `data.ts` | this one |
| `baseModelSupport` generation and auction rows, `baseModelSamplingMode` rows, `settings.sampling` | `data.ts` | `add-generation-support` |
| the workflow lists | `src/shared/generation/config/workflow-base-models.ts` | `add-generation-support` |
| `baseModelSupport` training row | `data.ts` | `add-training-support` |
| `GenerationBaseModel` and `EcosystemCheckpoints` rows (until the catalogue is in Postgres) | the database, by hand | `add-generation-support`, `generation-coverage` |

## When to use

- **New line**: a new provider or model line (Baidu's Ernie, Flux.3). A new base model, usually a
  new surface, sometimes a new family and licence.
- **Base model on an existing surface**: a checkpoint of a line that already has a picker entry
  (`SDXL 0.9` → `SDXL 1.0`, `Ideogram 4.5` beside `Ideogram 4.0`). A new `baseModel` row whose
  `surfaceId` is the existing surface.

**A new release of an API-only model whose line already has a base model needs neither.** It is a new
model version under the existing base model, with no catalogue change. Stop and say so, unless the
existing base model is hosted weights whose licence, restrictions or LoRAs must not apply to the API
release; then add a hidden base model on the same surface (`Ideogram 4.5` beside `Ideogram 4.0`).
`onboard-generator-model` Phase 0 has the full decision.

## The test: which add-ons cross

A base model's add-ons work on itself. **Every other pair is a `fit` row**: from one base model, to
another, for one model type, at `full`, `partial` or `none`. Nothing is inferred: no shared ecosystem,
parent or family fallback. A new base model with no fit rows takes only its own add-ons, and its
add-ons go nowhere else.

- **Same weights family** (add-ons cross fully, both ways, for every type both generate with, as SDXL
  1.0 and SDXL Lightning do): write the rows with `addLike(data, newId, likeId)` from `authoring.ts`.
  It copies `likeId`'s rows to everyone outside the family and adds full rows both ways inside it. The
  family-drift rule (`familyDrift`, run by `rules.test.ts`) fails if a member's rows differ from a
  sibling's.
- **Different weights**: no rows, except pairs known to work. `partial` where an add-on works with
  some loss (a source's LoRAs on its few-step build; nothing is offered back).

**Architecture is not weights.** Vendors routinely ship one announced "unified model" as separate
weight releases, and a LoRA is trained against weights. Check what actually ships (distinct releases,
sizes, endpoints), not what the announcement calls the family.

**Do not split on output media.** One checkpoint that makes both images and video is one base model
with `mediaTypes: ['image', 'video']` (Grok). Separate checkpoints that differ in output media are
separate base models, with no fit rows between them (Wan Image 2.7 and Wan Video 2.7).

**When unsure, write no fit row, and give the base model its own key.** The mistakes are not
symmetric:

| Choice | If wrong | Cost to fix |
| --- | --- | --- |
| No fit row, but add-ons do cross | They aren't offered | Add the row: additive |
| A fit row, but they don't cross | Incompatible add-ons offered | Delete the row |
| One key for two weight releases | Resources can't be told apart | Relabel every published version (`ModelVersion.baseModel`) and its AIR |

The MOSS Image merge shows the last row's cost: Base and SFT shipped as two releases, were split, then
merged three days after launch once their LoRAs proved interchangeable. By then dozens of community
versions were filed under `MOSS Image Base`, so the merge was a prod relabel of each (base model,
coverage row, generation presets, cache busts) and an AIR rename. When the weights are a base and
fine-tune of one model, ask the provider before splitting.

## Workflow (interactive after research)

Research first, then ask only for what can't be inferred.

### 1. Gather model info

Ask for the model name and a reference link (Hugging Face page, official repo, announcement). Then:

- **WebFetch** the reference link for:
  - provider (drives the family surface);
  - licence (match it against the `licence` rows in `data.ts`, or flag it as new);
  - media types (`image`, `video`, `audio`, `model3d`; sometimes two);
  - **how it actually ships**: one checkpoint or several weight releases (see "The test");
  - a short description.
- Grep `data.ts` for the provider and line name for an existing family surface and base models.

### 2. Pick keys and ids

Read the parts of `data.ts` you need with offsets; it is too long to load whole.

- **`BM.<Name>`**: the next number after the highest in the `BM` block. Ids are permanent: the
  catalogue's Postgres tables are seeded from them (step 8 of `docs/catalogue-integration-plan.md`).
  Never renumber.
- **`key`**: what `ModelVersion.baseModel` stores and code compares, so it is never renamed after
  versions exist. Human-readable (`'Flux.3 Klein'`, `'Krea 2 Turbo'`). Set `name` only where the
  display text differs.
- **`air`**: the AIR segment in `urn:air:<air>:…` of every resource filed under it, and the
  prompt-enhancement key. A base model of an existing line shares its line's segment (`Ideogram 4.5`:
  `ideogram`, `Krea 2 Turbo`: `krea2`); a new line takes its own (lowercase, no spaces).
- **Licence**: an existing `licence` row's id where name and URL match, else the next licence id.
  `null` only for catch-alls (Other, ODOR, Upscaler).
- **Surface**: an existing entry's id, or a new one (next surface id). A new surface's `key` is also
  the hub's `branch` literal, the orchestrator handler's `case`, the per-user settings bucket, the
  preset key and a gate rule's ecosystem target, so pick it once (`'Krea3'`, `'MossImage'`) and never
  reuse another base model's key for it. `parentId` is the family surface it is listed under:
  match the provider's `family:<n>` surface, or add one (next `n`, `defaultBaseModelId: null`,
  `parentId: null`, `name` the provider, `description` its lineup). `sortOrder` orders siblings in
  the picker; take the next in the family's run.

### 3. Confirm the plan with the user

```
Adding base model: <key>  (BM.<Name> = <id>)
- name: <display, or same as key>   air: <segment>
- media: image | video | audio | model3d
- licence: <existing name> (id <n>) OR [new: <name>, <url>, nonCommercial?, requiresSameLicense?]
- surface: <existing key> (id <n>) OR [new: <key>, "<name>", sortOrder <n>, family <family:n> or new]
- fit: addLike from <key> | none | <listed pairs>
- hidden: <yes until launch | no>   matureRestricted: <none | surfaces>
- description: "<short description>"
```

Wait for confirmation. Accept corrections.

### 4. Make the edits

All in `data.ts`, in one pass:

1. **`BM`**: add `<Name>: <id>` at the end of the block.
2. **`baseModel`**: add the row beside its line (the `// ---- <line> ----` comments):
   ```ts
   {
     id: BM.<Name>,
     key: '<key>',
     name: '<display>',        // only where it differs from key
     air: '<segment>',
     mediaTypes: ['image'],
     licenceId: <id> | null,
     surfaceId: <surface id>,
     settings: {},             // sampling is add-generation-support's; see below for the rest
     matureRestricted: ['generation', 'models', 'images'], // only where its terms restrict mature content
     hidden: false,            // true: only moderators can pick it for an upload
     disabled: false,          // true: retired; it generates, trains and auctions nothing
   },
   ```
   `settings` keys (`model.ts`, `baseModelSettingsSchema`): `prunedFiles` (checkpoint files come
   full or pruned), `clipSkip` (the version editor offers clip skip; CLIP text encoders),
   `seoName` (search pages' name, where not its own), `attribution` (a string its licence obliges
   us to show), `poweredBy` (a credit or disclaimer shown with the licence), `agreement` (Civitai's
   own agreement with the rights holder; display only). Mature restriction:
   `docs/nsfw-license-restrictions.md`.
3. **`licence`** (only if new): `{ id, name, url, notice, usageTerms, nonCommercial,
   requiresSameLicense }`, `null` for what doesn't apply. `notice` where the licence requires a
   copyright notice; `usageTerms` where using the model binds the user to extra terms (shown on the
   model page and in the generator footer; relative hrefs, as the Fibo licence row does). A
   `usageTerms` link to a ToS section needs a row in `sections` in
   `src/components/Markdown/rehype-tos-section-ids.ts` (never an anchor in the ToS file: that changes
   its hash and re-prompts every user), plus a case like the Fibo one in its test.
4. **`surface`** (only if new): `{ id, key, name, defaultBaseModelId: BM.<Name>, sortOrder,
   parentId, description }`, `description: null` to show the family's. A new family surface too, if
   needed (step 2).
5. **`fit`**: for a family member, print `addLike`'s rows and paste them in (the rows from the new
   base model under a new `// ---- add-ons made for <key> ----` header, the rows to it under each
   source's header; replace the printed ids with `BM.<Name>` constants):
   ```bash
   pnpm exec tsx -e "import { data, BM } from './packages/civitai-shared/src/catalogue/explicit/data'; import { addLike } from './packages/civitai-shared/src/catalogue/explicit/authoring'; console.log(JSON.stringify(addLike(data, <new id>, BM.<Like>), null, 2))"
   ```
   For anything else, write the known pairs:
   ```ts
   { fromBaseModelId: BM.<From>, toBaseModelId: BM.<To>, modelType: 'LORA', level: 'partial', note: null },
   ```
6. **Description**: add a row to `docs/basemodel-descriptions.md`, the only copy until a reader of
   `baseModel.description` lands.
7. **feed-go snapshots**: the Go model feed reads base model facts, AIRs and the base model keys its
   input schemas accept from committed snapshots, and one of its golden files holds the 400 bodies
   that list every key.
   ```bash
   pnpm exec tsx scripts/feed-go-basemodels.ts
   pnpm exec tsx scripts/feed-go-air.ts
   pnpm exec tsx scripts/feed-go-input-schemas.ts
   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-v1-images-input.mjs
   ```
   The Go service picks them up only with a feed-go release (`pnpm run release:feed-go`, which needs
   the user's approval); until then it answers from the old snapshot.

A model with a turbo checkpoint, or LoRAs that switch a checkpoint to few-step sampling, also needs a
few-step base model and a sampling mode row: see "Sampling modes and few-step builds" in
`add-generation-support`.

### 5. Tests and typecheck

```bash
cd packages/civitai-shared && pnpm exec vitest run src/catalogue/explicit/__tests__ src/basemodel2/__tests__ && cd ../..
pnpm exec vitest run --project 'unit*' scripts/__tests__/feed-go-basemodels.schema-drift.test.ts scripts/__tests__/feed-go-air.schema-drift.test.ts scripts/__tests__/feed-go-input-schemas.schema-drift.test.ts src/shared/utils/__tests__/catalogue-workflow-parity.test.ts
(cd apps/feed-go && go test ./internal/feed/ -run TestV1InputGoldens)
pnpm run typecheck
```

`rules.test.ts` reports each broken rule by key (an id no row has, two fit rows for one pair, a
family member drifted from its siblings, a generating base model on no surface). Fix and re-run
until clean.

### 6. Offer generation support

> Do you want to add generation support now? This adds the generation row and workflow entries,
> and wires the base model into the generator with a graph and handler. (Runs the
> `add-generation-support` skill.)

If yes, invoke `add-generation-support`. If no, stop: the base model row alone puts it in upload and
filter selects (unless `hidden`).

**Skip this offer when invoked by `onboard-generator-model`.** Generation support names the official
checkpoint's version id, which can't be created until this change is deployed:
`modelVersion.upsert` rejects a base model the running server doesn't know (`baseModelKeys`).

Making a base model **generatable for community resources** (`GenerationBaseModel`) and
**featurable in an add-on auction** (`AuctionBase`) are database rows the catalogue does not write:
miss them and the feature half-works (this bit Anima and Krea 2). See "Post-onboarding" in
`add-generation-support`.

## Examples of past additions

- **Ernie** (Baidu, image): new family and surface, licence 13 (Apache 2.0, matched existing),
  `BM.Ernie = 83`.
- **Seedance** (ByteDance, video): the existing ByteDance family; licence 23, shared with Seedream
  under the same ByteDance agreement.
- **Flux 3 Video / Flux.3** (Black Forest Labs): `BM.Flux3Video = 98`, `BM.Flux3 = 112` (key
  `Flux.3`), both licence 39 (BFL terms). BFL announced FLUX-3 as one multimodal model, but it ships
  as separate weight releases (Video, Image, the open-weight Dev backbone): separate base models and
  surfaces, no fit rows between them. Same reasoning as the Flux.2 Klein variants, which share the
  `flux2` AIR segment while their LoRAs do not cross.
- **Ideogram 4.5** (`BM.Ideogram45 = 111`): an API release beside the hosted Ideogram 4.0, on the
  same surface and AIR segment, hidden, so 4.0's licence and LoRAs don't reach it.
- **MOSS Image** (`BM.MossImage = 117`): the merge cost above.
