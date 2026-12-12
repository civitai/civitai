import { getSurfaceKeyFor, isModelLocked } from '@civitai/shared/basemodel2';
import { DRAFT_WORKFLOW } from '~/shared/constants/generation.constants';
import {
  getDefaultBaseModelForWorkflow,
  getWorkflowsFor,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import { normalizeSelection } from './base-model';
import { booguVersionIds } from './image/boogu.graph';
import { viduVersionIds } from '~/shared/generation/version-ids';

/**
 * Selector reconciliation: a model whose baseModel differs from the selection
 * drags `baseModel` (and, when that base model doesn't offer the current
 * workflow, `workflow`) with it. ONE pure policy with
 * two adapters — a raw→raw normalizer applied before `parse` at the server
 * boundary, and a store rule for interactive edits. The derivation depends
 * only on raw-visible facts, so the normalizer is idempotent by construction:
 * a second pass sees the model's base model selected and returns nothing.
 */

// a type (not interface) so its implicit index signature satisfies the rule
// contract's Record<string, unknown> return
export type SelectorCorrection = {
  baseModel?: string;
  workflow?: string;
};

type Selection = { baseModel: string | undefined; workflow: string | undefined };

const FLUX_SURFACES = new Set(['Flux1', 'FluxKrea']);

/** Surfaces that are builds of one model family, for the model lock: Flux and Flux Krea. */
const lockFamilyOf = (surface: string) => (FLUX_SURFACES.has(surface) ? 'Flux' : surface);

/**
 * The policy, as a pure function. Returns the selector rewrite a model of another base model
 * implies, or undefined when nothing moves. A sibling on the selection's surface (an SDXL
 * Lightning checkpoint on SDXL 1.0, a Wan version) moves the base model only. The workflow
 * fallback is the target base model's FIRST configured workflow.
 */
export function deriveSelectorsFromModel(
  model: { id?: number; baseModel?: string } | undefined,
  current: Selection
): SelectorCorrection | undefined {
  const target = model?.baseModel;
  const targetSurface = getSurfaceKeyFor(target);
  if (!target || !targetSurface || target === current.baseModel) return undefined;
  const surface = getSurfaceKeyFor(current.baseModel);
  if (targetSurface === surface) return { baseModel: target };

  // A LOCKED model slot beats a model of another family: the locked substitution replaces it
  // before anything could switch on it, so no switch happens there.
  if (
    surface &&
    lockFamilyOf(targetSurface) !== lockFamilyOf(surface) &&
    isLockedSlot(current.baseModel!, surface, current.workflow)
  )
    return undefined;

  const workflow = current.workflow ?? 'txt2img';
  if (isWorkflowAvailableFor(workflow, target)) return { baseModel: target };
  const fallback = getWorkflowsFor(target).find((w) => getDefaultBaseModelForWorkflow(w.id));
  return fallback ? { baseModel: target, workflow: fallback.id } : undefined; // else don't switch
}

function isLockedSlot(baseModel: string, surface: string, workflow: string | undefined): boolean {
  // Flux draft locks its picker to the draft build (flux.graph.ts's modelLocked)
  if (FLUX_SURFACES.has(surface) && workflow === DRAFT_WORKFLOW) return true;
  return isModelLocked(baseModel);
}

/**
 * Families whose version picker is WORKFLOW-scoped: a known version id that
 * belongs to another workflow's list drags the workflow with it (Boogu: an edit
 * checkpoint on txt2img parses as img2img:edit with the model kept).
 */
const workflowScopedVersions: Record<string, Record<string, ReadonlySet<number>>> = {
  Boogu: {
    txt2img: new Set([booguVersionIds.base, booguVersionIds.turbo]),
    'img2img:edit': new Set([booguVersionIds.edit, booguVersionIds.editTurbo]),
  },
  // MageFlow shares the workflowVersions machinery but REMAPS its model into the
  // current workflow (index-equivalent) instead of following it — the remap is a
  // `correct` in mage-flow.graph.ts.
};

export function deriveWorkflowFromModel(
  model: { id?: number } | undefined,
  current: Selection
): SelectorCorrection | undefined {
  const id = model?.id;
  const surface = getSurfaceKeyFor(current.baseModel);
  // The Flux draft build only runs under the draft workflow. Moving the workflow (not swapping the
  // model to standard) is what keeps a non-interactive caller — an App Block, a remix — from being
  // billed for a build it didn't ask for.
  if (
    FLUX_SURFACES.has(surface ?? '') &&
    id === FLUX_DRAFT_ID &&
    current.workflow !== DRAFT_WORKFLOW
  ) {
    return { workflow: DRAFT_WORKFLOW };
  }
  // Vidu Q3 has no reference-to-video operation, so picking the Q3 build drops the
  // workflow back to plain img2vid
  if (surface === 'Vidu' && id === viduVersionIds.q3 && current.workflow === 'img2vid:ref2vid') {
    return { workflow: 'img2vid' };
  }
  // Vidu Q4 has no text-to-video or last-frame input: both land on plain img2vid
  if (
    surface === 'Vidu' &&
    id === viduVersionIds.q4 &&
    (current.workflow === 'txt2vid' || current.workflow === 'img2vid:first-last')
  ) {
    return { workflow: 'img2vid' };
  }
  const table = surface ? workflowScopedVersions[surface] : undefined;
  if (!table || id == null) return undefined;
  const workflow = current.workflow ?? 'txt2img';
  const keys = Object.keys(table);
  // prefix matching on the workflow key
  const currentKey = keys.find((k) => workflow === k || workflow.startsWith(k));
  if (currentKey && table[currentKey]!.has(id)) return undefined;
  const targetKey = keys.find((k) => table[k]!.has(id));
  if (!targetKey || targetKey === currentKey) return undefined;
  return { workflow: targetKey };
}

/** Both model-driven corrections, composed — what the adapters apply. */
export function deriveCorrectionsFromModel(
  model: { id?: number; baseModel?: string } | undefined,
  current: Selection
): SelectorCorrection | undefined {
  const selection = deriveSelectorsFromModel(model, current);
  const wf = deriveWorkflowFromModel(model, corrected(current, selection));
  if (!selection && !wf) return undefined;
  return { ...selection, ...wf };
}

/** The selection after a correction. */
const corrected = (current: Selection, c: SelectorCorrection | undefined): Selection => ({
  baseModel: c?.baseModel ?? current.baseModel,
  workflow: c?.workflow ?? current.workflow,
});

/**
 * The base model the family graphs' derived `effectiveSurface` reads at parse time: the model's,
 * accepted only when the current workflow survives it (a family graph cannot change the workflow
 * mid-parse).
 */
export function effectiveBaseModelOf(
  model: { id?: number; baseModel?: string } | undefined,
  baseModel: string,
  workflow: string
): string {
  const correction = deriveSelectorsFromModel(model, { baseModel, workflow });
  return correction?.baseModel && !correction.workflow ? correction.baseModel : baseModel;
}

/**
 * The store-side adapter: attach with `.effect(modelSelectorRules)` on a hub
 * that owns `baseModel`. Fires when a patch sets `model`, reads the effective
 * selectors, and adds the same correction the parse boundary would apply — so
 * an interactive pick and a stored draft reconcile identically.
 */
export const modelSelectorRules = {
  model: (
    value: unknown,
    { next }: { next: { baseModel?: string; workflow?: string } }
  ): SelectorCorrection | undefined => {
    const model = looseModel(value);
    const current = { baseModel: next.baseModel, workflow: next.workflow };
    const base = deriveCorrectionsFromModel(model, current);
    const flux = fluxDraftWorkflowFor(model, corrected(current, base));
    if (!base && !flux) return undefined;
    return { ...base, ...flux };
  },
};

// flux.graph.ts's fluxVersionIds — inlined, since importing the graph here would cycle.
// reconcile.test.ts pins the two copies together.
export const FLUX_DRAFT_ID = 699279;
export const FLUX_MODE_IDS = new Set([699279, 691639, 922358, 2068000, 1088507]);

/**
 * STORE LANE ONLY: picking another Flux build while in draft drags the workflow back to txt2img.
 * At the parse boundary a non-draft build in draft is forced to the draft build instead (the
 * model correct in flux.graph.ts), so this must never run in reconcileSelectors — and without it
 * that correct reverts an interactive version pick before the user sees it. The opposite
 * direction (the draft build moving the workflow into draft) is deriveWorkflowFromModel's.
 */
function fluxDraftWorkflowFor(
  model: { id?: number } | undefined,
  current: Selection
): SelectorCorrection | undefined {
  if (!FLUX_SURFACES.has(getSurfaceKeyFor(current.baseModel) ?? '')) return undefined;
  const id = model?.id;
  if (id == null || !FLUX_MODE_IDS.has(id)) return undefined;
  if (id !== FLUX_DRAFT_ID && current.workflow === DRAFT_WORKFLOW) return { workflow: 'txt2img' };
  return undefined;
}

export interface ReconcileResult {
  raw: Record<string, unknown>;
  /** The correction that was applied, when one was. */
  note?: { reason: 'model_wins' } & SelectorCorrection;
}

/**
 * number → {id}, object passthrough, anything else → undefined. The id-only
 * twin is `modelIdOf` in shared.ts — change the accepted wire shapes in BOTH.
 */
function looseModel(value: unknown): { id?: number; baseModel?: string } | undefined {
  if (typeof value === 'number') return { id: value };
  if (value && typeof value === 'object') return value as { id?: number; baseModel?: string };
  return undefined;
}

/**
 * The parse-boundary adapter: applied to the raw payload BEFORE `parse`,
 * beside `normalizeInput` in the server adapter. Never throws — an unreadable shape is a no-op and
 * the graph's own schemas deal with it.
 */
export function reconcileSelectors(input: Record<string, unknown>): ReconcileResult {
  const raw = normalizeSelection(input);
  const model = looseModel(raw.model);
  const correction = deriveCorrectionsFromModel(model, {
    workflow: typeof raw.workflow === 'string' ? raw.workflow : undefined,
    baseModel: typeof raw.baseModel === 'string' ? raw.baseModel : undefined,
  });
  if (!correction) return { raw };
  return { raw: { ...raw, ...correction }, note: { reason: 'model_wins', ...correction } };
}
