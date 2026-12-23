# Paid Model Loading

Any model the generator supports can be generated with, whether or not it is resident on the
generation cluster. A job whose resources are not loaded **waits** while they download; downloads are
**free**, and the cost to the user is the generation queue slot the waiting job holds. Paying buys
**priority**, not access: a **boost** moves that workflow's pending downloads into the fastest
download lane. The one exception, built and not yet switched on, is the members gate on the
coverage expansion: [paid-model-loading-members-gate.md](paid-model-loading-members-gate.md).

**Companion:** [paid-model-loading-coverage.md](paid-model-loading-coverage.md) — the coverage model,
the audit behind it, and every measured number.

**Successor design (proposed, nothing built):**
[paid-model-loading-boost-workflow.md](paid-model-loading-boost-workflow.md) — boosting as its own
workflow, what it would change in the decisions below, and why `BOOST_REFUND_POLICY` becomes wrong
the day it ships.

**Sources:** the 2026-08-18 and 2026-09-10 calls, the `@civitai/orchestration-client` and `@civitai/orchestration-client` SDKs, and the
orchestrator source at `9306e7333`.

> **History.** This file replaces four docs merged on 2026-09-11 — the boost model, the build plan,
> the implementation checklist and the decisions register. Git history holds them. The explicit
> _paid load_ they described (buy a load, 48-hour residency promise, per-tier daily caps) was
> superseded on 2026-09-10 by the boost model above; its server path survives as a moderator tool.

---

## How it works

- **Generation is always accepted**, with one exception: a non-member is refused a checkpoint only
  the `coveredNext` expansion covers, until it is resident
  ([paid-model-loading-members-gate.md](paid-model-loading-members-gate.md)) — **live since 2026-09-25**.
  Otherwise a cold checkpoint does not block a submit.
- **Downloads are free.** Lanes, the queue slot, and cancellation removing a job's downloads are the
  abuse controls — not a price.
- **Boost = the high lane.** `PUT /v2/consumer/workflows/{id}` with `{ downloadPriority: "high" }`,
  charged to the token's owner. The same call with `whatif=true` prices it without charging, and the
  fee is `cost.fixed.downloadPriority`.
- **Three lanes**, each with reserved bandwidth so the lowest never fully stalls: boosted (`high`),
  members (`normal`), everyone else (`low`). `downloadPriority` only ever goes up, and is separate
  from the generation `priority` on each step.
- **Within a lane a position never moves backwards**; a higher lane can still go ahead, so an
  unboosted ETA is an estimate.
- **A boost covers the whole workflow** — checkpoint and LoRAs together. Cancelling removes the job's
  downloads from the queue.
- **It applies to every resource type.** The orchestrator does not distinguish a checkpoint from a
  LoRA or from a model's implicit dependencies (a bundled text encoder, a VAE). A model with several
  dependent files is presented as one thing: the UI shows the resource that will finish last, never
  "1 of 3".

## What is built

The UI follows the product download-boost mockup. Lanes are shown as **Standard** (`low`), **Priority**
(`normal`, members) and **Express** (`high`, boosted) (`download-lanes.tsx`). The speed shown is the
orchestrator's `rateLimitBytesPerSecond` (beta.107) for the viewer's own lane — a per-download cap,
`null` when uncapped, which is what Express is. Other lanes' caps are not reported, so they show none.
One lanes explainer (`DownloadLanesInfo`) opens from every boost control.

**Queue card** (`DownloadBoostPanel`). The workflow's own step `preparation` gives its lane,
position, lane cap and boosted ETA: it is per workflow, while a download is shared by every workflow
waiting on the model, so the model's live lane is whoever asked highest. A submit reply predates the
orchestrator queueing anything, so `generateFromGraph` attaches the estimate from a whatIf of the same
steps (`attachEstimatedPreparation`) — run alongside the submit under a 2s deadline it never holds the
reply for, and only when the cached residency says a download is already queued or loading for one of
its models (`unavailable` is the resting state of most of the catalogue, not a queued download). The
estimate is restated in the high lane only when the submitted workflow actually came back `high`, and
it carries only what a whatIf can honestly know — the lane and the sizes. Position and ETAs are dropped
(`asEstimate`): they are measured against a queue the job has not joined, and the card's own poll has
the orchestrator's within seconds. So a fresh card reads "Waiting on downloads — Standard lane" with
`—` for position and time, and offers no Boost until the real figures arrive. Later reads and step
events replace it. While a step has `preparation` or is `preparing`, the card also polls the models
`preparation` names — every resource until it does — for their live status (`downloadPollIds`;
`resourceLoad.getDownloadStatus` — uncached, ≤10 versions, 60/min per user) every 10s, for
transfer progress, ETA and when a model lands; never for lane (`mergeDownloadRow`). Once neither
holds, the card drops its download rows (`buildDownloadRows`): the stopped poll keeps its last
response, which would otherwise hold a row at its final percentage.

While a model is not loaded, the pending image tile gives way to a panel: the lane, position (from 1),
lane speed and ETA of the slowest download, then each unloaded model with its position and ETA,
progress, or "waiting to start". Its resource chips spin with their size. **A transfer that has just
started shows progress with no time at all** — until 2% or 64 MB has moved, whichever comes first
(`ETA_WARMUP_PROGRESS` / `ETA_WARMUP_BYTES`), a stream still ramping up projects from a throughput it
will not hold, which is how a ten-minute download comes to claim two hours. A model merely _queued_
behind other downloads is unaffected: nothing has distorted the projection it was given, so it keeps
its ETA and its offer. When a boost would read as faster, the panel adds the "Skip the free lane"
pitch, a "Normally → Boosted" comparison and a **Boost this download** Buzz button with its price,
fetched when the panel renders (`getBoostCost`, 30s stale), so **each boostable card costs one whatIf
PUT**. For a boost bought on this page, the panel keeps the ETA it would have been. The rules are pure functions in `download-status.ts`. There is no site-wide
download queue page.

