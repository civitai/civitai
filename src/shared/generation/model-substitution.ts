/**
 * SILENT MODEL SUBSTITUTION — the record side (issue #3520, phase 1).
 *
 * WHAT IS BEING OBSERVED
 * ----------------------
 * On a `modelLocked` ecosystem, `checkpointDef`'s `modelLocked` clamp
 * replaces any checkpoint version id that is not in the current
 * workflow's visible list with that workflow's `defaultModelId`. The parse
 * SUCCEEDS, images come back, the user is billed — and nothing in the response
 * says a different model ran.
 *
 * That is deliberate, correct graceful degradation for the ON-SITE generator:
 * the only way the form holds an out-of-list id is a stale `localStorage` value
 * after an ecosystem switch, and the user visibly sees the picker snap back. It
 * became a problem when the same graph went API-driven through the App Blocks
 * bridge, where the id IS deliberate (an app author wrote it) and the correction
 * is unobservable.
 *
 * 🔴 THIS MODULE CHANGES NO BEHAVIOUR. It records that the substitution happened
 * so the swap is detectable and countable. Which model actually runs is
 * identical before and after — deciding whether any case should REJECT is a
 * later phase, gated on what the counter measures.
 *
 * WHY A SIDE CHANNEL AND NOT A MARKER ON THE VALUE
 * ------------------------------------------------
 * The obvious implementation — returning `{ id, model, __substitution }` from
 * the clamp — is INERT, and quietly so. The model node's `output` is
 * `resourceSchema.optional()`, and `resourceSchema` is a plain `z.object()`,
 * which STRIPS unknown keys (zod 4.0.17). The marker would be silently dropped:
 * the code compiles, a unit test against the input transform passes, and nothing
 * is observed. Verified by execution, with `z.looseObject` (marker survives) and
 * a declared key (survives) as controls. So the record travels on the CONTEXT,
 * not on the parsed value.
 *
 * 🔴 WHY THE COLLECTOR IS PER-REQUEST. It is attached to the fresh `externalCtx`
 * object literal `buildGenerationContext` constructs on every call. It must
 * NEVER be hung off anything reachable from that function's awaited inputs
 * (`getGenerationStatus`, `resolveTestingAccess`, `getGateRules`) — those
 * read process/redis-level caches, and a mutable array behind one of them would
 * accumulate substitutions ACROSS USERS and then report one user's requested
 * model id to another.
 *
 * 🔴 WHY THE CLASSIFIER IS INJECTED rather than imported. Classifying a reason needs
 * `resolveVersionWorkflowScope` (`workflow-capability.ts`), which imports the graph.
 * Injection keeps this module's import set free of the graph entirely — the server hands
 * the classifier in at collector-construction time.
 */
import { getSurfaceKeyFor } from '@civitai/shared/basemodel2';

/**
 * Why the graph substituted a different checkpoint version than the caller sent.
 *
 * 🔴 DECLARED ONCE, HERE. This union is simultaneously (a) the wire contract on
 * `BlockWorkflowSnapshot.modelSubstitutions[].reason` and (b) one of the two
 * labels of `civitai_generation_model_substitutions_total` (the other being
 * {@link GENERATION_SURFACES}). One declaration is what stops
 * the label set and the contract from drifting: a new cause cannot be recorded
 * without appearing here, and adding one here is a deliberate, reviewable
 * widening of the metric's cardinality. (#3532's app-block metrics declare their
 * union in the metrics module because it originates there; this one originates
 * as a shared wire type, so the direction is reversed and the metrics module
 * imports FROM here. This module still imports nothing at all, so that direction
 * cannot pull prom-client — or any server module — into shared graph code.)
 *
 *  - `wrong-workflow` — the id IS one of this ecosystem's workflow-scoped
 *                       checkpoint versions, but belongs to a DIFFERENT workflow
 *                       (e.g. an edit-only version sent to `txt2img`). The
 *                       caller named a real version for the wrong mode, so there
 *                       is a specific right answer they probably wanted.
 *  - `unrecognized`   — the id is in NO scoped list of this ecosystem: a
 *                       community checkpoint, or a version retired since the app
 *                       shipped. Degrading here is what keeps an app pinned to a
 *                       deprecated version alive instead of hard-failing.
 *  - `gated`          — the id IS offered for THIS workflow by the config, but a
 *                       gate rule applicable to THIS user hid it from the version
 *                       selector. Neither of the two cases the issue names: the
 *                       app is not wrong and the version is not retired — the
 *                       viewer simply may not use it. Kept distinct because the
 *                       operator response differs (an entitlement question, not a
 *                       config or app-authoring one) and folding it into
 *                       `unrecognized` would mislabel it.
 */
