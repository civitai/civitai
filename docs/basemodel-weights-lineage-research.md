# Weights, pipelines and lineage: a compatibility model checked against the catalogue

> Research note, 2026-10-22, for the base model / ecosystem migration. The question:
> is "new ecosystem when the base models cannot be used together" the right rule, and do
> ZImage Base and ZImage Turbo belong in one ecosystem? Method: export today's catalogue,
> draft a lineage for every label that has a cross-compatibility rule, derive a
> compatibility matrix from the lineage, diff it against today's answers, and check every
> disagreement against model cards and author statements. Nothing here is built.

## What the catalogue says today

|                                                                  | count         |
| ---------------------------------------------------------------- | ------------- |
| ecosystems                                                       | 100           |
| base model labels (not disabled)                                 | 118           |
| cross-ecosystem rules in the file                                | 44            |
| directed cross edges they produce for LoRAs, embeddings and VAEs | 67            |
| distinct support levels on those edges                           | 1 (`partial`) |

Every cross edge says the same word. Inside one ecosystem every label is `full` with every
other by construction, and across ecosystems the only answer is `partial` or nothing. So the
relationship "a base build and its distilled sibling" is modelled three different ways
depending on which ecosystem someone chose at the time:

- **as labels in one ecosystem, full both ways**: Flux.1 S beside Flux.1 D, SDXL Lightning
  and Hyper beside SDXL 1.0, Krea 2 Turbo beside Krea 2, SD 1.5 LCM beside SD 1.5, and now
  Anima Turbo beside Anima;
- **as two ecosystems with a one-way `partial` edge**: ZImage Base to ZImage Turbo, each
  Klein base to its distilled build, LTXV 2.3 to 2.5;
- **as two ecosystems with `partial` both ways**: Flux.1 and Flux Krea, Wan 2.1 and 2.2.

The same inconsistency sits under Pony, Illustrious and NoobAI, which are ecosystems for
navigation and carry twelve `partial` edges back to SDXL so they stay generatable.

## The model

Three things, where today there are two:

- **Pipeline**: how a model runs. Architecture, text encoder, VAE, engine, graph and handler,
  which form fields exist. This is what the ecosystem key does well, and it already lines up
  with the graph arm table.
- **Weights**: a released weight set that LoRAs are fitted to. Every version points at one.
  It carries its pipeline, its licence, its kind (`variant: 'turbo'`), its sampling ranges
  (`generation`), and its **lineage**: the weights it was derived from, how (fine-tune,
  distillation, merge, successor), and two directed values on the link: how LoRAs trained on
  the parent behave on the child, and how LoRAs trained on the child behave on the parent.
  Values: `full`, `degraded`, `none`.
- **Compatibility, derived**: same weights is `full`; otherwise the best path through the
  lineage, taking the weakest step along it; an explicit override edge wins where the path is
  wrong. Navigation (featured, groups) is a fourth thing and none of the above.

Under this model a turbo build is always a second weights row in the same pipeline, with a
distillation link, and the question "one ecosystem or two" never comes up.

## The lineage draft

Child, parent, relation, then the two directed values with the evidence. Confidence is the
researcher's: H when an author states it, M when well-sourced community reports agree, L when
inferred or unsourced.

| child                        | parent            | relation     | parent LoRA on child | child LoRA on parent | evidence                                                                                        |
| ---------------------------- | ----------------- | ------------ | -------------------- | -------------------- | ----------------------------------------------------------------------------------------------- |
| SD 1.5                       | SD 1.4            | finetune     | full                 | full                 | M                                                                                               |
| SD 1.5 LCM / Hyper           | SD 1.5            | distillation | full                 | degraded             | H / L: LCM-LoRA card says it loads on 1.5 and derivatives; reverse unproven                     |
| SDXL 1.0                     | SDXL 0.9          | finetune     | full                 | full                 | M                                                                                               |
| SDXL Lightning / Hyper / LCM | SDXL 1.0          | distillation | full                 | degraded             | H / L: ByteDance: train on base, apply Lightning on top; no source shows the reverse working    |
| SDXL Distilled               | SDXL 1.0          | pruned       | degraded             | degraded             | L (hidden label)                                                                                |
| Pony                         | SDXL 1.0          | finetune     | degraded             | degraded             | M: loads, weak; "heavily overfit"; Pony LoRAs weakened off Pony                                 |
| Illustrious                  | SDXL 1.0          | finetune     | none                 | none                 | M: Krita handbook, "largely incompatible with extensions and LoRA from regular SDXL models"     |
| NoobAI                       | Illustrious       | finetune     | full                 | degraded             | M / L: trained from Illustrious; eps best, v-pred narrower                                      |
| Pony V7                      | AuraFlow          | finetune     | none                 | none                 | L: heavy retrain, no author claim                                                               |
| Flux.1 S                     | Flux.1 D          | distillation | degraded             | degraded             | M / L: ostris, dev LoRAs "do not work as well on schnell"; reverse unknown                      |
| Flux.1 Krea                  | Flux.1 D          | finetune     | full                 | degraded             | M: "drop-in replacement"; Krea-trained LoRAs behave differently                                 |
| Flux.1 Kontext               | Flux.1 D          | retrain      | degraded             | none                 | L: community only                                                                               |
| Flux.2 Klein 9B / 4B         | Klein base        | distillation | full                 | none                 | H: BFL, "train against the base checkpoint and the adapter still loads on the distilled model"  |
| Flux.3 Klein                 | Flux.3 Klein base | distillation | full                 | none                 | H: BFL, loads at scale 0.5 to 1; distilled has a layer the base lacks, so a LoRA cannot go back |
| ZImage Turbo                 | ZImage Base       | distillation | degraded             | none                 | M: Base LoRAs need about twice the strength on Turbo; Turbo-trained LoRAs lose the acceleration |
| Anima Turbo                  | Anima             | distillation | full                 | none                 | H: author, "LoRAs should be trained using this version" (Base)                                  |
| Krea 2 Turbo                 | Krea 2            | distillation | full                 | none                 | H: Comfy docs, "LoRAs trained on RAW apply seamlessly to Turbo"                                 |
| Wan 14B i2v 720p             | Wan 14B i2v 480p  | resolution   | full                 | full                 | H: same weights, two sizes                                                                      |
| Wan 2.2 T2V-A14B             | Wan 2.1 14B t2v   | successor    | degraded             | degraded             | M / L: 2.1 LoRAs work as the low-noise expert only; 2.2 low-noise LoRAs mostly work on 2.1      |
| Wan 2.2 I2V-A14B             | Wan 2.1 14B i2v   | successor    | degraded             | degraded             | same                                                                                            |
| LTXV 2.5                     | LTXV 2.3          | successor    | degraded             | none                 | as the file says today                                                                          |

