// ─────────────────────────────────────────────────────────────────────────────
// Step OUTPUT extraction primitives — a LEAF module, imported by both the
// registry (`./index`) and every entry (`./<name>.step`).
//
// 🔴 WHY THIS IS NOT IN `./index`. `index.ts` imports each entry to build the
// registry object, so an entry importing a VALUE back out of `index.ts` is a
// runtime import cycle. The existing `import type { BlockStep } from './index'`
// is fine — types erase — but `mediaFromBlobs` is a real function, and a cycle
// whose safety rests on function-declaration hoisting is one transpiler setting
// away from a `undefined is not a function` on a read path. A leaf module has no
// cycle to reason about.
// ─────────────────────────────────────────────────────────────────────────────

// Another leaf (no imports of its own), so this module stays one.
import { stripPlainUrlFields } from '~/server/services/blocks/steps/plain-url-fields';

/**
 * One piece of output media a registered step produced.
 *
 * Serves BOTH `workflow.service` extractors from one call, which is what makes
 * "register a step" and "its result is retrievable" the same action:
 * `snapshotFromWorkflow` reads `url`, `projectAppWorkflow` reads all four.
 *
 * `nsfwLevel` is the RAW orchestrator content-rating string (`'pg13'`, `'na'`,
 * …), NOT the numeric civitai browsing-level bitflag. Mapping it is the
 * projection's job and stays in exactly one place
 * (`nsfwLevelFromContentRating`) — a registry entry must not be able to invent
 * its own mapping.
 *
 * 🔴 `url` IS A BARE STRING AND NOTHING VALIDATES IT AS A URL. It reaches
 * `snapshot.imageUrls` and `AppWorkflow.images[].url` unfiltered, and NEITHER of
 * those passes through `attachModeratedStepTextOutputs` — so anything an entry
 * puts here is published unscanned. That is why the registry forbids a
 * text-posture entry from declaring `extractOutput` at all
 * (`TextOutputSurface`, registry clause 8-ii, and the posture gate on both
 * `workflow.service` extractors) rather than trying to police the string.
 */
export type StepOutputMedia = {
  url: string;
  width: number | null;
  height: number | null;
  nsfwLevel: string | null;
};

/** The orchestrator blob shape every media-producing step output shares. */
export type OrchestratorBlobLike = {
  url?: string | null;
  available?: boolean;
  width?: number | null;
  height?: number | null;
  nsfwLevel?: string | null;
  blockedReason?: string | null;
};

/**
 * Blobs → `StepOutputMedia[]`, applying the availability, block and non-empty-url filter.
 *
 * 🔴 EXPORTED SO EVERY ENTRY USES ONE COPY OF THE FILTER. The rule — "only blobs
 * that are `available`, not blocked, with a non-null url are surfaced; pending/blocked ones
 * are dropped rather than handing the block dead links" — is the same rule the
 * two `workflow.service` extractors already applied inline. A per-entry
 * reimplementation is how one copy gets a fix and the others don't.
 *
 * Tolerates a single blob, a list, or absent: `convertImage` returns
 * `{ blob }` (SINGULAR), `customComfy` returns `{ blobs }`.
 */
export function mediaFromBlobs(
  blobs:
    | OrchestratorBlobLike
    | readonly (OrchestratorBlobLike | null | undefined)[]
    | null
    | undefined
): StepOutputMedia[] {
  return mediaSlotsFromBlobs(blobs)
    .filter((slot) => slot.blockedReason === null)
    .map(({ url, width, height, nsfwLevel }) => ({ url, width, height, nsfwLevel }));
}

/**
 * One output POSITION of a step, as the App Blocks producers classify it: a surfaceable
 * blob ({@link StepOutputMedia} plus its blob `type` / `format`), OR a BLOCKED blob,
 * which keeps its position (`blockedReason` set; its `url` — `''` when it has none —
 * is never handed to a block). A pending blob (not available, not blocked) has no
 * position yet and is not listed.
 */
export type StepOutputSlot = StepOutputMedia & {
  type: string | null;
  format: string | null;
  blockedReason: string | null;
  /** No rating will EVER arrive for this output (see `classifyBlockOutput`). */
  neverRated?: true;
};