export const MODEL_SUBSTITUTION_REASONS = ['wrong-workflow', 'unrecognized', 'gated'] as const;

export type ModelSubstitutionReason = (typeof MODEL_SUBSTITUTION_REASONS)[number];

const MODEL_SUBSTITUTION_REASON_SET: ReadonlySet<string> = new Set(MODEL_SUBSTITUTION_REASONS);

/**
 * Runtime narrowing of a reason. 🔴 The "3 values, forever" guarantee must rest
 * on CODE, not on the type system: `ModelSubstitutionReason` is erased at
 * runtime, so a classifier that returns something else — a refactor that forgets
 * a branch and falls through to `undefined`, a stubbed/mocked classifier, a
 * `.js` caller — would put that value on the wire AND into
 * `inc({ reason: <whatever> })`, which is exactly how an "impossible" label
 * becomes an unbounded series. Only reachable by defeating the types today; the
 * check is one `Set.has` on a path that only runs when a substitution actually
 * happened.
 */
export function isModelSubstitutionReason(value: unknown): value is ModelSubstitutionReason {
  return typeof value === 'string' && MODEL_SUBSTITUTION_REASON_SET.has(value);
}

/**
 * WHICH CALLER's graph validation substituted — the second (and final) label of
 * `civitai_generation_model_substitutions_total`.
 *
 * 🔴 WHY THIS LABEL EXISTS. `validateInput` is the choke point EVERY server-side
 * parse passes through, so without it the counter mixes four
 * populations whose meanings are opposite:
 *
 *   - `onsite`  — the on-site generator driven by a COOKIE SESSION, where the
 *                 substitution is the DELIBERATE, CORRECT graceful degradation
 *                 (#3520 defends it: a stale localStorage id after an ecosystem
 *                 switch, and the user visibly sees the picker snap back).
 *   - `api`     — the SAME two tRPC procedures reached with a bearer token
 *                 (personal API key or OAuth app) — a CLI, a script, any external
 *                 integration. See below: this is `onsite`'s opposite, not its
 *                 variant.
 *   - `block`   — the App Blocks bridge, where the id was written by an app author
 *                 and the correction is unobservable. This is the population
 *                 phase 3's policy decision is actually about.
 *   - `preset`  — comics / preset image generation, server-composed input.
 *
 * Phase 2 exists to produce a real incidence number that GATES phase 3. Summing
 * on-site's correct behaviour into the bridge's incorrect behaviour measures a
 * contaminated quantity, so the split is load-bearing, not decoration.
 *
 * 🔴 WHY `api` WAS SPLIT OUT OF `onsite` (#3665). `onsite` was assigned by a
 * hardcoded literal at the two `orchestrator.router` procedures, so it meant
 * "these procedures" — but both are deliberately reachable by bearer token
 * (`AIServicesRead`/`AIServicesWrite` are user-grantable scopes with the consent
 * label "Generate, train & scan"). Every CLI/API substitution was therefore
 * counted as the one case everyone agrees is working as intended, and it is
 * counted into the bucket phase 3 EXCLUDES. That inverts the label's purpose:
 * an API caller has neither of the two properties that make degradation correct
 * — the id is deliberate, and there is no picker to visibly snap.
 *
 * The split was prompted by a measurement, not a hunch: over the counter's life
 * so far, `surface="block"` — the population phase 3 is about — had recorded no
 * substitutions at all, because App Blocks is mod-gated, while `surface="onsite"`
 * carried the whole signal. A gate that reads zero on the only bucket it consults
 * cannot gate anything; splitting `api` out is what gives the phase-3 decision a
 * population with both real volume AND the invisibility property.
 * (🔴 Figures deliberately omitted — this repo is PUBLIC. The measurement lives in
 * the private infra repo's handoff notes.)
 *
 * 🔴 BOUNDED, AND KEPT THAT WAY: 3 reasons × 4 surfaces = 12 series, total.
 * This is still the ONLY dimension; version id / ecosystem / workflow / app id /
 * user id are all caller-controlled or high-cardinality and stay out (prom-client
 * retains every distinct label set in the Node heap forever, across ~130 scraped
 * pods). Attribution belongs in the snapshot the caller already receives.
 *
 * 🔴 `api` IS ONE VALUE, NOT TWO. A personal API key and an OAuth app differ in
 * WHO is calling, not in whether the correction is observable — which is the only
 * thing this label feeds. Splitting them would buy 3 more series and no decision.
 * The actor distinction already exists, with its own vocabulary, on
 * `Tracker.setProvenance` (`'web' | 'api-key' | 'oauth'`); use that if you need it.
 */