**Generator** (`src/components/form-graph/generation/`): when the whatIf reports
downloads, `DownloadReadyAlert` shows the resource count and size, and — when the boost would read as
a different number (`isBoostable`) — the "Normally → Boosted" comparison and a **Boost download**
switch with its price. That same test gates the second whatIf at `downloadPriority: "high"`, so a
pending download with nothing visible to sell costs no extra whatIf; where it is offered, the price
shows before the switch is on and flipping it swaps to the already-priced response. The switch is
pinned to the form revision, so it never carries over to a selection the user has not re-priced, and
it clears after a submit (`usePreBoostWhatIf`).

Both render it in the footer, beside the other pre-submit warnings.

**On mobile the full alert is hidden** — it costs too much of the viewport — and the offer is made as a
confirm on the Generate press instead (`DownloadBoostConfirm`, chosen in `resolveBoostSubmitFields`):
the wait, the "Normally → Boosted" comparison, then **Boost · N Buzz** or **Continue without boosting**.
Dismissing it cancels the submit rather than sending it unboosted, since the user chose neither. That
confirm only opens when there is a boost to sell, so mobile keeps a one-line notice of the wait itself.

**Load indicators**, every resource type. The answer is `generatorReadiness(version)`
(`src/shared/generation/generator-readiness.ts`) — `loaded`, `external` or `cold` — never
`ModelVersion.generatorLoaded` alone: an `ExternalGeneration` version has no weights to become
resident, so the column is false for it forever and reading it raw promised a download that never
comes. `external` reads **No download needed**. Only `loaded` and `external` versions are marked and
`cold` ones are silent, since most of the catalogue is not loaded: a green dot on the model page's
version strip, and a dot on results in the generation resource picker. The **Create** button carries a
top-left corner badge stating whichever of the three it is — the one place a bare mark is not enough,
since the question there is whether pressing it starts now. The generator's own resource rows state
their outcome too. Every label takes its dot's colour. Nothing says "needs download": a resource needs
**to be loaded**, and it loads **in** the generator, not on it (product decision, 2026-09-22).

The model page composes readiness from its own SSR'd data (`generatorLoaded` + `usageControl`); the
picker reads the index's `versions.generatorLoaded`, which **carries readiness, not the column** — both
writers compose it through `isGeneratorReady`, and the field was deliberately not renamed because
renaming means re-applying filterable attributes on a live index. So they render with the page rather
than flickering in after it, they cover whichever version is selected, and they trail the orchestrator
by whatever `/api/webhooks/resource-availability` has not yet delivered — seconds in the normal case,
and at worst one run of the 15-minute backstop (plus the index queue, for the picker). An indexed yes/no cannot tell `loaded`
from `external`, so the picker marks both **Ready** and only the live read says **No download needed**.
`no-divergent-generator-readiness` keeps the derivation single-sourced.

The rest is live, from `resourceLoad.getResidency`: signed-in, ≤50 ids (`RESIDENCY_MAX_IDS`),
rate-limited, cached 30s per version (and per file id for a picked file, which only expires) (`resource-residency.service.ts`); a version entry is marked stale for any version
whose `generatorLoaded` the webhook or the backstop job flips — otherwise the picker card's **Generation** row names
the pre-change state while the column-driven **Create** badge already shows the new one. That is the
generator's marks, whose resources do not come from
page data — the added-resource list batches into one request (`ResidencyBatchProvider`), while the
checkpoint input, the **Generation** row on the picker card's back and every
`ResourceItemContent` outside that provider — the compatibility confirm, the image-metadata modal and
the metadata-extraction panel — each ask for their one id, so a modal listing ten resources is ten
calls. Naming _downloading_ or _queued_ is the one thing the page's own data cannot do. The reverse
also holds: an `ExternalGeneration` version is answered `{ status: 'external' }` from `usageControl`
and the orchestrator is never called — its availability union has no state for "a third party serves
this", so asking would return `unavailable`, which the UI reads as a download the user must wait for.

Nothing pushes residency to the client and the marks do not poll. Opening the generation panel
invalidates every residency query once; otherwise a mount or a window focus re-reads only past the
30s stale window, so remounts inside the panel do not refetch. The queue card's uncached
download-status poll invalidates every residency query the moment a model reports `available`, so an
open generator flips to **Loaded** as the download lands rather than waiting out the backstop.

**A "Loaded only" filter** in the generation resource picker, beside the type and base-model chips. It
filters on `versions.generatorLoaded`, which carries **readiness** (see **Load indicators**) — so a
model an external provider serves, which needs no download at all, is kept rather than dropped. The
index filter keeps a model any of whose versions is ready, because Meilisearch matches the nested
array; the hit list then drops the versions that are not, so a card cannot show one. Versions are
newest-first, so what the card lands on is the latest ready one, and its dropdown offers only ready
versions while the filter is on.

**Moderator tool** at `/moderator/resource-load` (flag `resourceLoad`): the explicit purchase path —
`resourceLoad.estimate` / `submit`, the flag-gated `getQueue` and uncapped `getState` reads, the
per-tier caps, the `resource-load:update` signal and the load-complete toast. Kept deliberately (2026-09-11) for pricing and observing a single download.

**Coverage** — `GenerationCoverage` is one view carrying both rules as columns, `covered` (live) and
`coveredNext` (staged), and the Flipt boolean `generation-coverage-next` decides which one answers.
It is **default off**, so the staged rule — the thing that lets a normal user pick a checkpoint that
is not loaded — ships dark and is turned on deliberately. Server-side the choice is made once per
request in `coverage-source.ts`, together with the audience for it (`coverageAudience`, the members
gate); the models index writes both `canGenerate` and `canGenerateNext` from the two columns, and the
picker's filter is built by `coverageFilter()` from the flag **and** the viewer's membership, with
both passed to the client so the hit list re-checks the same rule. `no-divergent-coverage-read` keeps
both halves single-sourced. Both fields, and the flag, go at the cutover.

**Money-path properties worth keeping true:**

