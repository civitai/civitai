# The generator catalogue: design decisions

> Current state, 2026-10-28. Supersedes this file's earlier nine-section design (ecosystem,
> lineage, groups), which reviews and three mock-ups replaced. The generator reads
> it (see `docs/catalogue-integration-plan.md`); the rest of the site still reads the constants. The
> catalogue is `packages/civitai-shared/src/catalogue/explicit/`; its readers are in
> `packages/civitai-shared/src/basemodel2/`, one file per area.

## What the catalogue answers

Which add-ons may be offered on a checkpoint, and at what level; how a generation is sampled;
whether a sampling mode (Turbo, Lightning) is offered and which LoRAs it lists; what a picker
entry shows. Each answer must equal today's `basemodel.constants.ts` on day one; changes the
evidence supports (`docs/basemodel-weights-lineage-research.md`) are later, reviewed data
edits.

## Decisions

1. **No ecosystem table, no group, no pool.** Each was a shortcut that a human or an agent had
   to understand before a compatibility row meant what it said: a row about SDXL 1.0 silently
   covered SDXL Lightning. An ecosystem also forced a new row for most new base models. What
   the ecosystem did is split by job below.
2. **The base model carries its own facts.** A required, unique `key` (what versions carry in
   `baseModel` and what code branches on, seeded from today's name) and an optional `name`, set
   only where people should see something other than the key. AIR segment (required, seeded
   from today, so no later regrouping can change a public identifier), media types, licence,
   hidden, disabled. Licence terms are their own table (`licence`): name, link, notice and
   the restriction flags. A licence is optional, and attribution and Civitai's own agreements
   belong to the base model, not the licence (plan, step 6, decided 2026-11-04), until agreements
   get their own table (plan, step 8, decided 2026-12-04). What it supports is its own table (decision 2a).
   - **Columns for what is filtered, joined or constrained; `settings` (JSON) for the rest**
     (decided 2026-10-27): what is read only once the base model is in hand. One zod schema
     (`baseModelSettingsSchema`) checks it alongside the other data rules, and a key left out
     takes the safe default. Today it holds `sampling`, `prunedFiles` (the uploader asks whether
     a checkpoint file is full or pruned; SD 1.x today, formerly `showFileSize`), `clipSkip`
     (the version editor offers a recommended clip skip; SD 1.x and SDXL with their children
     today) and `seoName` (where search pages use a family name rather than the base model's
     own). A key moves to a column when something first filters on it.
   - **`description` is an optional column, unseeded** (decided 2026-10-27): nothing reads base
     model descriptions today, so today's text waits in `docs/basemodel-descriptions.md` until
     a reader lands.
   - **No `deprecated`** (decided 2026-10-27): `disabled` already blocks new uploads and
     publishing as well as generation, and a base model nobody can upload to is not one we
     generate with.
   - **Sampling is per base model** (decided 2026-10-23), seeded from the sliders the
     generator shows today. The family graphs will read it for steps and CFG, and keep the
     option to override it: per version (`settings.sampling`), or in the graph where the form
     itself differs (a workflow or mode with no steps or no CFG).
   - **No engine** (decided 2026-10-23). Its only reader today is the remix fallback, which
     uses "this engine is a video engine" to infer a video workflow and then strips the
     field; handlers and graphs choose the orchestrator engine themselves. Media type answers
     that question directly.
   - **`mediaTypes` uses the generator's output types** (image, video, audio, `model3d`;
     decided 2026-10-26), so the 3D models say `model3d` rather than today's "image", and the
     hard-coded 3D ecosystem list goes.
   - **`mediaTypes` is a list** (decided 2026-10-23). Grok is one model serving image and
     video, so it is one base model listing both, not two base models. Where a base model
     lists one media type, that is the answer; where it lists several, the media item's own
     type decides. Today's resolver takes the first entry, so a Grok video remixes as an image;
     this rule fixes that. Grok becomes two base models only if image and video become
     separate models (separate APIs, pricing or add-on support). Other, the label for an
     unknown architecture, lists none, so it has no media type, as today's resolver answers.
     2a. **Support is its own table** (decided 2026-10-23). `base_model_support` has one row per
     base model and support type: `support` (generation, training, auction), `enabled`,
     `modelTypes`, and `settings` (JSON, shaped by the support type). No row means
     unsupported; a row with no add-on types means supported with nothing to add, which is how
     the 3D models generate. Support changes on its own schedule, often by someone other than
     whoever added the base model, and is queried by support type, so each change is one row.
   - **A generation row's settings hold `{ defaultVersionId, modelLocked?, apiOnly?,