export const GENERATION_SURFACES = ['api', 'block', 'onsite', 'preset'] as const;

export type GenerationSurface = (typeof GENERATION_SURFACES)[number];

const GENERATION_SURFACE_SET: ReadonlySet<string> = new Set(GENERATION_SURFACES);

/** Runtime narrowing of a surface — same reasoning as {@link isModelSubstitutionReason}. */
export function isGenerationSurface(value: unknown): value is GenerationSurface {
  return typeof value === 'string' && GENERATION_SURFACE_SET.has(value);
}

/** One recorded silent checkpoint substitution. */
export type ModelSubstitution = {
  /** The checkpoint version id the caller actually sent. */
  requested: number;
  /** The version id the graph ran instead (the workflow's `defaultModelId`). */
  applied: number;
  reason: ModelSubstitutionReason;
  /** Ecosystem key the parse resolved to, e.g. `'Qwen'`. */
  ecosystem: string;
  /** Workflow key the parse resolved to, e.g. `'txt2img'`. */
  workflow: string;
};

/** The facts the clamp knows at the moment it substitutes. */
export type ModelSubstitutionEvent = Omit<ModelSubstitution, 'reason'>;

/**
 * The subset of a {@link ModelSubstitution} that travels on a WIRE — the App
 * Blocks snapshot, the tRPC generation replies, and the orchestrator workflow
 * metadata that survives to later reads.
 *
 * `ecosystem`/`workflow` are deliberately dropped: the caller already knows what
 * it submitted, and they are the two fields most likely to change shape as the
 * graph config evolves.
 */
export type PersistedModelSubstitution = {
  requested: number;
  applied: number;
  reason: ModelSubstitutionReason;
};

/**
 * Project a request's collector onto the wire shape.
 *
 * 🔴 ONE PLACE, because it had become three. The App Blocks bridge, the
 * generation submit and the whatIf estimate each open-coded the identical
 * `?.list().map(...)`. That is the same duplication the reader below was
 * consolidated to remove, and the same argument applies: a projection copied at
 * N sites is wrong at N−1 of them the day the wire shape changes.
 *
 * Returns `undefined` when there is no collector (a client-built context) and
 * `[]` when a collector recorded nothing.
 *
 * 🔴 THOSE TWO ARE CURRENTLY INTERCHANGEABLE, and an earlier version of this
 * comment claimed otherwise — that an explicit `[]` suppresses
 * `snapshotFromWorkflow`'s fallback read of the persisted metadata while
 * `undefined` allows it. That is FALSE and was measured: the fallback is guarded
 * by `extra?.modelSubstitutions?.length` (`services/blocks/workflow.service.ts`),
 * and `[].length` is `0`, so an empty array takes the same branch as `undefined`.
 * Every consumer tests `?.length`, so nothing distinguishes them today.
 *
 * They are still not collapsed here, for the narrow reason that this function is
 * a pure extraction of what three call sites already did — collapsing would be a
 * behaviour change smuggled into a refactor. If you ever want one, check every
 * consumer for a PRESENCE test (`!== undefined`, `in`, `?? `) first; that is what
 * would make the distinction real.
 */
export function projectModelSubstitutions(
  collector: Pick<ModelSubstitutionCollector, 'list'> | undefined
): PersistedModelSubstitution[] | undefined {
  return collector?.list().map(({ requested, applied, reason }) => ({
    requested,
    applied,
    reason,
  }));
}

