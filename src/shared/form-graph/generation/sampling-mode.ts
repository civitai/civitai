import { defineGraph } from 'form-graph';
import {
  samplingModes,
  getSamplingModes,
  getAddonOptions,
  isSamplingModeTarget,
  type SamplingMode,
} from '@civitai/shared/basemodel2';
import { TURBO_VARIANT_MODEL_TYPES } from '~/shared/constants/generation.constants';
import {
  resourcesDef,
  sliderDef,
  type ResourceData,
  type ResourceSelectOption,
  type ResourcesMeta,
  withLegacyTurbo,
} from './defs';
import { modelIdOf, perModelSlider } from './shared';

export type SamplingModeOption = ReturnType<typeof getSamplingModes>[number];

type SliderOpts = Parameters<typeof sliderDef>[0];
type SamplingKey = 'steps' | 'cfgScale';

/** The checkpoint's base model: the hydrated model's, else the selection. */
const checkpointBaseModel = (baseModel: string, model: unknown) =>
  (model as ResourceData | undefined)?.baseModel ?? baseModel;

export function samplingModesFor(baseModel: string, model: unknown): SamplingModeOption[] {
  return getSamplingModes(checkpointBaseModel(baseModel, model));
}

/** Read through `withLegacyTurbo`: the store keeps a picked or restored resource as it arrived. */
export const samplingModeOf = (resource: unknown): SamplingMode | undefined =>
  (withLegacyTurbo(resource) as ResourceData | null | undefined)?.samplingMode;

const isSamplingModeOf = (modes: readonly SamplingMode[]) => (resource: unknown) => {
  const mode = samplingModeOf(resource);
  return !!mode && modes.includes(mode);
};

/** The last to arrive wins: a sampling mode LoRA brought in by any route replaces the one before it. */
function activeSamplingMode(
  resources: readonly unknown[] | undefined,
  modes: readonly SamplingMode[]
): ResourceData | undefined {
  if (!resources) return undefined;
  const isModeLora = isSamplingModeOf(modes);
  for (let i = resources.length - 1; i >= 0; i--) {
    if (isModeLora(resources[i])) return resources[i] as ResourceData;
  }
  return undefined;
}

/** LoRAs of the types a sampling mode LoRA can be, from the base models the fit rows load on the checkpoint. */
function samplingModeLoraOptions(baseModel: string, model: unknown): ResourceSelectOption[] {
  return getAddonOptions(checkpointBaseModel(baseModel, model))
    .filter((o) => TURBO_VARIANT_MODEL_TYPES.includes(o.type))
    .map((o) => ({ type: o.type, baseModels: o.full, partialSupport: o.partial }));
}

/** What the sampling mode row reads and writes. A sampling mode LoRA in `resources` is the option on. */
export interface ResourcesSamplingModeMeta {
  modes: SamplingModeOption[];
  /** No free slot to turn one on. */
  full: boolean;
  active: ResourceData | undefined;
  activeMode: SamplingMode | undefined;
  withoutSamplingMode: ResourceData[];
  /** The picker for the LoRA, before it is pinned to a mode. */
  options: ResourcesMeta['options'];
}

/** The resources meta's sampling mode part; undefined where the checkpoint takes none. */
export const samplingModeMetaOf = (meta: unknown) =>
  (meta as { samplingMode?: ResourcesSamplingModeMeta } | undefined)?.samplingMode;

/**
 * The Additional Resources list beside the sampling mode row: its LoRA is the row's, so the list
 * neither shows it nor may drop it, and it takes one of the slots.
 */
export function additionalResources<T>(
  samplingMode: ResourcesSamplingModeMeta | undefined,
  value: T[] | undefined,
  limit: number | undefined
) {
  const active = samplingMode?.active;
  return {
    value: (samplingMode ? samplingMode.withoutSamplingMode : value) as T[] | undefined,
    limit: limit != null && active ? limit - 1 : limit,
    commit: (next: T[]): T[] => (active ? [...next, active as T] : next),
  };
}

