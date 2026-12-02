import {
  baseModelsOfEcosystem,
  getSurfaceBaseModels,
  getSurfaceKeyFor,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
import {
  EXPERIMENTAL_MODE_SUPPORTED_SURFACES,
  SDCPP_SUPPORTED_SURFACES,
  SDCPP_EXCLUDED_MODEL_IDS,
  fluxUltraAirId,
} from '~/shared/constants/generation.constants';
import {
  getBaseModelsForWorkflow,
  getDefaultBaseModelForWorkflow,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import {
  pickStrongerGate,
  rulesToStates,
  surfaceGates,
  type GateItemState,
  type GateResolution,
} from '~/shared/generation/gates';
import type { GenerationCtx } from '~/shared/generation/context';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

type GateExt = Pick<
  GenerationCtx,
  'selfHostedDisabledEcosystems' | 'selfHostedMode' | 'gateRules' | 'flags'
>;

/** Surfaces that stay hidden unless their feature flag is on for the user. */
const SURFACE_FEATURE_FLAGS: Record<string, keyof FeatureAccess> = {
  SeedAudio: 'seedAudioGenerator',
};

/** The surfaces offering each workflow, in the workflow's own order: its default first. */
const surfacesByWorkflow = new Map<string, string[]>();
function surfacesFor(workflow: string): string[] {
  let surfaces = surfacesByWorkflow.get(workflow);
  if (!surfaces) {
    const keys = getBaseModelsForWorkflow(workflow).map((b) => getSurfaceKeyFor(b));
    surfaces = [...new Set(keys.filter((key): key is string => !!key))];
    surfacesByWorkflow.set(workflow, surfaces);
  }
  return surfaces;
}

/**
 * What a workflow offers under the gate rules and the self-hosted toggle: the surfaces the picker
 * lists (hidden ones left out) and their badges, and the gated base models the selection field
 * refuses.
 */
export function getSurfaceStates(workflow: string, ext: GateExt) {
  const baseModelStates = new Map(rulesToStates(ext.gateRules ?? []).baseModels);
  const selfHosted: GateResolution = {
    state: ext.selfHostedMode === 'memberOnly' ? 'memberOnly' : 'disabled',
  };
  for (const key of ext.selfHostedDisabledEcosystems ?? [])
    for (const b of baseModelsOfEcosystem(key))
      baseModelStates.set(b, pickStrongerGate(baseModelStates.get(b), selfHosted));
  for (const [key, flag] of Object.entries(SURFACE_FEATURE_FLAGS))
    if (ext.flags?.[flag] !== true)
      for (const b of getSurfaceBaseModels(key)) baseModelStates.set(b, { state: 'hidden' });

  const states = surfaceGates(baseModelStates);
  const hiddenSurfaces = [...states].filter(([, r]) => r.state === 'hidden').map(([key]) => key);
  const compatibleSurfaces = surfacesFor(workflow).filter((key) => !hiddenSurfaces.includes(key));
  const surfaceStates: GateItemState[] = compatibleSurfaces.flatMap((key) => {
    const r = states.get(key);
    return r && r.state !== 'hidden' ? [{ key, state: r.state, message: r.message }] : [];
  });
  const gated = [...baseModelStates];
  return {
    compatibleSurfaces,
    hiddenSurfaces,
    surfaceStates,
    hiddenBaseModels: gated.filter(([, r]) => r.state === 'hidden').map(([key]) => key),
    /** Disabled or member-only: refused on submit, with the rule's message. */
    disabledBaseModels: gated
      .filter(([, r]) => r.state !== 'hidden')
      .map(([key, r]) => ({ key, message: r.message })),
  };
}

/**
 * The workflow → base model sync, as a pure function: a base model the workflow doesn't offer
 * redirects to the workflow's default base model when its surface is usable, else to the first
 * usable surface. `usable` is the offered surfaces minus the gated ones: without it the fallback
 * could land on a disabled one, which the output then refuses.
 */
export function resolveCompatibleBaseModel(
  workflow: string,
  baseModel: string,
  usable: readonly string[]
): string {
  if (isWorkflowAvailableFor(workflow, baseModel)) return baseModel;
  const fallback = getDefaultBaseModelForWorkflow(workflow);
  if (fallback && usable.includes(getSurfaceKeyFor(fallback) ?? '')) return fallback;
  return resolveBaseModel(usable[0]) ?? fallback ?? baseModel;
}

/** Whether the surface/model pair surfaces the `enhancedCompatibility` toggle. */
export function supportsEnhancedCompatibility(surface: string, modelId?: number): boolean {
  return EXPERIMENTAL_MODE_SUPPORTED_SURFACES.includes(surface) && modelId !== fluxUltraAirId;
}

/**
 * Whether the given surface/model pair qualifies for the 2-for-1 quantity bonus. Not an engine
 * test — see SDCPP_SUPPORTED_SURFACES.
 */
export function supportsSdcpp(surface: string, modelId?: number): boolean {
  if (!SDCPP_SUPPORTED_SURFACES.includes(surface)) return false;
  return modelId === undefined || !SDCPP_EXCLUDED_MODEL_IDS.includes(modelId);
}