/**
 * The key silent substitutions are persisted under on an orchestrator workflow's
 * `metadata`.
 *
 * 🔴 WHY PERSISTED AT ALL, AND NOT ONLY ON THE SUBMIT REPLY. A reply-only field
 * is gone before there is anything to show beside it: the render/poll path
 * rebuilds from a freshly fetched Workflow with none of the submitting request's
 * context, and neither `block_workflows` nor the generation feed retains the
 * submitted body to recover it from. Riding on the metadata the submit body
 * already carries makes it readable on EVERY later read, with no schema or DB
 * change.
 */
export const WORKFLOW_METADATA_MODEL_SUBSTITUTIONS_KEY = 'modelSubstitutions';

/**
 * Read persisted substitutions back off a workflow's `metadata`.
 *
 * 🔴 VALIDATED, NOT CAST. This crosses a service boundary — the value is
 * whatever the orchestrator hands back — and it feeds public wire contracts
 * whose `reason` is also a bounded prom label. Each entry is checked
 * structurally and its `reason` narrowed against the code-owned union; anything
 * else is dropped.
 *
 * Returns `undefined` (not `[]`) when there is nothing to report, so every
 * caller can keep OMITTING the field rather than emitting an empty array.
 *
 * 🔴 DECLARED HERE, IN A MODULE THAT IMPORTS NOTHING, BECAUSE IT HAS TWO
 * CONSUMERS. It began life private to the App Blocks workflow service; the tRPC
 * generation path (#3665) needs the identical parse, and a second copy of a
 * predicate is how the same bug gets fixed at one site and not the other. Keep
 * it dependency-free so both a server service and shared graph code can use it.
 */
export function readModelSubstitutionsFromMetadata(
  // Narrower than `unknown` — a primitive is now rejected — but 🔴 BE CLEAR
  // ABOUT WHAT THIS DOES NOT BUY, because an earlier version of this comment
  // claimed the opposite. This function used to take the whole `Workflow` and
  // now takes its metadata, so `read…(workflow)` is the slip the move invites,
  // and it is a silent no-op that returns `undefined` forever.
  //
  // That slip STILL COMPILES. `Workflow` is a type ALIAS, so TypeScript grants
  // it an implicit index signature and it is assignable to
  // `Record<string, unknown>` — measured, with a negative control to prove the
  // probe compiled. Shaping the parameter to exclude it (`& { steps?: never }`)
  // would also reject the legitimate callers, which pass a plain
  // `Record<string, unknown>` whose index signature makes `steps` `unknown`.
  //
  // So the type is not the guard here; the tests are. If you are calling this,
  // pass `something.metadata`, not `something`.
  metadata: Record<string, unknown> | null | undefined
): PersistedModelSubstitution[] | undefined {
  const raw = metadata?.[WORKFLOW_METADATA_MODEL_SUBSTITUTIONS_KEY];
  if (!Array.isArray(raw)) return undefined;
  const out: PersistedModelSubstitution[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { requested, applied, reason } = entry as Record<string, unknown>;
    if (typeof requested !== 'number' || !Number.isFinite(requested)) continue;
    if (typeof applied !== 'number' || !Number.isFinite(applied)) continue;
    if (!isModelSubstitutionReason(reason)) continue;
    out.push({ requested, applied, reason });
  }
  return out.length ? out : undefined;
}

/**
 * Resolves the REASON for one substitution. Server-supplied (see the module
 * note on why this is injected); `classifyModelSubstitutionReason` in
 * `workflow-capability.ts` is the only implementation.
 */
export type ModelSubstitutionClassifier = (
  event: ModelSubstitutionEvent
) => ModelSubstitutionReason;

export type ModelSubstitutionCollector = {
  /**
   * WHICH surface's validation this collector belongs to — fixed at construction
   * by the caller that built the request's `GenerationCtx`, never inferred at the
   * clamp. See {@link GenerationSurface}.
   */
  readonly surface: GenerationSurface;
  /**
   * Record one substitution. WRITE-ONCE per
   * `(workflow, ecosystem, requested, applied)`: a `correct` hook may run on more
   * than one resolve pass, and a repeat must not inflate the metric or duplicate the
   * snapshot entry. The dedupe is the guarantee, not an observation about today's
   * pass count.
   *
   * Never throws: an observability failure must not break a parse that would
   * otherwise have succeeded.
   */
  record(event: ModelSubstitutionEvent): void;
  /** Everything recorded on this request, in first-seen order. */
  list(): ModelSubstitution[];
  /**
   * Records not yet handed out for metric emission, marking them emitted.
   * Idempotent by construction: a second call returns `[]`, so a code path that
   * drains twice cannot double-count.
   */
  takeUnemitted(): ModelSubstitution[];
};