/** {@link mediaFromBlobs}, with BLOCKED blobs kept in position — see {@link StepOutputSlot}. */
export function mediaSlotsFromBlobs(
  blobs:
    | OrchestratorBlobLike
    | readonly (OrchestratorBlobLike | null | undefined)[]
    | null
    | undefined
): StepOutputSlot[] {
  const list: readonly (OrchestratorBlobLike | null | undefined)[] =
    blobs == null ? [] : Array.isArray(blobs) ? blobs : [blobs as OrchestratorBlobLike];
  const slots: StepOutputSlot[] = [];
  for (const blob of list) {
    if (!blob) continue;
    const blocked = isBlockedBlob(blob);
    if (!blocked && !isSurfaceableBlob(blob)) continue;
    const typed = blob as OrchestratorBlobLike & { type?: unknown; format?: unknown };
    slots.push({
      url: typeof blob.url === 'string' ? blob.url : '',
      width: typeof blob.width === 'number' ? blob.width : null,
      height: typeof blob.height === 'number' ? blob.height : null,
      nsfwLevel: typeof blob.nsfwLevel === 'string' ? blob.nsfwLevel : null,
      type: orchestratorBlobType(blob),
      format: typeof typed.format === 'string' ? typed.format : null,
      blockedReason: blocked ? (blob.blockedReason as string) : null,
    });
  }
  return slots;
}

/**
 * A blob's media type — the one place it is read: its own `type`, else `'model3d'` when it
 * carries a `format`, else `'video'` when it carries a numeric `duration` and a `width` or
 * `height`, else null.
 *
 * 🔴 THE ORCHESTRATOR OMITS `type` ON A BLOB DECLARED AS ITS SUBTYPE. Measured on a live
 * `polyGen` output: `model` and `fbxModel` carry `format`, `id`, `available`, `url`,
 * `urlExpiresAt` and `jobId`, and no `type`, so reading `type` alone typed every paid mesh as
 * nothing: held as an unrated image, never labelled in `model3dOutputs`. The on-site
 * formatter never reads it either; it stamps `model3d` by the `polyGen` output key
 * (`orchestration-new.service`). Here it is read off the schema instead: of the
 * `@civitai/orchestration-client` blob types (every type with `available`) only
 * `Model3dBlob` declares `format`, so a blob carrying one is a mesh. A `type` that is
 * present always wins.
 */
export function orchestratorBlobType(blob: unknown): string | null {
  if (blob === null || typeof blob !== 'object') return null;
  const { type, format, duration, width, height } = blob as {
    type?: unknown;
    format?: unknown;
    duration?: unknown;
    width?: unknown;
    height?: unknown;
  };
  if (typeof type === 'string') return type;
  if (typeof format === 'string' && format.length > 0) return MODEL3D_BLOB_TYPE;
  // Likewise `duration`, declared by `VideoBlob` and `AudioBlob`; of those two only `VideoBlob`
  // declares `width` / `height`, so a typeless blob needs one of them too. Audio in an MP4 or WebM
  // container passes publish's video sniff, so it must not be typed 'video' here.
  const hasSize = typeof width === 'number' || typeof height === 'number';
  return typeof duration === 'number' && hasSize ? 'video' : null;
}

/** A surfaceable entry as an output position (no blob type known — a registry entry's). */
export function slotFromMedia(media: StepOutputMedia): StepOutputSlot {
  return { ...media, type: null, format: null, blockedReason: null };
}

/**
 * THE availability + non-empty-url predicate `mediaFromBlobs` applies — the one
 * place it is spelled. A blob failing it is pending, withheld or blocked by the
 * orchestrator (`available: false`, often with no url), never surfaced.
 */
function isSurfaceableBlob(
  blob: OrchestratorBlobLike | null | undefined
): blob is OrchestratorBlobLike & { url: string } {
  return !!blob && !!blob.available && typeof blob.url === 'string' && blob.url.length > 0;
}

/**
 * 🔴 Checked apart from `available`: a videoGen output reports `available: true`
 * even when the orchestrator has blocked it.
 */