No link at all: Wan 2.2 TI2V-5B (dense, a different VAE), Wan T2V to I2V in any release (the
I2V patch embedding differs), SD 3.5 Large Turbo (disabled; no source either way).

Twenty-five links replace forty-four rules, and no override was needed to reproduce what the
evidence supports.

## Preserving today's answers

Requirement (2026-10-22): the cross support the code has today is preserved. The
model can do that exactly. Seed every link's two values from what the catalogue answers
today (same ecosystem is full, a `partial` edge is degraded) and derive: the result matches
today on 1,356 of the 1,368 pairs. The 12 it cannot reproduce are all Wan 2.1 to 2.2 across
modes (a T2V LoRA on an I2V checkpoint, anything on the 5B), where today's edges are a
complete bipartite set that no lineage expresses. Those 12 become override edges, or two
extra links, and nothing a user sees changes.

So the migration carries today's behaviour over as 25 links plus 12 Wan overrides, and the
section below is a list of candidates for a later review, not a change.

## Where the evidence disagrees with today

With the link values set from the evidence instead of from today's answers, the derived
matrix agrees with today on 1,297 of the 1,368 pairs and differs on 71. The 71 fall into
six patterns, and in every one the evidence is on the derived side. None of them is applied
by the migration; each is a candidate to review with the people who see the reports.

1. **Distilled sibling back onto its base, 22 pairs, today `full`, derived `degraded` or
   `none`.** A Lightning, Hyper, LCM or Flux.1 S LoRA on the base; Anima Turbo and Krea 2
   Turbo LoRAs on theirs. Today's `full` is an artefact of sharing an ecosystem. No source
   shows this direction working, and every vendor shipping a distilled sibling now ships an
   undistilled base explicitly for training. Product effect: such LoRAs show as partial, or
   are not offered, on the base checkpoint.
2. **Base onto its distilled sibling, 7 pairs, today `partial`, derived `full`.** Klein
   base LoRAs on distilled Klein, Illustrious on NoobAI, Flux.1 D on Krea, Wan 480p and 720p
   on each other. These are the author-documented paths. Product effect: the partial marker
   disappears where the author says it works.
3. **The SDXL clique, 24 pairs, today `partial`, derived `none`.** Illustrious and NoobAI
   against SDXL 1.0, its distillations and Pony, both ways. Pony against SDXL stays
   `degraded`, which matches "loads but weak". Product effect: SDXL LoRAs stop being offered
   on Illustrious and NoobAI checkpoints, and theirs on SDXL. These are among the most used
   checkpoints on the site, so this is the change to confirm with the moderators who see the
   reports before shipping it.
4. **Wan across modes and onto the 5B, 12 pairs, today `partial`, derived `none`.** A T2V
   LoRA on an I2V checkpoint, anything on TI2V-5B. The 5B edges were already found wrong in
   September; the cross-mode ones were never defensible.
5. **ZImage: no difference.** Today's one-way `partial` edge is what the evidence says.
   The file is right here, which is worth knowing: folding ZImage into one ecosystem under
   today's model would make it wrong (full both ways). Under the lineage model the fold is
   free, because the link carries the direction.
