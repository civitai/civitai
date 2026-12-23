---
name: onboard-generator-model
description: Take a new model from nothing to mod-testable in the live generator, then hand off for launch. Orchestrates the child skills in order — add-ecosystem, write-model-description, official-model-admin, generation-coverage, generation-gate-rules, add-generation-support, add-prompt-enhancement-guide and generator-launch — and stops at each deploy. Use when onboarding a new generator model, or a new version of an official one.
---

# Onboard Generator Model

This skill only orchestrates. It decides which child skills run, in what order, and where to stop and wait for a deploy. Each child skill owns its own commands, rules and safeguards, so read a child's SKILL.md when you reach its phase.

The reasoning behind the order is in [docs/features/generator-model-onboarding.md](../../../docs/features/generator-model-onboarding.md).

**End state:** a `Draft` version, owned by CivitaiOfficial, that moderators can generate with on the live site and nobody else can see. Then you hand the user the launch instructions. **Nothing in this flow publishes.**

## Child skills

| Phase | Skill | Role |
| --- | --- | --- |
| 1 | `add-ecosystem` | The base model (and its licence, surface and fit rows) in the catalogue's `data.ts` |
| 2 | `write-model-description` | Draft or review the model description |
| 2, 3 | `official-model-admin` | Create the Draft model and version, and write the description once the user approves it |
| 3 | `generation-coverage` | `EcosystemCheckpoints` row, plus a cache bust |
| 4 | `generation-gate-rules` | Hide it from everyone except moderators |
| 5 | `add-generation-support` | Wire it into both generator lanes |
| 6 | `add-prompt-enhancement-guide` | Prompt-enhancement guide for a new AIR segment |
| 6b | `covers.mjs` (this skill) | Launch covers made by the new version itself |
| 7, 8 | `generator-launch` | Readiness check, then the post-deploy instructions |

Supporting skills: `deploy-status` (the deploy stops), `postgres-query` (used by `generation-coverage`), `mod-actions` (the API key every script uses).

## Phase 0 — Classify

Ask for the model name and a reference link, plus the Civitai model URL if the model already exists.

First work out the **kind**: `api-only` (the provider runs it, no files) or `hosted-weights` (we run it from files on the version). Settle it with the "Versions: API-only or hosted weights" steps in `official-model-admin`: gather the evidence, then have the user confirm. Never guess it. Settle the kind before the case, because the kind decides the case.

Then work out the **case**:

| Case | Phases | Deploys |
| --- | --- | --- |
| **A.** New base model on a new surface (picker entry) | 1 → deploy → 2–7 → deploy → 8 | 2 |
| **B.** New base model on an existing surface | 1 → deploy → 2–5, 6b, 7 → deploy → 8 | 2 |
| **C.** New model, existing base model | 2–5, 6b, 7 → deploy → 8 | 1 |
| **D.** New version of an existing official model | 2–5, 6b, 7 → deploy → 8 | 1 |

### Choosing the case: new surface, new base model, or neither

Adding a base model costs a second deploy and is hard to undo once resources are published against it. So the default is **neither**. Go down this list and take the first rule that matches:

1. **API-only, and the model's line already has a base model → C or D.** Add a new version under the existing base model. Don't add a base model: nobody trains resources against an API-only model, so there's nothing compatibility could apply to. For example, later Nano Banana releases stay under the one `Nano Banana` base model. **Exception → B:** when the existing base model is hosted weights and something keyed by its name must not reach the API release — its licence, a mature-content restriction, a base-model warning, or its LoRAs — add a hidden API-only base model on the existing surface and toggle between the versions in the generator. Example: `Ideogram 4.5` beside `Ideogram 4.0` on the `Ideogram` surface.
2. **API-only, and it's the first model from its line → A.** It still needs a base model and a surface to generate under. Name the surface for the line, not the release (`MuseImage`, not `MuseImage1`), so later releases fit under rule 1.
3. **Hosted weights, a new checkpoint of a line already in the picker → B.** Add a base model on the existing surface. Whether existing resources run on it is its fit rows, which `add-ecosystem` writes ("The test: which add-ons cross"): `SDXL 0.9` → `SDXL 1.0` share add-ons fully, while `LTXV2` → `LTXV 2.3` → `LTXV 2.5` are each their own base model with their own AIR segment and no fit rows, listed on the one `LTXV` surface. The test judges by the weights actually shipped, not the vendor's family name, and when you're unsure it says to write no fit rows. If the new checkpoint is a drop-in release that creators won't need to tell apart, prefer C.
4. **Hosted weights, a new line → A.**

Show the user which rule matched and the evidence for it: the kind, whether the line already has a base model and surface, and for hosted weights, which existing resources work on it. The user confirms the case. Never guess it, just as you never guess the kind.

The kind also changes Phase 3. A hosted-weights version adds a stop for its files — a server-side Hugging Face import, or a browser upload by the user.

Show the user the case, the kind, the phases and where the run will stop, for deploys and for uploads. Get their confirmation before continuing.