export function isBlockedBlob(blob: OrchestratorBlobLike) {
  const reason = blob.blockedReason;
  return typeof reason === 'string' && reason.length > 0 && reason.toLowerCase() !== 'none';
}

/** Deep enough for every native, registered and pass-through output shape. */
const SURFACEABLE_PROBE_DEPTH = 8;

/**
 * A copy of a step `output` in which every blob-SHAPED object
 * (`isOrchestratorBlobLike`) is made to pass `isSurfaceableBlob` — `available`,
 * with a url (a placeholder when it had none). Nothing else changes.
 *
 * It exists to ask ONE question with the step's own extractor and no second
 * copy of its key logic: "did this step's EXPECTED output location hold blobs
 * that were all withheld, or no blobs at all?" Run the extractor on this copy:
 * media found means the blobs were there but not surfaceable; none found means
 * the location the extractor reads was empty — the #8132 shape, where a `comfy`
 * step's blobs sat under a key the extractor did not read.
 *
 * 🔴 PROBE ONLY. The placeholder url is not a real url; nothing derived from
 * this copy may ever reach a snapshot, a projection or a log.
 */
export function withEveryBlobSurfaceable(output: unknown, depth = 0): unknown {
  if (output === null || typeof output !== 'object') return output;
  if (isOrchestratorBlobLike(output)) {
    const blob = output as OrchestratorBlobLike;
    return {
      ...blob,
      available: true,
      blockedReason: null,
      url: typeof blob.url === 'string' && blob.url.length > 0 ? blob.url : 'probe:withheld',
    };
  }
  if (depth >= SURFACEABLE_PROBE_DEPTH) return output;
  if (Array.isArray(output)) return output.map((v) => withEveryBlobSurfaceable(v, depth + 1));
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(output as Record<string, unknown>)) {
    copy[key] = withEveryBlobSurfaceable(value, depth + 1);
  }
  return copy;
}

/**
 * True when `value` has the orchestrator `Blob` SHAPE.
 *
 * A SHAPE test, not a key-name list and not a "does this string look like a
 * url?" sniff. The first draft of this module enumerated four key names
 * (`blob`/`blobs`/`image`/`images`); measured against the live spec on
 * 2026-09-17 those covered 4 of the 18 property names that carry a blob across
 * the step types this bridge admits, so `video`, `audioBlob`, `svg`, `frames`,
 * `tempBlobs`, `draftCache`, `additionalVideos` and seven on `polyGen` alone
 * would each have ridden out as a raw url inside the forwarded output.
 *
 * 🔴 KEYED ON `available` PLUS AN IDENTITY FIELD, NOT ON `available` PLUS `url`.
 * `Blob.available` and `Blob.id` are REQUIRED upstream; `url` is
 * `url?: null | string` — which is the whole premise the array rule below rests
 * on. Requiring `url` meant a BLOCKED blob, whose `url` key is simply absent,
 * failed the test and was forwarded whole: no url escaped (there is none), but
 * its `blockedReason` and raw orchestrator `nsfwLevel` did, and the module's own
 * "a blob that the filter DROPPED cannot ride out through `rest`" claim was
 * false. Measured.
 *
 * It still cannot strip prose: a string is not an object with an `available`
 * field.
 */
function isOrchestratorBlobLike(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return 'available' in v && ('url' in v || 'id' in v);
}