6. **SDXL Distilled, 6 pairs, a path artefact.** A hidden label reaching Pony through SDXL
   1.0 at `degraded`. An override to `none`, or leave it, since the label is hidden.

## What this means for the migration

Not adopted. `docs/basemodel-catalogue-design.md` (decisions 1, 3 and 5) took an explicit `fit`
table with one row per direction and add-on type, no ecosystem table, and no derivation from
lineage links. This note's evidence stays useful as the source of the reviewed data changes
above.

## What is uncertain

- **The distilled-to-base direction everywhere.** The evidence is "nobody recommends it and
  nobody shows it working", not "it fails". Setting it to `none` hides existing uploads from
  pickers; `degraded` keeps them with a marker. The draft uses `degraded` where the label is
  today full (SDXL family, Flux.1 S) and `none` where the author ships a base for training
  (Klein, ZImage, Anima, Krea 2). That split is a judgement, and it is the one to review.
- **Flux.1 schnell to dev, Kontext, Wan 2.2 to 2.1, SD 3.5 Turbo**: no authoritative source
  either way. Low confidence as marked.
- **The weakest-step rule.** It reproduced the evidence with no overrides on this catalogue,
  which is good evidence for it but not proof. The override edge exists for the day it is
  wrong.
- **Wan 2.2's expert pair** stays outside the model: a LoRA that is two files applied to two
  weight sets needs a notion of components that nothing here has.
- **Sources.** Reddit was blocked to the researchers and civitai.com model pages returned
  403, so the community evidence comes from Hugging Face discussions, the Krita AI handbook,
  vendor docs and mirrors. The citations are in the research session's output; the
  statements quoted above are the load-bearing ones.

## Three independent reviews (2026-10-22)

Other agents were asked to look at the problem from a higher level, with no sight of
the branches or this note. Three were run: a data modeller, a product and generator view,
and a survey of how Hugging Face, diffusers, ComfyUI, the trainers and other hosts model the
same thing. Where they agree, the agreement is worth more than any one proposal here.

**Where all three agree.**

- Ecosystem is several things and should be split: the architecture or pipeline (what runs
  it, detectable from the file), the lineage (what it was trained from, declared), the
  navigation entry (presentation), and the settings profile. The in-flight migration plan's
  "Group" is still the overloaded ecosystem; split before the first schema applies, or the
  split is a second migration across the same tables.
- Distilled is not a lineage and not an ecosystem. The catalogue models it as a sampling
  mode (`turbo`, `lightning`, `hyper`, `lcm`) plus a `samplingMode` row saying which base model
  the mode applies to and whose sliders it samples with; a few-step build is its own base model
  (`docs/basemodel-catalogue-design.md`, decisions 5 and 6).
- Compatibility is seeded verbatim from today and improved only by reviewed data changes.
- The uploader should confirm, not know. Architecture can be read from the safetensors
  header (tensor keys and shapes, as ComfyUI does). The exact parent checkpoint of a
  kohya-trained LoRA is in its header (`ss_sd_model_hash`) and can be matched against
  Civitai's own file hashes. Distilled is not detectable structurally; guess it from the
  version or file name (turbo, dmd, lightning, hyper, lcm, N-step) and show the guess for
  the uploader to confirm. The existing mislabels are corrected the same way, as
  suggestions in a moderator queue, not by a relabel.

**Where they differ, and the resolution this note takes.**

- _Derived or explicit compatibility._ This note derives it from lineage links; the data
  modeller keeps an explicit edge table and warns that a derivation rule gets reimplemented
  in three places; the survey notes that diffusers and ComfyUI are binary, offered or not
  with a warning, and that nobody grades. Resolution: the runtime answer is an explicit
  table, binary plus an optional note, seeded from today (since graded: full, partial or none;
  design doc, decision 3). A lineage derivation was prototyped
  as a review tool and removed; proposing rows for a new label is now `addLike` in
  `packages/civitai-shared/src/catalogue/explicit/authoring.ts`, which copies a sibling's rows.
- _Label or version for the distilled flag._ Resolution: neither. A LoRA version names a
  sampling mode, a `samplingMode` row gives the base model whose sliders it samples with, and a
  few-step checkpoint is its own base model (design doc, decisions 5 and 6). Anima Turbo is a base model.
- _Pony and Illustrious._ The data modeller keeps them as lineages because their LoRAs do
  not transfer losslessly to SDXL; the survey calls that lineage, a declared parent pointer,
  and keeps it separate from architecture. Both agree the rules back to SDXL were never the
  smell; navigation forcing the ecosystem decision was.

**What this means for the two branches.** Both are superseded: `variant` and `generation` on the
label became per-base-model `sampling` and the sampling mode rows, and Anima Turbo is a base model
(design doc, decisions 5 and 6). The lineage mock-up was removed; `addLike` and `familyDrift`
in `catalogue/explicit/authoring.ts` replace it.

## Closing condition

Delete this file when the six patterns above have each been reviewed and either applied to
`catalogue/explicit/data.ts` or rejected. The decision not to adopt lineage is recorded in
`docs/basemodel-catalogue-design.md`.