experimental?, defaultFor?, label? }`** (the three flags default to locked, self-hosted and not
     experimental, so a row that omits the lock or `apiOnly` fails closed; decided 2026-12-11):
     the checkpoint the form starts on (null where there is none
     to pick, which is every sibling of the base model the default is filed under), whether
     only it may generate, whether it runs only through an external provider's API (replacing
     today's per-ecosystem self-hosted list, decided 2026-10-23), whether the generator warns
     it is experimental (today a base model flag), and the output types the generator opens
     on it (`defaultFor`, one base model per type), and the generator's own name for it where a grouped
     picker entry lists it under its old ecosystem's name (`label`: "LTX Video 2" for LTXV2). A default checkpoint is declared on the
     one base model it is filed under, and a surface opens on that base model. Data rows
     declare their own defaults, and a re-render from the constants keeps them. Locking
     is its own flag, not inferred from the add-on types: nearly every locked ecosystem today
     still lists Checkpoint, and most that list no Checkpoint (the upscaler, the 3D models)
     are not locked.
   - **What JSON cannot enforce is checked in code** (`supportProblems`): one row per base
     model and support type, settings shaped for their type, a locked row naming its default,
     the base model each surface opens on naming a default checkpoint where it generates
     checkpoints (its siblings need not: a default is filed under one base model), a base model
     that generates being listed in a surface, and one default base model per output type. A
     check that each default exists and is generatable belongs beside it once versions are real.
   - Today's defaults on ecosystems that do not generate (Mochi, Other) are not carried over;
     their only reader is the compatibility modal's prefetch, which loses three non-generating
     versions (LTXV's, Mochi's checkpoint and Other's upscaler).
   - **Training rows are seeded from the trainers** (decided 2026-10-23), one per base model
     the in-app trainer (`trainingModelInfo`) or the Training Studio offers, LoRA only. The
     constants' training support has no reader outside the catalogue and disagrees with the
     trainers both ways: per-ecosystem copying makes SDXL Lightning and the other SDXL builds trainable, and the video, Klein base, LTX and ACE
     models the trainers offer are missing. The trainer's parameters, starting checkpoints and
     engine choice stay in code for now; when they move, they go in the training row's
     `settings`, and some belong to a starting checkpoint rather than the base model (SD 1.5's
     Anime and Realistic differ from Standard). Feature-flag engine choices stay in code.
   - **A training row's settings hold `trainingAirs`** (decided 2026-10-28, a stopgap): the
     ecosystem names the trainers send the orchestrator for the base model, which its trained
     LoRAs' AIRs carry, set only where they are not its `air`, and dropped once the orchestrator
     uses our AIRs. A list, because ACE Audio trains under two names; like `air`, one name can
     cover several base models (SDXL 1.0, Illustrious and Pony train as `sdxl`).
   - **Auctions are managed here** (decided 2026-10-27). Auction rows are seeded from the rule
     auctions apply today (`getCanAuctionForGeneration`): every base model but Other and the
     locked ones. The constants' auction support, which lists only SDXL and ZImage, has no
     reader outside the catalogue. A disabled base model supports nothing, so it takes no bids;
     today's rule never looked at `disabled`. That change ships with the cut-over (integration
     plan, step 6).
3. **`fit` is the whole truth about compatibility.** One row per direction and add-on type
   (decided 2026-10-27): `fromBaseModelId` (add-ons made for it), `toBaseModelId` (used on
   it), `modelType`, `level` (full, partial, none), `note`. The primary key is (from, to,
   type), so one direction cannot give two answers for a type; with a type list per row that
   needed an array-overlap check Postgres cannot index simply. No both-ways flag: each direction
   has its own level (ZImage Base LoRAs work on ZImage Turbo; nothing is offered back). The one
   built-in rule: a base model's own add-ons are full on itself.
4. **Families are kept consistent by tooling, not structure.** `addLike(newId, likeId)` writes
   every row a new base model needs to behave like an existing one; `familyDrift` reports base
   models that share add-ons fully but have different rows to anyone else. Two base models are
   family only when they are full both ways for every type both generate with, since `addLike`
   writes rows from that answer.
5. **Sampling modes: a mode, and its build.** A sampling mode is what a LoRA
   switches a checkpoint's sampling to (fewer steps, other CFG); it is not a sampler. The mode is a
   database enum (`turbo`, `lightning`, `hyper`, `lcm`): it needs a name, not a table. A base
   model offers a mode where a `base_model_sampling_mode` row names it and the few-step build it
   samples as: (Anima, turbo, Anima Turbo) says "Anima's turbo samples as Anima Turbo", and the
   build's own `settings.sampling` is the band (decided 2026-12-10). The primary key is (base model, mode), and a fit row
   must offer the base model's add-ons on the build. A LoRA version names only the mode,
   `settings.samplingMode = 'lightning'`,
   wherever it is filed, so a Lightning LoRA filed under SDXL 1.0 would sample as SDXL Lightning on
   a Pony checkpoint through a Pony Lightning build (a later data edit: today only turbo
   rows exist, for Anima, Fibo 2.0 and MOSS Image). (Found 2026-10-23: a LoRA pointing at a
   source-specific mode only worked on the base model it was filed under.) With a LoRA of that mode
   applied, the generation uses the build's band, under the LoRA's own band where its uploader set
   one. So an Anima turbo LoRA with no band of its own samples as the Anima Turbo checkpoint does
   (steps 1–15, CFG 1–2), not as today's turbo preset (steps 8–16, CFG 1–1.4), and a Fibo 2.0 one as
   Fibo 2.0 Turbo does (steps 1–12, CFG 1–5, not the preset's 4–8 and CFG 1; decided 2026-12-10). A
   LoRA saved before this release carries the band the previous editor filled in (the preset, unless
   its uploader changed it) as its own, and keeps it. A mode with no released build
   gets a build base model made for it. A new mode is an enum value (deploy the regenerated client
   before the migration); a new base model for an existing mode is a build. The display label comes
   from a map in code (`samplingModeNames` in `src/shared/utils/lora-sampling-mode.ts`). A row may
   name the LoRA version the option starts on (`defaultLoraVersionId`), used where neither the user's last pick nor the checkpoint names one (decided
   2026-12-15).
6. **Few-step builds are base models.** Anima Turbo, MOSS Image Turbo, ZImage Turbo and
   Flux.1 S are base models with their own bands. Ernie Turbo, Boogu Turbo, Lens Turbo and MageFlow
   Turbo join them (decided 2026-10-23): today the graphs give those versions their own
   sliders by version id while they are filed under the full label. They move to their own
   label by a relabel once the app knows it; Boogu's and MageFlow's edit turbos go with
   them. Differences that are not a few-step build (Boogu Edit, HiDream-O1 Full vs Dev, the
   Krea 2 API versions) are version overrides of `sampling`, not base models. A few-step checkpoint offers no sampling mode
   because it has no sampling mode row, so no "distilled" flag is needed. The base's
   add-ons work on the few-step build partially, and nothing is offered back.

   **What "turbo" means** (decided 2026-12-09). The word had covered three things: distilled
   checkpoints, LoRAs that make a normal checkpoint fast, and ordinary LoRAs made for the fast
   weights. The rules:

   - A base model is the weights a file was made for, turbo or not. A turbo base model takes
     checkpoints and LoRAs alike: people train style and character LoRAs on turbo weights with
     de-distillation adapters, whether or not our trainer offers it, and most of what is filed
     under a turbo label is such a LoRA (ZImage Turbo and Krea 2 Turbo each gained hundreds in
     the 30 days to 2026-12-09). Whether our trainer offers a turbo base model is a product choice the catalogue
     does not depend on.
   - A sampling mode LoRA, one that makes a normal checkpoint sample in fewer steps, is filed
     under the normal base model and names its mode (`settings.samplingMode`, decision 5). Filing
     a LoRA under a turbo base model never makes it a sampling mode LoRA.
   - A sampling mode is offered only on a checkpoint that is not few-step already: two
     distillations fight. A turbo base model has no sampling mode row, so none offers the option. A sampling
     mode LoRA applies only through the checkpoint's sampling mode option, so the plain resource
     list's picker, on a graph that mounts the block, hides every one (one brought in by a remix
     stays): on Anima the option holds the turbo LoRA, and on Anima Turbo, which fit rows
     also reach, none is offered (decided 2026-12-10).
   - How add-ons cross between a turbo base model and its base is fit's, as for any pair.

7. **Surfaces are navigation only.** A surface is a picker entry (key, name, default base
   model). It starts on its default base model's default checkpoint, so the default version
   lives in one place. Its key is the generator's per-user settings bucket, so day one is today's
   ecosystem groups plus every ungrouped ecosystem as its own entry, keyed exactly as today.
   **Families are surfaces one level up** (decided 2026-10-26): a family is a surface whose
   children are entries (`parentId`), with its name, description and order; an entry without
   a description shows its family's, as the picker does today. Family keys are today's family
   id (`family:<id>`), since two families share the name Alibaba.
   Entries carry their own `sortOrder` (decided 2026-10-23), seeded so the picker lists them
   in today's order. A base model names the entry it is listed in (`base_model.surfaceId`,
   decided 2026-10-28), and an entry lists its base models by id. No base model is in two
   entries: Grok is one entry that shows under both the image and the video filter. A join
   table replaces the column if one ever needs to be.
8. **Versions are the existing `ModelVersion`.** Joined to a base model by `baseModel`, the key;
   the catalogue reads only `settings.sampling` and `settings.samplingMode`.

## Evidence that each answer is preserved

`packages/civitai-shared/src/__tests__/basemodel2.test.ts` holds each staged function to the
`basemodel.constants.ts` export it replaces: compatibility for every checkpoint label and add-on
type, support for every label, support type and add-on type, media types, locks, licences and
the rest. `catalogue/explicit/__tests__/parity.test.ts` checks the rules the rows must keep
(fit rows, families and `addLike`, few-step builds, each ecosystem's default on one base model,
each picker entry's default checkpoint, every settings bucket still a surface, the problem
checks). On the app side, `src/shared/utils/__tests__/catalogue-training-parity.test.ts` checks
training rows against what the trainers offer, `catalogue-air-parity.test.ts` compares every
label's AIR segment with `getAirEcosystem`, `catalogue-sampling-parity.test.ts` checks each
base model's sampling against the sliders its form shows, and `catalogue-workflow-parity.test.ts`
holds workflow availability to today's for every base model that generates.
`catalogue/explicit/__tests__/rules.test.ts` holds the data rules that outlive the constants. Removing the root-fallback rows, the
full rows or all rows makes the compatibility comparison fail, so it is not passing vacuously.

## Open

- Moving the trainer onto the training row (its parameters, starting checkpoints, engines).
- The generation graphs still branch on ecosystem keys and hard-coded version ids; moving them
  to read base models, sampling and sampling modes is the real migration work, family by family.

## Closing condition

Adopted when the constants are deleted and the catalogue's tables are in the database (plan,
steps 6 and 8, in that order), or when that work records here why it chose otherwise. Delete this
file then.