/**
 * How deep the walk below descends before it stops looking.
 *
 * 🔴 NOT 1, AND THE REASON IS A MEASUREMENT. A depth-1 walk was shipped and then
 * measured against the live spec: of the 50 step types, three carry blobs deeper
 * than the top level, and two of them are ALLOWED on this arm.
 * `polyGen.basicAnimations` is a plain object holding SIX `Model3DBlob`s
 * (walking/running × three model formats) and `training.epochs[]` carries
 * `model` plus a `samples[]` of images/videos/audio. Every one of those urls was
 * forwarded raw — reachable by the app, invisible to both the publish path and
 * the per-viewer gated read.
 *
 * 🔴 PAST THE CAP THE SUBTREE IS DROPPED, NOT FORWARDED. The catalog's deepest
 * strip is 4 (`training.epochs` → an epoch → `samples` → its members), but the
 * app controls nesting through `merge`, so a forwarded subtree past the cap would
 * carry unwalked blobs raw. A legitimate output that reaches the cap loses that
 * subtree instead, and `civitai_app_block_output_truncated_total` counts it.
 *
 * 🔴 IT IS A STACK BOUND, NOT ONLY A COST BOUND — AND NOT CYCLE PROTECTION. The
 * walked value is the orchestrator's JSON-parsed `step.output`, so it is acyclic.
 * What it is NOT is depth-limited: V8 parses JSON iteratively (ten million
 * nested levels parse fine) while this walk is recursive and overflows the stack
 * a few thousand levels in. 🔴 THE ORDER IS THE FACT, NOT THE FIGURE — that
 * threshold moves with stack size, frame shape and caller depth, and repeated
 * measurements of it have disagreed by more than 2×. Do not write an overflow
 * depth here again. Nothing upstream bounds the depth; this cap does.
 *
 * 🔴 SO DO NOT "CLOSE THE RESIDUE" BY DELETING THE CAP. This runs inside
 * `snapshotFromWorkflow` on `submitPassThroughStepWorkflow`'s post-submit path,
 * where a throw is caught by a handler that refunds every cap leg it reserved and
 * rethrows — on a generation the orchestrator has already created and will bill,
 * so the caps understate real spend permanently.
 */
const PASS_THROUGH_OUTPUT_WALK_DEPTH = 32;

/**
 * Strip every blob-shaped value out of an orchestrator step output, returning
 * the media found and the remainder — the pass-through arm's one output rule.
 *
 * 🔴 THE STRIP IS UNCONDITIONAL, NOT "strip what produced media". A blob-shaped
 * value is removed whether or not `mediaFromBlobs` kept it, so a blob the
 * availability filter DROPPED — unavailable, blocked, empty or absent url —
 * cannot ride out through the remainder instead. Filtering and stripping on the
 * same predicate is how a dead or blocked url reaches a block through the back
 * door. 🔴 THE PREDICATE ALONE DECIDES THE STRIP — what `mediaFromBlobs` returns
 * is spread and never inspected. Do NOT gate the `continue`/`return {}` on a
 * `.length`: that is the same door, reopened.
 *
 * ⚠️ An earlier revision of this paragraph explained the rule through the
 * truthiness of a `liftOrchestratorBlobs` return value. That helper was deleted
 * in the same commit that left the sentence behind, so it sent a maintainer
 * looking for a mechanism that is not there.
 *
 * 🔴 SOME STEP TYPES *ARE* A BLOB. `transcode` returns the blob itself as its
 * whole output, so the whole-value case is checked before descending.
 *
 * 🔴 THE RESIDUE IS A SHAPE RESIDUE AS WELL AS A DEPTH ONE, AND THE SECOND HALF
 * IS EASY TO MISS BECAUSE THE MEASUREMENT ABOVE ENUMERATED BLOB-*TYPED* FIELDS,
 * NOT URL-*CARRYING* ONES. `blobArchive`, whose entire output is
 * `{ url, entryCount, format, expiresAt }`, carries its url as a PLAIN STRING, is
 * invisible to a shape test, and reaches the app through `stepOutputs` unseen by
 * the publish path or the per-viewer gated read. Sniffing every string for
 * something url-shaped is NOT the fix — it would strip prose that merely contains
 * a link. Handling a named field by position is: `PLAIN_URL_FIELDS`
 * (`plain-url-fields.ts`) names every such field, and `splitPassThroughStep`
 * strips or lifts each one before this walk.
 *
 * 🔴 IT REBUILDS RATHER THAN FORWARDS. Every object and array it descends into
 * is reconstructed, so "forward verbatim" is true of VALUES and not of identity:
 * a non-JSON value below the root (a `Date`, a `Map`, a class instance) would
 * come out as `{}`, and a `__proto__` key vanishes at every level. Inert today —
 * the orchestrator client `JSON.parse`s the response, so every value here is
 * plain JSON — and the thing to re-check if a response transformer is ever added.
 */