function samplingModeResourcesDef(opts: {
  baseModel: string;
  model: unknown;
  limit: number;
  modes: SamplingModeOption[];
}) {
  const { baseModel, model, limit, modes } = opts;
  const modeKeys = modes.map((m) => m.mode);
  const isModeLora = isSamplingModeOf(modeKeys);
  const loraOptions = samplingModeLoraOptions(baseModel, model);
  const def = resourcesDef({ baseModel, limit });
  return {
    ...def,
    meta: (value: ResourceData[] | undefined) => {
      const resources = value ?? [];
      const base = def.meta(resources);
      const active = activeSamplingMode(resources, modeKeys);
      return {
        ...base,
        options: { ...base.options, excludeSamplingModes: modeKeys },
        samplingMode: {
          modes,
          full: !active && resources.length >= limit,
          active,
          activeMode: samplingModeOf(active),
          withoutSamplingMode: resources.filter((r) => !isModeLora(r)),
          options: {
            canGenerate: true,
            resources: loraOptions,
            excludeIds: active ? [active.id] : [],
          },
        } satisfies ResourcesSamplingModeMeta,
      };
    },
    // One sampling mode LoRA at most: the row has one slot.
    correct: (value: ResourceData[]) => {
      const corrected = def.correct(value);
      const resources = corrected ? (corrected.value as ResourceData[]) : value;
      const active = activeSamplingMode(resources, modeKeys);
      if (!active || resources.filter(isModeLora).length < 2) return corrected;
      return {
        value: resources.filter((r) => r === active || !isModeLora(r)),
        reason: 'sampling_mode_lora_replaced',
        detail: { kept: active.id },
      };
    },
  };
}

type ResourceBlockNeeds = {
  baseModel: string;
  limits: { maxResources: number };
  model?: unknown;
};

function samplingModeTargetResourcesDef(opts: { baseModel: string; limit: number }) {
  const def = resourcesDef(opts);
  return {
    ...def,
    meta: (value: ResourceData[] | undefined) => {
      const base = def.meta(value ?? []);
      return { ...base, options: { ...base.options, excludeSamplingModes: [...samplingModes] } };
    },
  };
}

export const samplingModeResources = ({ _ext }: { _ext: ResourceBlockNeeds }) => {
  const base = { baseModel: _ext.baseModel, limit: _ext.limits.maxResources };
  const modes = samplingModesFor(_ext.baseModel, _ext.model);
  if (modes.length) return samplingModeResourcesDef({ ...base, model: _ext.model, modes });
  return isSamplingModeTarget(checkpointBaseModel(_ext.baseModel, _ext.model))
    ? samplingModeTargetResourcesDef(base)
    : resourcesDef(base);
};

type SamplingModeSliderCtx = {
  _ext: { baseModel: string; model?: unknown };
  resources?: readonly unknown[];
};

/**
 * With a sampling mode LoRA on, the slider keeps the graph's range, widened to take in the mode's
 * band (the row's own, else its sliders base model's; catalogue) and never narrowed: bands are
 * advisory. It recommends the LoRA's own band, clamped to that range since it is uploader-supplied,
 * or else the mode's.
 */
export const samplingModeSlider =
  (opts: SliderOpts, key: SamplingKey) => (ctx: SamplingModeSliderCtx) => {
    const { _ext, resources } = ctx;
    const modes = samplingModesFor(_ext.baseModel, _ext.model);
    const active = activeSamplingMode(
      resources,
      modes.map((m) => m.mode)
    );
    const mode = samplingModeOf(active);
    const modeBand = modes.find((m) => m.mode === mode)?.sampling?.[key];
    const own = active?.recommendedSettings?.[key];
    if (!active || !mode || (!modeBand && !own)) return perModelSlider(opts)(ctx);
    const min = Math.min(opts.min, modeBand?.min ?? opts.min);
    const max = Math.max(opts.max, modeBand?.max ?? opts.max);
    // The finer step, so the mode's values stay reachable.
    const step = Math.min(opts.step ?? 1, modeBand?.step ?? opts.step ?? 1);
    const clamp = (v: number) => Math.min(max, Math.max(min, v));
    const band = own
      ? { min: clamp(own.min), max: clamp(own.max), default: clamp(own.default) }
      : modeBand!;
    const modelId = modelIdOf(_ext.model);
    const def = sliderDef({ ...opts, min, max, step, default: band.default });
    return {
      ...def,
      meta: { ...def.meta, recommended: { min: band.min, max: band.max } },
      scope: [...(modelId != null ? [modelId] : []), mode, active.id],
    };
  };

export function comfyResourceBlock(opts: { cfgScale?: SliderOpts; steps?: SliderOpts }) {
  const slider = (sliderOpts: SliderOpts | undefined, key: SamplingKey) =>
    sliderOpts ? samplingModeSlider(sliderOpts, key) : () => null;
  return defineGraph<ResourceBlockNeeds>()
    .field('resources', samplingModeResources)
    .field('cfgScale', slider(opts.cfgScale, 'cfgScale'))
    .field('steps', slider(opts.steps, 'steps'));
}