## Phases

1. **Base model (A, B).** Run `add-ecosystem`. For B, it adds the base model to the existing surface; for A, a new surface too.
   - Decline its offer to chain `add-generation-support`: generation support needs the version ID, and that doesn't exist yet.
   - Put this in its own PR.
   - **Stop until it is deployed to production.** Check with `deploy-status`. Phase 3 can't create the version until the server knows the base model.

2. **Description (every case).** `write-model-description` drafts a new description, or reviews the live one for a new version (skip this if nothing needs to change). Then `official-model-admin` writes it with `create-model` or `update-description`. **The user approves the exact text before anything is written.** Follow that skill's approval steps; don't shortcut them.

3. **Version and coverage.**
   1. `official-model-admin create-version --kind <kind>`, using the kind from Phase 0.
   2. **Hosted weights only:** get the files onto the version. If the weights are on Hugging Face, ask the user to queue the repo at `/moderator/huggingface-import`, then attach each transferred file with `official-model-admin attach-import` — see "From Hugging Face" in that skill's step 4; you choose the file type, so read the filenames rather than guessing. Otherwise give the user the upload link `create-version` prints and **stop until they say the upload is done**. Either way, then run `official-model-admin files --version <id>` until it reports READY. If it reports NOT READY, pass its reason on to the user.
   3. `generation-coverage add`, labelled with the base model name. Required for the version you set as the base model's default (`defaultVersionId`) unless it is `ExternalGeneration` (see "A generator default must not depend on its model's licence" in `add-generation-support`).
   4. **Partner disclosure.** If a partner, not Civitai, runs the model, mark it yourself:
      `official-model-admin partner --version <id> --writable`, adding `--trains` when that partner
      may use prompts and results to improve its models. The engine's orchestrator input (or a base
      class it inherits) says whether a partner runs it, and the line's earlier versions show which
      bits they carry. Whether a partner trains is a fact about its terms, so ask the user rather
      than inferring it. A generator with no version to mark (the 3D ones): add its surface key to
      `PARTNER_SERVICE_ECOSYSTEMS`
      (`src/shared/constants/partner-ecosystems.constants.ts`).

4. **Gate, before the deploy.** `generation-gate-rules add`:
   - case A: with `--ecosystem <surface key>`, which gates every base model on the new surface (the
     script reads the local `data.ts`, so the Phase 1 rows must be in your tree);
   - cases B, C and D: with `--version <id>`.

5. **Generation support.** Run `add-generation-support` with the version ID from Phase 3.

6. **Prompt enhancement (a new AIR segment, image and video).** Run `add-prompt-enhancement-guide` when the new base model's `air` has no guide yet: always in case A, and in case B when the base model took its own segment.

6b. **Launch covers (every case).** Generate cover media with each new version itself, straight
   through the orchestrator, so it needs no deploy. `covers.mjs` reads `ORCHESTRATOR_*` from the root
   `.env` and saves to `~/Downloads/launch-covers/<Version name> (<versionId>)/<name>-<n>.<ext>`.
   - **Aspect ratio: 1:1 whenever the model offers it; otherwise portrait, and landscape only when
     there is no portrait option.** Target 1080p; when the version doesn't offer it, take the
     closest size it does offer.
   - Write a spec with one entry per version per prompt (`main` and `alt`, `quantity: 2` each). Build
     each `input` the way the new handler does (same engine, model, variant fields); prompts should
     show what the model is good at, and a model known for text rendering gets its own name in the
     image. Video versions take `"stepType": "videoGen"`, and most video inputs have no `quantity`:
     write two entries per prompt, each with its own `seed` (identical inputs can return the same
     file), or reword the second when the engine takes no seed.
   - Run `covers.mjs whatif <spec>` and tell the user the Buzz total, then `covers.mjs submit <spec>`.
   - Look at the results (text spelled right, nothing broken) before handing them over; regenerate a
     bad one rather than passing it on.

7. **Ship and test.**
   - Run the typecheck and the tests that cover the change (named in `add-generation-support`).
   - Open a PR when the user asks.
   - After the deploy, run `generator-launch check`. Continue only when the version is `Draft`, covered, and `canGenerate: true` for you. Then ask the user to try generating with it on the live site.

8. **Hand off.** Run `generator-launch launch` and give the user its output: publish, then remove the gate. Don't do those steps yourself.

**If community models already host the same weights, that needs no action** — the attribution
tie-break prefers the official version, and archiving those models would not move credit anyway. See
`official-model-admin` → "Community copies of the same weights". The question worth raising at hand-off
is the repo's shared components (text encoders, a VAE): whether to publish them as their own models so
community finetunes can cite them.

## Rules for the whole run

- **Ask before every `--writable` call.** Each one writes to production.
- **Never continue past a deploy stop on the assumption that the deploy has probably landed.** Check.
- **Never publish.**
- **End the run by listing every production write it made:** models and versions created, descriptions written, coverage rows, partner-disclosure flags, gate-rule changes, and the Buzz spent on covers.