export function splitPassThroughStepOutput(
  output: unknown,
  typeAt?: SlotTypeByPosition
): {
  media: StepOutputMedia[];
  rest: unknown;
  model3d: Model3dOutputLabel[];
  /** Every output position, blocked ones included — see {@link StepOutputSlot}. */
  slots: StepOutputSlot[];
  /** Subtrees nested past the walk cap, nulled rather than forwarded. */
  truncated: number;
} {
  const sink: PassThroughOutputSink = { media: [], model3d: [], slots: [], truncated: 0, typeAt };
  const rest = walkPassThroughOutput(output, sink, 0, []);
  return {
    media: sink.media,
    rest,
    model3d: sink.model3d,
    slots: sink.slots,
    truncated: sink.truncated,
  };
}

/**
 * What a 3D model in a pass-through output IS, beside its url in `media`.
 *
 * `mediaFromBlobs` flattens every blob to a bare url, so a `polyGen` job's GLB, FBX,
 * rigged and animated variants arrive as an undifferentiated list. This keeps the two
 * facts the flattening drops, ADDITIVELY — `media` and its order are untouched:
 *   - `format` — the orchestrator `Model3dBlob.format` (`'glb'`, `'fbx'`, …), read off
 *     the blob itself. The blob is recognised by {@link orchestratorBlobType} (its
 *     `type: 'model3d'`, or the `format` only `Model3dBlob` declares), never by sniffing a
 *     url or guessing from a key name.
 *   - `variant` — the output key path the blob sat at, dot-joined (`'model'`,
 *     `'riggedFbxModel'`, `'basicAnimations.walkingModel'`; an array index is a
 *     segment). `''` when the whole output is the blob.
 *
 * Only blobs that `mediaFromBlobs` KEPT are labelled, so every label's `url` is one of
 * the urls in `media` — a dropped (unavailable / blocked) blob gains no label.
 */
export type Model3dOutputLabel = { url: string; format: string; variant: string };

/** The `Model3dBlob` discriminator, from `@civitai/orchestration-client`'s generated types. */
const MODEL3D_BLOB_TYPE = 'model3d';

type PassThroughOutputSink = {
  media: StepOutputMedia[];
  model3d: Model3dOutputLabel[];
  slots: StepOutputSlot[];
  truncated: number;
  typeAt?: SlotTypeByPosition;
};

/** The media type a step's schema gives the blob at a key path, or null. */
type SlotTypeByPosition = (path: string[]) => string | null;

/**
 * `videoGen`'s `video` and `additionalVideos[]` are `VideoBlob`s by schema, so a blob there is a
 * video whatever it carries: a live clip blob reached publish with no `type`, and `duration` is
 * optional upstream. Used only when the blob itself gives no type.
 */
function slotTypeByPosition(stepType: string): SlotTypeByPosition | undefined {
  // Case-exact, as `isBlockNeverRatedVideoStep` is: a step this types as video must also be the
  // one that check can flag never-rated.
  if (stepType !== 'videoGen') return undefined;
  return (path) =>
    (path.length === 1 && path[0] === 'video') ||
    (path.length === 2 && path[0] === 'additionalVideos')
      ? 'video'
      : null;
}

/** Lift one blob-shaped value into the sink: its media, and its 3D label if it is one. */
function liftBlob(value: OrchestratorBlobLike, sink: PassThroughOutputSink, path: string[]) {
  const byPosition = sink.typeAt?.(path) ?? null;
  for (const slot of mediaSlotsFromBlobs(value)) {
    sink.slots.push(slot.type === null && byPosition ? { ...slot, type: byPosition } : slot);
  }
  const lifted = mediaFromBlobs(value);
  sink.media.push(...lifted);
  const blob = value as OrchestratorBlobLike & { type?: unknown; format?: unknown };
  if (
    lifted.length === 1 &&
    orchestratorBlobType(blob) === MODEL3D_BLOB_TYPE &&
    typeof blob.format === 'string' &&
    blob.format.length > 0
  ) {
    sink.model3d.push({ url: lifted[0].url, format: blob.format, variant: path.join('.') });
  }
}