- The boost is charged only at the price on the button: `boostWorkflow` re-prices first and
  refuses, charging nothing, if the price moved or nothing is left to boost.
- After the charge, a failed read reports the boost as done rather than as an error, so a retry
  cannot pay twice.
- A pre-boosted submit sends `downloadPriority` only when a whatIf shows something waiting to
  download.
- ETAs shown to users are approximate (`formatDownloadEta`) and never sooner than `ETA_FLOOR_SECONDS`
  — 2 minutes, in `download-eta.ts`. A wait that runs over reads as a broken promise where one that
  lands early does not; the cost is that the fastest boosts show no visible gain. The floor is
  display-only — the raw seconds in `preparation` are untouched — and the moderator page keeps exact
  figures. One rounding ladder (`etaBucket`) serves both formatters and every comparison, so
  `downloadSpeedup` can never print a multiple the two numbers beside it do not show.
- A boost is only offered when it buys time the user can **see**, on two rules that differ because
  their inputs do. The queue card (`isWorthBoosting` → `boostBuysVisibleTime`) also requires the boost
  to be faster: its plain ETA is live and its boosted one was measured when the workflow queued, so a
  download that has since sped up can otherwise quote a "boost" slower than the current wait. The
  pre-submit offer (`isBoostable`) takes both figures from one whatIf, so it refuses only what the
  rendered buckets have swallowed — charging for two identical printed numbers.
- A transfer's ETA is withheld until it has moved enough to be believed, and its boosted ETA with it
  (`isEtaSettled`, `download-preparation.ts`). Offering a paid boost while refusing to show the wait
  it shortens would be a charge with no benefit on screen.
- The mobile confirm's fee is added to the balance check before it runs, since the dialog is answered
  after the generation's own total was read.

**Timeouts — the site now sends none.** A generation step used to carry a `timeout` built by
`buildStepTimeout` (20 minutes, 40 for video, +1 per extra resource). A job waiting in the free lane
can wait far longer than that, and an expired step is not a slow generation, it is a dead one — so
`createWorkflowStepsFromGraph` stopped setting `timeout`, and the client cutoffs that mirrored it went
with it: the queue card's "This is taking longer than usual" alert at 5 minutes **and its promise that
we refund automatically by `createdAt + min(step timeout, 10 min)`** (`QueueItem`), the iterative
editor's 5-minute warning and 25-minute hard stop (`IterativeImageEditor`), the comics panel poll's
25-minute `Failed` cutoff (`comics.router.ts`) and its 3-minute modal timeout (`GenerateImageModal`).
Whatever bound remains is the orchestrator's own; the site still renders the `expired` workflow status
it produces, and promises nothing about when it arrives.

**App Blocks keeps its step timeouts** (`formatStepTimeout` / `stepTimeoutSeconds` in
`src/server/services/blocks/workflow.service.ts`) and was deliberately not touched. There the timeout
is the only deterministic per-job Buzz bound — worst-case Buzz is derived from it and reserved against
the per-user cap — so removing it would uncap spend, not just uncap waiting. It is per engine, and it
moves with `maxBuzz`.

---

## The orchestrator contract

Read `node_modules/@civitai/orchestration-client/dist/generated/types.gen.d.ts` rather than trusting
this section once it ages. The fleet-wide loaded list (`/v1/manager/resources/loaded`) is not in the client, so
`getLoadedResourceAirs` (`src/server/http/orchestrator/loaded-resources.ts`) calls it through the
orchestrator caller.

### Step preparation — what the card and the alert render

From beta.106, `WorkflowStep.preparation` is `WorkflowStepPreparationResource[] | null` — every
resource the step waits on, **gating resource first**, each with `sizeBytes`, `lane`,
`queuePosition` (null while transferring), `progress`, `bytesPerSecond`, `etaSeconds` and
`boostedEtaSeconds` (null once already `high`). The beta.105 summary-object shape is **not** read —
the orchestrator must be on beta.106 before this ships.

Raw data enters in three places — the server's step reader, the generation signal handler, and the
moderator page's load-progress signal — and each validates it against `preparationSchema`
(`src/shared/orchestrator/download-preparation.ts`). Anything else reads as nothing to download. The
summary (`DownloadPreparation`) is derived from the gating resource, and an empty list also reads as
nothing to download: a bare `[]` is truthy, and would put a download panel and a paid Boost on a step
with nothing to boost.

beta.106 also adds `WorkflowStep.warnings[]` (so far only `modelDeprecated`, with `retiresAt` and a
suggested `replacement`). Nothing reads it yet.

It arrives three ways: on the workflow list, on the status refresh, and on step webhook events. A
preparing step publishes every **10 seconds**, deduplicated at 1% progress.

🔴 **Those events can carry `status: unassigned`.** The signal handler applies their `preparation`
straight to the cached step and only refetches the workflow when the step's status also changed —
otherwise every progress webhook would cost one orchestrator read per waiting workflow.

### Resource availability

`GET /v2/resources/{air}` returns `ResourceInfo.availability`, a union on `status`:

| `status`      | Extra fields                                                                                 | Meaning                                   |
| ------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `available`   | `workers`                                                                                    | resident                                  |
| `loading`     | `progress`, `workers`, `startedAt`, `lastProgressAt`, `etaSeconds`, `lane`, `bytesPerSecond` | downloading now                           |
| `queued`      | `queuePosition`, `lane`, `etaSeconds`, `boostedEtaSeconds`                                   | waiting in a lane                         |
| `unavailable` | `queuePosition?`                                                                             | **nothing is pulling it** (from beta.105) |
| `unsupported` | —                                                                                            | the cluster cannot host it                |

🔴 **Two generations of the queued shape both parse.** Before beta.105 a queued resource was
`unavailable` with a `queuePosition`. `isQueuedAvailability` (beside `resourceAvailabilitySchema`) is
the one place that rule lives; four screens previously each decided it for themselves. A status this
build does not know becomes `unknown` — deliberately not folded into `unsupported`, because "the
cluster will never host this" and "we could not read the answer" need different support answers.
`ResourceLoadAvailability` carries one more state the orchestrator never sends: **`external`**, which
the site substitutes from `usageControl = 'ExternalGeneration'` before calling at all. It is not part
of `resourceAvailabilitySchema` — nothing parses it off the wire — and it renders as **No download
needed**.