function keyOf(event: ModelSubstitutionEvent): string {
  return `${event.workflow}|${event.ecosystem}|${event.requested}|${event.applied}`;
}

/**
 * Build a fresh per-request collector. 🔴 Call this per request and attach the
 * result to a freshly constructed context object — see the module note.
 *
 * `surface` names the caller (api / block / onsite / preset) and becomes the
 * second label on the counter. It is supplied by whoever builds the request
 * context — never guessed from the parse — because `validateInput` is shared by
 * all of them and cannot tell them apart.
 */
export function createModelSubstitutionCollector(
  classify: ModelSubstitutionClassifier,
  surface: GenerationSurface
): ModelSubstitutionCollector {
  const records: ModelSubstitution[] = [];
  const seen = new Set<string>();
  let emitted = 0;

  return {
    surface,
    record(event) {
      try {
        const key = keyOf(event);
        if (seen.has(key)) return;
        const reason = classify(event);
        // 🔴 RUNTIME narrowing, not a type assertion. An unknown reason is
        // DROPPED rather than recorded: letting it through would put an
        // unbounded, caller-shaped value on the wire contract AND into the
        // counter's label set. Dropping loses one observation of an event that
        // is already only reachable by defeating the types; admitting it would
        // lose the cardinality bound permanently.
        if (!isModelSubstitutionReason(reason)) return;
        records.push({ ...event, reason });
        // 🔴 AFTER the successful push, not before. `seen` is the write-once
        // dedupe; marking the key before `classify` could throw meant a
        // classifier that threw on its first call PERMANENTLY dropped that key
        // for the whole request — the catch below swallowed the throw, nothing
        // was recorded, and the retry short-circuited on `seen.has(key)`
        // (measured: classifyCalls === 1, `list()` stayed `[]`). Harmless with
        // today's pure classifier; free to make correct.
        seen.add(key);
      } catch {
        /* observability must never break the parse it observes */
      }
    },
    list() {
      return records.slice();
    },
    takeUnemitted() {
      const pending = records.slice(emitted);
      emitted = records.length;
      return pending;
    },
  };
}

/**
 * Derive substitution events from the form's own correction notes.
 *
 * 🔴 THIS IS THE ONLY TAP. The hub does not write to the external context — it returns a
 * `ResolutionNote` per correction — so the substitution metric exists only because
 * `validateInput` runs this over `result.notes`. Losing that call sends the metric silently
 * to zero rather than red; `orchestration-new.collector-attach.test.ts` is what catches it.
 *
 * Only notes on `model` whose `detail.requested` differs from the id actually applied count.
 * The hub corrects `model` for several reasons (`locked_default`, `model_wins`,
 * `variant_default`, `workflow_version_remap`), and a correction that lands on the id the
 * caller asked for is not a substitution — counting those would inflate the number that
 * issue #3520 exists to measure.
 */
export function substitutionsFromNotes(
  notes: readonly { key: string; kind: string; detail?: Record<string, unknown> }[] | undefined,
  resolved: { surface?: string; workflow?: string }
): ModelSubstitutionEvent[] {
  const out: ModelSubstitutionEvent[] = [];
  for (const note of notes ?? []) {
    if (note.key !== 'model') continue;
    const detail = note.detail ?? {};
    // The detail shape VARIES BY CORRECTION and both forms are live: `locked_default`
    // carries a flat `requested`, while `ref2vid_requires_v3` carries only `from.id`.
    // Reading one of them silently dropped the Kling ref2vid substitution.
    const from = detail.from as { id?: number } | undefined;
    const requested =
      typeof detail.requested === 'number'
        ? detail.requested
        : typeof from?.id === 'number'
        ? from.id
        : undefined;
    const to = detail.to as { id?: number } | undefined;
    const applied = typeof to?.id === 'number' ? to.id : undefined;
    if (requested === undefined || applied === undefined || requested === applied) continue;
    out.push({
      requested,
      applied,
      // The event's `ecosystem` dimension carries the surface key.
      ecosystem: getSurfaceKeyFor(detail.baseModel as string | undefined) ?? resolved.surface ?? '',
      workflow: resolved.workflow ?? '',
    });
  }
  return out;
}