/** The orchestrator training `$type`s, which put a trained CHECKPOINT on every epoch. */
export const TRAINING_STEP_TYPES = ['training', 'imageResourceTraining'] as const;
export type TrainingStepType = (typeof TRAINING_STEP_TYPES)[number];

export function isTrainingStepType(stepType: unknown): stepType is TrainingStepType {
  return (TRAINING_STEP_TYPES as readonly unknown[]).includes(stepType);
}

/** A returned `$type` folded to its training spelling, or null. The orchestrator may echo
 *  whatever casing was submitted, so reading output must not depend on it. */
export function canonicalTrainingStepType(stepType: unknown): TrainingStepType | null {
  if (typeof stepType !== 'string') return null;
  const folded = stepType.toLowerCase();
  return TRAINING_STEP_TYPES.find((t) => t.toLowerCase() === folded) ?? null;
}

/** An epoch whose checkpoint is ready — what the training publish wizard can be handed. */
export type TrainedEpoch = { $type: TrainingStepType; epochNumber: number };

/**
 * A pass-through STEP's output split three ways: media, the forwarded remainder,
 * and — for a training `$type` — which epochs carry a ready checkpoint.
 *
 * 🔴 THE CHECKPOINT IS DROPPED, NOT LIFTED. `training.epochs[].model` is a real
 * orchestrator `Blob`, so the shape walk alone would put the safetensors url in
 * `imageUrls` beside the sample images, indistinguishable from them; and
 * `imageResourceTraining.epochs[].blobUrl` is a plain string the shape walk
 * cannot see, so it would ride `stepOutputs`. Both are removed here BY POSITION,
 * keyed on the two `$type`s, before the walk runs — never by sniffing a url for
 * a file extension.
 *
 * 🔴 SAMPLES GO TO `imageUrls` FOR BOTH TYPES, once the run is approved.
 * `training` samples are `Blob`s and the walk lifts them; `imageResourceTraining.epochs[].sampleImages` are plain
 * strings the main app renders as image urls, so they are lifted here by
 * position — otherwise they would ride `stepOutputs`, around the gated read.
 *
 * 🔴 NO SAMPLE AND NO EPOCH UNLESS THE RUN'S `moderationStatus` IS `approved`.
 * The manager API returns it in either casing, so compare case-insensitively.
 *
 * Both workflow extractors call this rather than `splitPassThroughStepOutput`
 * directly, so neither can forget the training rule.
 */
export function splitPassThroughStep(
  stepType: string,
  output: unknown
): {
  media: StepOutputMedia[];
  rest: unknown;
  trainedEpochs: TrainedEpoch[];
  model3d: Model3dOutputLabel[];
  slots: StepOutputSlot[];
  /** Subtrees nested past the walk cap, nulled rather than forwarded. */
  truncated: number;
} {
  const visible = stripPlainUrlFields(stepType, output);
  const trainingType = canonicalTrainingStepType(stepType);
  if (!trainingType) {
    return {
      ...splitPassThroughStepOutput(visible, slotTypeByPosition(stepType)),
      trainedEpochs: [],
    };
  }
  const trainedEpochs: TrainedEpoch[] = [];
  const sampleUrls: string[] = [];
  const stripped = stripTrainingEpochs(trainingType, visible, trainedEpochs, sampleUrls);
  const { media, rest, model3d, slots, truncated } = splitPassThroughStepOutput(stripped);
  // 🔴 These plain-string samples carry NO rating, and none will ever arrive, so as
  // output positions they are `neverRated`: restricted `'unrated'` wherever a rating
  // could restrict them (`classifyBlockOutput`), never held.
  for (const url of sampleUrls) {
    media.push({ url, width: null, height: null, nsfwLevel: null });
    slots.push({
      url,
      width: null,
      height: null,
      nsfwLevel: null,
      type: 'image',
      format: null,
      blockedReason: null,
      neverRated: true,
    });
  }
  const moderationStatus =
    output !== null && typeof output === 'object'
      ? (output as Record<string, unknown>).moderationStatus
      : undefined;
  const approved =
    typeof moderationStatus === 'string' && moderationStatus.toLowerCase() === 'approved';
  if (!approved) return { media: [], rest, trainedEpochs: [], model3d: [], slots: [], truncated };
  return { media, rest, trainedEpochs, model3d, slots, truncated };
}