### Queue listing — `GET /v2/resources?view=queue`

Cursor-paged `ResourceInfo[]`, merged across providers, de-duped by AIR and ranked server-side. **Do
not re-rank client-side.** The cursor is an integer offset over a list re-ranked from live state on
every request, so paging is unstable — show one page and poll it. Each item costs the orchestrator two
grain calls, so the site clamps `take` to 1..100, default 50 (`getResourceLoadQueueSchema`).

### Prices and who charges

The site never prices this. It submits with the **user's** orchestrator token and the orchestrator
derives from that bearer who owns the workflow, whose queue it joins and whose Buzz pays.

🔴 **A user-token submit that creates a workflow must call `assertWorkflowOwner`** — enforced by the
`no-unguarded-billable-submit` guard, whose exemptions are counted per file. A `whatif` submit creates
nothing and spends nothing, which is why the two whatIf calls in `orchestration-new.service.ts` are
exempt. The boost is an **update** to a workflow the token already owns, so the guard does not apply.

### Signals

Progress reaches the browser the same way generation does: workflow → signals service → client.
Load-progress callbacks target `/users/{userId}/signals/` — **never** a `model-version:<id>` group,
because the orchestrator posts its event body straight through and `workflowId` is
`<userId>-<timestamp>`, so a broadcast would name the payer. Pinned by a test asserting `/users/` and
not `/groups/`.

### Residency (a repo the site does not check out)

Per the orchestrator team (2026-09-04): the spine controllers check with each other before evicting and refuse to evict
anything less than 48h old unless another controller has it (`ClusterAwareEvictionPolicy.cs` in
`civitai-spine-controller`). `PinModelJob` is legacy — "don't even look at it." Nothing exposes _when_
a resource's window ends, so there is no countdown to build.

---

## Coverage, in one paragraph

Two rules live side by side in one view and a flag picks between them; everything below describes the
**staged** rule (`coveredNext`), which is what goes live when `generation-coverage-next` is turned on.
The live rule (`covered`) differs in exactly two places, both noted inline.

`CoveredCheckpoint` — the weekly auction's residency proxy — stops gating (it still gates the live
rule). `EcosystemCheckpoints`
stays (62 of 63 checkpoint defaults ride on it) and `GenerationBaseModel` stays as the base-model
gate. A checkpoint must carry a **SafeTensor** weight file; Diffusers remains fine for every other
type. File-less API models are covered and never loadable — "file-less" means _no loadable file_, not
_no file row_ — and because there is nothing to load, they are **ready**: the load indicators derive
that from `usageControl = 'ExternalGeneration'`, not from files, so an API model's label is what makes
it read as ready — which is why the 51 relabelled versions were worth relabelling. A model a moderator has taken down or archived (`Model.mode`) is **not covered for any
type**, which is how moderation blocks generation server-side rather than only greying out a button.
A community checkpoint on a `modelLocked` ecosystem is held to the **live**
rule — not in the view, which does not know about `modelLocked`, but in `isGenerationEligible`,
because the generation graph rewrites any foreign version id to the workflow default. Zero covered versions lack `RentCivit`, so refusing anything outside coverage inherits
the licence rule instead of restating it. The numbers, the audit and the readers list are in
[paid-model-loading-coverage.md](paid-model-loading-coverage.md).

---

## Which FILE loads, for a multi-precision version