/**
 * Per `$type`, the epoch keys removed before the walk: the checkpoint
 * (`TrainingOutputEpochResult.model`, `EpochResult.blobUrl` + `blobName`) and,
 * for the legacy type, the plain-string samples lifted to media instead.
 */
const STRIPPED_EPOCH_KEYS: Record<TrainingStepType, readonly string[]> = {
  training: ['model', 'traceUrl'],
  imageResourceTraining: ['blobUrl', 'blobName', 'sampleImages', 'traceUrl'],
};

function hasReadyCheckpoint(stepType: TrainingStepType, epoch: Record<string, unknown>): boolean {
  if (stepType === 'imageResourceTraining') {
    return typeof epoch.blobUrl === 'string' && epoch.blobUrl.length > 0;
  }
  return mediaFromBlobs(epoch.model as OrchestratorBlobLike | null | undefined).length > 0;
}

function stripTrainingEpochs(
  stepType: TrainingStepType,
  output: unknown,
  trainedEpochs: TrainedEpoch[],
  sampleUrls: string[]
): unknown {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return output;
  const epochs = (output as Record<string, unknown>).epochs;
  if (!Array.isArray(epochs)) return output;
  const strippedKeys = STRIPPED_EPOCH_KEYS[stepType];
  const stripped = epochs.map((epoch) => {
    if (epoch === null || typeof epoch !== 'object' || Array.isArray(epoch)) return epoch;
    const e = epoch as Record<string, unknown>;
    if (Number.isInteger(e.epochNumber) && hasReadyCheckpoint(stepType, e)) {
      trainedEpochs.push({ $type: stepType, epochNumber: e.epochNumber as number });
    }
    if (stepType === 'imageResourceTraining' && Array.isArray(e.sampleImages)) {
      for (const sample of e.sampleImages) {
        if (typeof sample === 'string' && sample.length > 0) sampleUrls.push(sample);
      }
    }
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(e)) {
      if (!strippedKeys.includes(key)) kept[key] = value;
    }
    return kept;
  });
  return { ...(output as Record<string, unknown>), epochs: stripped };
}

function walkPassThroughOutput(
  value: unknown,
  sink: PassThroughOutputSink,
  depth: number,
  path: string[]
): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (isOrchestratorBlobLike(value)) {
    liftBlob(value as OrchestratorBlobLike, sink, path);
    return {};
  }
  if (depth >= PASS_THROUGH_OUTPUT_WALK_DEPTH) {
    sink.truncated += 1;
    return null;
  }
  if (Array.isArray(value)) {
    // 🔴 PER ELEMENT, NOT ALL-OR-NOTHING. An earlier rule qualified the whole
    // array on `some(isBlobLike)` and replaced it wholesale, which lost a blob
    // NESTED inside a non-blob sibling: `[blob, { nested: blob }]` lifted the
    // first and discarded the second from BOTH sides — never published, never
    // forwarded. Lifting per element and walking the rest keeps both.
    // The key path is extended only for a value that is lifted or descended into, so
    // a large array of primitives allocates no path per element.
    const out: unknown[] = [];
    value.forEach((entry, index) => {
      if (isOrchestratorBlobLike(entry)) {
        liftBlob(entry as OrchestratorBlobLike, sink, [...path, String(index)]);
        return;
      }
      out.push(
        entry !== null && typeof entry === 'object'
          ? walkPassThroughOutput(entry, sink, depth + 1, [...path, String(index)])
          : entry
      );
    });
    return out;
  }
  const rest: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isOrchestratorBlobLike(entry)) {
      liftBlob(entry as OrchestratorBlobLike, sink, [...path, key]);
      continue;
    }
    rest[key] =
      entry !== null && typeof entry === 'object'
        ? walkPassThroughOutput(entry, sink, depth + 1, [...path, key])
        : entry;
  }
  return rest;
}