The AIR names a version, not a file; the orchestrator resolves the bytes through
`GET /api/v1/model-versions/mini/<id>`, which serves `getGenerationFile`'s pick — current public
files, oldest id first, scored by `getPrimaryFile`. That scores each file on format (weight 100),
size (10), fp (1) and quantType (0.5) against the caller's preferences, defaulting to
`SafeTensor / pruned / fp16 / Q4_K_M`. That is the default; a user's pick on the generator card
overrides it (see **The user's pick** below).

A version published at several precisions — bf16, fp8, int8, int4 — **ties on every one of those**:
same format, same type, no `size`, and no `fp` matches `fp16`, so each file scores identically and
the winner fell to whichever row Postgres returned first. Two versions of the same model therefore
went out on different precisions with nothing choosing: 3171380 served int8, 3248918 served fp8.
520 versions site-wide were decided this way (measured 2026-09-29).

An exact tie is now settled by an explicit serving order, **fp8 first**
(`fpServingPreference` in `model-helpers.ts`): fp8 → fp8_scaled → fp8_mixed → int8 → bf16 → fp16 →
fp32 → mxfp8 → nvfp4 → nf4 → int4. fp8 and int8 lead because they are roughly half the bytes of the
16-bit build, so the load is cheaper and quicker, and int8 is the build the orchestrator hosts for
models offered in both (MOSS, Qwen 2.1).

A file carrying no `fp` at all never reaches the tie-break: with the default `fp16` preference an
untagged file takes no penalty while every tagged build that is not fp16 takes −1, so the untagged
one outscores them and is served. The tie-break only orders files that already score equally, and
among those an unranked precision sorts last. When neither file states an `fp` the order is the input
order — which is why `/api/v1/model-versions/mini/[id]` now `ORDER BY mf.id`: its `requestedFile`
runs the bare `getPrimaryFile` over the unfiltered files and that pick decides the epoch branch.
`getGenerationFile` sorts its pool by id itself, so every other reader is already deterministic.

Two properties worth keeping:

- It applies **only to a tie**, so an explicit `format`/`size`/`fp` preference still decides —
  a user whose `filePreferences.fp` is `bf16` gets bf16.
- It is **not** `fpQualityRank`, the fidelity order the model sidebar sorts variants by — and not
  its reverse either: fp8 leads on serving cost while fp32 leads on fidelity, but int4/nf4/nvfp4
  sort last in both. Two different questions over the same vocabulary.
- It **never crosses `ModelFile.type`**. `Model`, `Pruned Model`, `Diffusion Model` and `UNet` all
  score +1000, so a tie can span them, and `fileTypeUrnMap` gives them different AIR type segments —
  choosing across them would move the AIR string the orchestrator caches by. 10 prod versions have
  such a spread (measured 2026-09-29), so the tie-break is scoped to one type and needs no cache bust.

### The user's pick

That serving order is only the default. When a checkpoint version has two or more files the generator
may load, and the user may pick, its card in the generator shows a **File** picker, and the queue card
names the file each run loaded while that file is still one of the version's choices.

- **Which files are choices** — `getGenerationFileChoices` (`src/server/utils/resource-air.ts`):
  Checkpoints only (a smaller file of a LoRA would drop its `additionalResourceCharge`); the default
  plus every other current, **Public** file of the default's `ModelFile.type` that
  `isLoadableWeightFile` accepts (scanned, SafeTensor, no failed scan). Public with no fallback,
  because the orchestrator reads the mini endpoint with no user. Same type, so a pick never changes the
  AIR's type segment.
- **Where a pick can apply** — `versionIdsInStepInputs` (`src/server/services/orchestrator/step-input-versions.ts`):
  wherever a step input in the orchestrator's whatIf reply names the resource's version.
  Assumed: the orchestrator uses every AIR a step input names; one it ignored would be its bug.
  Many engines take no checkpoint though their versions carry weight files (Ideogram, YuE2, LTXV2 and
  MiniMax H3's hosted versions among them): their inputs carry no checkpoint AIR, so a picked file
  would have nowhere to go.
  The quote returns `resources`, each requested version with whether the generation `used` it, and
  `ResourceSelectInput` shows the File picker only once the latest settled quote says its resource
  is used. Handlers whose `model` names a build (Boogu, Ernie, Krea 2, Lens, LTXV, MOSS,
  Qwen 2.1) still send the checkpoint's AIR as `diffusionModel`, picked file or not, so the
  weights that run are always the selected version's. When that checkpoint's file is not loaded on
  any worker, the job waits for its download, whereas sending no `diffusionModel` would have run the
  build's own copy at once.
  The price can depend on the picked file's precision (MOSS, Krea 2 Turbo), so the quote is
  requested with the pick.
- **Who may pick** — `canPickGenerationFile` (`src/server/services/generation/coverage-source.ts`):
  the version must be covered for the user, and once the coverage expansion is on, a non-member gets a
  picker only on a live-covered checkpoint. Picking starts that file's own download, which the members
  gate keeps for members.
- **The AIR** — only a non-default pick is pinned (`@v+<fileId>`), so picking the default sends the
  same AIR as no pick. Since 2026-12-18 the orchestrator resolves `@v` and `@v+<defaultFileId>` to
  one resource (a stale cache entry can still split them until it is invalidated). It plans to make the
  pinned form canonical, with `@v` resolving to `@v+<defaultFileId>`: the AIR sent stays correct
  after that, but the webhook and the sync job would then need to read `@v+<defaultFileId>` as the
  version itself (`unpinnedVersionIdFromAir`).
- **A pick that is no longer a choice** is cleared by the form once the version's choices load, and
  refused by whatIf and submit alike with one message — never replaced by the default, because the
  quote the user saw named the file they picked. A pick on a checkpoint the job does not load is
  cleared by the form once the quote says so.
  When the picked file is not resident, whatIf's `preparation` lists the AIR it would download, which
  shows whether the pin was taken.
- **Residency** — a picked file has its own residency cache, keyed by file id (`getResidency` in
  `resource-residency.service.ts`), answered only for files that are one of their version's choices.
  The card badge and submit's download estimate read that cache; the queue's download poll asks about
  the same file uncached (`live`). The webhook and the sync job read pinned AIRs as saying nothing
  about the version's own `generatorLoaded` (`unpinnedVersionIdFromAir`).
- **Price** — the orchestrator prices the pinned file; the generator's cost re-quotes after a pick.

The creator cannot set a version's default file; that was not built.

---

## Pre-deploy checklist

Everything here is the deploying engineer's, before this branch merges.

- [ ] **Confirm the production orchestrator is on beta.107.** Two things need it and they fail
      differently: beta.106's resource-list `preparation` (an older orchestrator's summary object
      reads as nothing to download — no panel, no Boost, anywhere), and beta.107's
      `rateLimitBytesPerSecond` (absent on beta.106, so every lane silently shows no speed while
      everything else works).
      _Closes when:_ a preparing step's `preparation` from the production orchestrator is an array
      **and** its entries carry `rateLimitBytesPerSecond`.
- [ ] **`pnpm run typecheck`, `pnpm run lint`, `pnpm run prettier:write`, and the full
      `pnpm run test:unit:run` once.** Targeted suites are not a substitute for the last one.
- [ ] **Run `comment-review` over the diff and `docs-drift-review` over the commits.** The two lanes
      with no automated gate.
- [ ] **Manual pass in a browser.** The load indicators on the model page and in the generator have
      had one — a review of the preview on 2026-09-22, which is where the "Not loaded" wording came from.
      Still unexercised: the queue card's download panel with its per-model rows and Boost button
      (including in the narrow sidebar layout), the lanes explainer, the pre-submit alert and Boost
      switch in **both** generator forms, compared against the mockup, the picker's marks and its
      **Loaded only** filter, and — **on a narrow viewport** — that the alert is hidden, that
      `DownloadBoostConfirm` appears on Generate, and that dismissing it sends nothing rather than
      submitting unboosted.
- [ ] **Boost a real queued workflow end to end.**
      _Closes when:_ the workflow reports `downloadPriority: "high"` and `cost.fixed.downloadPriority`
      was charged.
- [ ] **Tell checkpoint bidders on the auctions page what winning buys now.** Coverage no longer
      gates on `CoveredCheckpoint`, so a win stops unlocking generation; the page should say that a
      winning checkpoint gets the orchestrator's highest download priority instead. The mini endpoint
      (`/api/v1/model-versions/mini/[id]`) reports a winner as `isPromoted`; the orchestrator has to
      act on it before the copy ships.
      _Closes when:_ the auctions page states it for checkpoint auctions **and** a winning
      checkpoint's download is observed in the high lane.
- [ ] **Decide whether any of this ships behind a flag.** `resourceLoad` gates the moderator tool
      only: the queue-card panel, both generators' boost offers, the mobile confirm and every load
      indicator go live to everyone on deploy, so the only rollback is a revert.
      _Closes when:_ a flag gates them, or a product decision rules that it ships unflagged and that ruling is
      recorded here.
- [ ] **Confirm the models index's filterable attributes — the settings write already ran.**
      `versions.generatorLoaded`, `canGenerateNext` and `versions.canGenerateNext` went to production
      on 2026-09-23 alongside `versions.pricing`
      (`/api/admin/temp/apply-models-index-filterable-attributes`;
      [generator-pricing-filters.md](generator-pricing-filters.md), "Deploy 1"), so do not budget the
      queue again unless the index has since been reset or rolled back — `modelsFilterableAttributes`
      is inert on a live index until that endpoint runs, reindexing alone does not do it, and
      Meilisearch rejects a search filtering on an attribute it has not been told about. With
      `generation-coverage-next` off the picker filters on `canGenerate`, so the deploy is safe either
      way; **turning the flag on without the attributes empties the modal entirely**, and
      `versions.generatorLoaded` gates the **Loaded only** filter the same way.
      _Closes when:_ the models index reports all three among its filterable attributes, and with the
      flag on the picker returns results both with and without **Loaded only**.
- [ ] **Check the preview environment before reading anything into it.** The indicators need main's
      `generatorLoaded` migration applied to the database preview points at, and
      `sync-generator-loaded-resources` on for it; without either, the Create badge reads "Not
      loaded" and the version strip and the picker mark nothing — on every version **except**
      `ExternalGeneration` ones, whose readiness comes from `usageControl` and needs neither.
      _Closes when:_ a version known to be resident shows the loaded mark on its model page in
      preview.
- [x] **`20260909180000_generation_coverage_next_safetensor_checkpoints` — superseded, do NOT apply
      again.** Amended in place 2026-09-11 with a top-level `AND m.mode IS NULL` after it had already
      been applied, so it needed applying again. **Done 2026-09-11**; verified: covered rows 931,496,
      covered checkpoints 31,486, covered rows whose model carries a `mode` **0**. Its body still
      carries the `CoveredCheckpoint` disjunct that `20260922190000` removed — re-running it would
      undo the narrowing production has.
- [x] **Apply `20260922190000_generation_coverage_next_drop_covered_checkpoint`.** Came from `main`;
      redefines `GenerationCoverageNext` without `CoveredCheckpoint`, so the weekly auction's residency
      list no longer excuses a checkpoint from the SafeTensor requirement (product decision, 2026-09-22). It
      reproduces the top-level `m.mode IS NULL`, so it **supersedes `20260909180000` — apply this
      file, never that one** (why, and the measured delta:
      [paid-model-loading-coverage.md](paid-model-loading-coverage.md), the migration-history block at
      the top). **Done 2026-09-22**, on production.
- [ ] **Apply `20260923140000_generation_coverage_two_rules_one_view`, with its three follow-up
      steps.** It replaces `GenerationCoverage` with one view carrying `covered` + `coveredNext`, and
      it **narrows `covered` the moment it runs**: `m.mode IS NULL` now guards the live rule, so 1,801
      versions of `Archived`/`TakenDown` models (measured on the replica 2026-09-23) lose coverage.
      Coverage is cached, so follow the steps in the migration header — capture the affected ids
      first, purge `packed:generation:resource-data-*` and `packed:caches:data-for-model*` **by key**,
      then re-queue those models into the models index. Both cache key versions were bumped ahead of
      this migration (`…data-for-model-2`, and `…resource-data-5` since `generatorLoaded` joined the
      resource-data row), so entries written by an earlier build are not read either way.
      _Closes when:_ `SELECT count(*) FROM "GenerationCoverage" gc JOIN "Model" m ON m.id = gc."modelId"
WHERE m.mode IS NOT NULL AND gc.covered` returns 0, and the affected models are back in the index.
- [ ] **Confirm `generation-coverage-next` exists in Flipt and is OFF.** It is boolean-only and
      global. An unknown key evaluates false, which is the same answer as "off" — so verify the key is
      present rather than inferring it from the site behaving as expected.
      _Closes when:_ the flag is listed in Flipt with its default off.
- [x] **Create `generation-loading-open-to-all` in Flipt, OFF, before `generation-coverage-next` goes
      on.** Done at the 2026-09-25 release. `generation-coverage-next` was ALREADY on, so the gate was
      live at the deploy rather than dark — the ordering this item assumed did not happen. Ramp
      semantics: [paid-model-loading-members-gate.md](paid-model-loading-members-gate.md).
- [x] **`pnpm run db:check-generated`** after `GenerationCoverage` gained `coveredNext` — passes; the
      generated change is the new column on the Kysely type and the model list.

⚠️ Migrations here are **applied by hand** (psql/retool). This repo never runs `prisma migrate deploy`.

## Post-deploy checklist

- [ ] **Re-queue the models a locked ecosystem's community checkpoints belong to — after this
      deploys, not before.** A re-index on the previous build writes the old answer back, because the
      index writer computes `canGenerateNext` through the deployed `isGenerationEligible`. That helper
      now holds those checkpoints to the live rule, so 738 of them (measured on the replica
      2026-09-29; 8 already loaded) stop reading generatable. No migration and no cache purge — the
      rule is in code and the view is unchanged — but the index **stores** the answer, so search keeps
      offering them until those models are rebuilt. The full re-queue below covers it if that runs
      first. Why, and the per-base-model table:
      [paid-model-loading-coverage.md](paid-model-loading-coverage.md), "Model-locked ecosystems".
      MiniMax H3 was unlocked after that measurement (2026-11): its stored answer is now stale-false,
      so the same re-queue must include it, and the closing check excludes it.
      _Closes when:_ a search filtered to generatable returns no community checkpoint on a locked base
      model.
- [ ] **Re-queue EVERY model before turning `generation-coverage-next` on** — not only the ~12,900
      that change answer. `canGenerateNext` exists only on documents written since `db635a3a45`, and a
      Meilisearch filter matches nothing on a document missing the attribute, so once the picker gates
      on it every un-rebuilt document is invisible. The ~12,900 figure is how many models _change
      answer_, not how many need re-queueing. Both fields go at the cutover, when `canGenerate`
      answers this on its own.
      _Closes when:_ with the flag on, the picker returns a full first page, and a newly covered
      checkpoint (e.g. version 1413133) reports `canGenerateNext: true` in the models index.
- [ ] **Re-queue the `ExternalGeneration` models so the indexed field carries readiness.**
      `versions.generatorLoaded` now means _ready_ (the column **or** `ExternalGeneration`), but
      documents written by the previous build still hold the raw column, so **Loaded only** keeps
      dropping API models — the ones that need no download at all — until each is rewritten. The
      attribute is already filterable, so this is a re-queue only, no settings write. The full
      pre-flag re-queue above covers it if that runs first.
      _Closes when:_ a known `ExternalGeneration` version reports `versions.generatorLoaded: true` in
      the models index, and survives the picker's **Loaded only** filter.
- [ ] **Drop `GenerationCoverageNext`.** It is left in place only so pods on the previous build keep
      working, and no code in this repo references it after this change. It is frozen at its
      `20260922190000` definition, so every day it survives it drifts further from the live view —
      anyone querying it gets an answer the site does not give.
      _Closes when:_ `DROP VIEW "GenerationCoverageNext"` has run in production and
      `grep -rn GenerationCoverageNext` over the repo returns nothing but history.
- [ ] **Bring `event-engine-common` onto the staged rule.** Its model feed (`feeds/models.feed.ts`)
      and model-data cache (`caches/modelData.cache.ts`) select `gc.covered` from `GenerationCoverage`
      in raw SQL, in a separate repo. That keeps working unchanged — the column still exists and still
      answers the live rule — so nothing breaks on deploy; but when `generation-coverage-next` goes
      on, its two surfaces keep answering under the old rule. Point both at `coveredNext`, or give
      that repo the same flag read.
      _Closes when:_ both files select `coveredNext`, or the flag is retired and `covered` is the only
      column left.
- [ ] **Watch the first real boosts.** The orchestrator's price is unconfirmed at volume: check that
      `cost.fixed.downloadPriority` matches what users were quoted, and that refusals ("price
      changed", "nothing left to boost") are rare rather than routine.
- [ ] **Watch the eviction metric** (C13 surfaced it; nothing looks at it). It is the only instrument
      for the starvation concern — a pile of queued small checkpoints starving popular ones.
      _Closes when:_ it is on a dashboard someone named is watching.
- [ ] **Watch `getResidency`** — its 120/min rate limit and its cache hit ratio. The model page and
      the picker read page/index readiness instead, so what is left on it is the generator's marks and
      the picker card's **Generation** row — minus `ExternalGeneration` versions, which short-circuit before the
      orchestrator call.
- [ ] **Keep `sync-generator-loaded-resources` on.** Every column-backed indicator is only as fresh
      as that job: with the flag off the column freezes at its last value, so the marks keep stating
      a residency nobody is maintaining.
      _Closes when:_ the flag is on in production and the job's `flippedIn`/`flippedOut` counts are
      non-zero across a day.
- [x] **Set `usageControl = 'ExternalGeneration'` on the mislabelled API versions. Done.** Verified by
      query against the prod replica 2026-09-23: **51** file-less `EcosystemCheckpoints` versions now
      carry `ExternalGeneration` — the 15 already flagged plus the 36 — and every model named in
      [the 36](paid-model-loading-coverage.md#the-36-mislabelled-api-models) is relabelled, Nano Banana
      included. That is what makes readiness answer **No download needed** for them, since it keys on
      `usageControl`.
- [x] **The five API versions still labelled `Generation` stay that way** (decided 2026-09-23):
      `FLUX / Pro (Legacy)`, the three `Veo 3`s and `Grok Imagine / v2.0` are not supported in the
      generator. That is consistent with coverage — none has an `EcosystemCheckpoints` row or weights,
      so no branch of the view reaches them and nothing offers them. Relabelling would have _added_
      coverage (the external branch needs only Published and not-POI), which is the opposite of a fix.
- [ ] **Look at the widened pool consumers** — daily-challenge model selection, App Blocks' workflow
      service, and the model-list filters in `model.service.ts` and `caches.ts`.
- [ ] **Delete `getCheckpointGenerationCoverage`** (zero callers) and decide whether
      `handle-auctions.ts` keeps writing `CoveredCheckpoint` rows. Coverage no longer reads them, but
      `/api/v1/model-versions/mini/[id]` derives `isPromoted` from them, so retiring the writes
      retires that field too.
      _Closes when:_ the function is deleted and the auction's writes are kept or retired together
      with `isPromoted`.

---

## Open, with owners

| #   | Question                                                                                                                                                                                                                                                                                                                                                                                                                                   | Owner                  | Closes when                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| C2  | **Pricing.** `PrepareResourceHandler.CalculateCost` returns a hardcoded zero, so the explicit load quotes 0. The boost has its own fee and is unaffected.                                                                                                                                                                                                                                                                                  | orchestrator           | a prepare returns a non-zero cost                                                                                                                |
| —   | **The boost price itself** — whether it scales with size, is cheaper for members, or applies to LoRAs. The UI reads `cost.fixed.downloadPriority` and computes nothing, so a change needs no site work.                                                                                                                                                                                                                                    | orchestrator / product | the numbers are set                                                                                                                              |
| —   | **The unboosted ETA.** A whatIf priced at `high` reports the high-lane ETA, so one request may not say how long the user waits _without_ boosting. The generator sidesteps it by pricing at the user's own lane.                                                                                                                                                                                                                           | orchestrator           | confirmed either way                                                                                                                             |
| —   | **Price shown ≠ price charged, structurally.** The charging `PUT` takes no expected price; we re-price immediately before charging and refuse on a mismatch. An expected-price field on the orchestrator would close the window properly.                                                                                                                                                                                                  | orchestrator           | such a field exists, or we accept the re-price                                                                                                   |
| —   | **Does an unbounded generation still refund?** The site sends no step `timeout` and the queue card no longer promises an automatic refund. Whether the orchestrator expires a job on its own, after how long, and whether it refunds undelivered images, is unverified — and support has no line to give a user whose job sits in the free lane.                                                                                           | orchestrator           | the orchestrator team states its own expiry and refund behaviour with no step `timeout` set, and it is written into the timeouts paragraph above |
| K3  | **Does the orchestrator refund a failed prepare?** Never exercised, because no prepare has ever been charged. Matters for the moderator tool, not the boost.                                                                                                                                                                                                                                                                               | orchestrator           | the orchestrator team answers                                                                                                                    |
| 2.5 | **Settled: the rate-limit numbers are exact.** The shared `rateLimit()` comparison used to let 3/6/10 permit 4/7/11; it now admits exactly the limit, so 3/6/10 mean what they say.                                                                                                                                                                                                                                                        | —                      | closed by the usage-limits 429 change                                                                                                            |
| 2.6 | **17 base models claimed generation support in the catalogue's generation rows with no `GenerationBaseModel` row**, and 5 rows existed the catalogue did not declare. Nothing detects the disagreement. Predates this feature.                                                                                                                                                                                                             | unowned                | rows added, the catalogue corrected, a guard pins them, or `GenerationBaseModel` is derived from the catalogue (catalogue plan step 8)           |
| 2.7 | **Diffusers checkpoints lose coverage** (174 of the 2,242) because the loader serves SafeTensor only. Accept as a loader constraint, or teach the loader Diffusers?                                                                                                                                                                                                                                                                        | product                | product answers, or it ships narrowed                                                                                                            |
| —   | **Load state in search** was deferred, and the coverage widening is the surface that deferral collides with. The data exists: the index carries `versions.generatorLoaded` (readiness: the column, written by `/api/webhooks/resource-availability` as the orchestrator reports each change with `sync-generator-loaded-resources` as a 15-minute backstop, **or** an `ExternalGeneration` version); what is left is the display decision. | product                | a decision                                                                                                                                       |
| —   | **The `covered` field in `/api/v1/model-versions/mini/[id]` changed meaning** for third-party consumers, unannounced.                                                                                                                                                                                                                                                                                                                      | site team              | announced, or judged not worth it                                                                                                                |
| C11 | **Retire auctions.** Paid loading replaces the cluster-residency half; the featuring half needs rehoming, and that needs the auctions-retirement decision first. ~89 files.                                                                                                                                                                                                                                                                | unscoped               | the auctions-retirement decision is made                                                                                                         |
| —   | **Phase A ratifications:** the fifth `unknown` state, `estimate` returning `{ cost, priced }`, and `currencies: getAllowedAccountTypes(...)` deciding which Buzz account pays. All live, all cheap to reverse now.                                                                                                                                                                                                                         | site team              | "fine", or name the one to change                                                                                                                |

---

## Decided — do not relitigate

### The model

All of it is in [How it works](#how-it-works), and all of it is decided — none of those bullets is
open, except _who_ may start a download, which the members gate reopened deliberately
([paid-model-loading-members-gate.md](paid-model-loading-members-gate.md)). The one thing not stated
there: **one paid lane, so a boost is never outbid.**

### Coverage

The rules are in [Coverage, in one paragraph](#coverage-in-one-paragraph) and every one is decided.
Three that are not stated there: loading is for checkpoints (size is why the loader exists); only base
models in `GenerationBaseModel` are loadable; and coverage means _allowed to generate_, while residency
is the orchestrator's axis.

### Surfaces and delivery

- Load state from page and index data (readiness: `ModelVersion.generatorLoaded`, or `usageControl` for
  an external one) — the version strip, the Create badge, the picker's results — renders for signed-out
  visitors. The live `getResidency`
  reads behind it are signed-in. The queue listing and the uncapped `getState` are behind the
  `resourceLoad` flag and serve the moderator tool alone — the public `/generate/downloads` page was
  built and removed on this branch (2026-09-16).
- Progress signals go to the buyer's own channel, never a model-version group.
- A browser keeps what it is _watching_ in `localStorage`, drained on every page load, with a 48h
  ceiling so every item can leave. The durable record of a purchase is the orchestrator's — workflows
  tagged `resource-load`, queried with the buyer's token.
- Bystanders get told when a load is ready, not live progress. Real notifications are Phase 2.
- Rate limits are site-side only; the orchestrator accepts unlimited prepares from a user token.
- The explicit purchase path stays as a moderator tool (2026-09-11).
- `PinModelJob` is legacy and not part of this feature.

## Not being built

- A queue ranking algorithm — the orchestrator merges, de-dupes and ranks.
- A size→price table — the orchestrator prices; the UI reads `whatif`.
- A residency countdown — nothing reports when a window ends.
- A C4-style webhook — closed 2026-09-08; reopens only if Phase 2 notifications need a server-side
  moment.
- Load state on the site's search pages, for now — the index carries `versions.generatorLoaded`
  (readiness, not residency — see **Load indicators**), and the generation resource picker is its only
  reader.
- Any promise about _arrival_ time. Bandwidth into the DC was ~10 KB/s at the 2026-08-18 call, and
  `PrepareResourceJob` gives up at 24h.
