import { defineGraph } from 'form-graph';
import {
  acceleratorKinds,
  getAccelerators,
  getAddonOptions,
  isAccelerated,
  type AcceleratorKind,
} from '@civitai/shared/basemodel2';
import { TURBO_VARIANT_MODEL_TYPES } from '~/shared/constants/generation.constants';
import {
  resourcesDef,
  sliderDef,
  type ResourceData,
  type ResourceSelectOption,
  type ResourcesMeta,
} from './defs';
import { modelIdOf, perModelSlider } from './shared';

export type AcceleratorOption = ReturnType<typeof getAccelerators>[number];

type SliderOpts = Parameters<typeof sliderDef>[0];
type SamplingKey = 'steps' | 'cfgScale';

/** The checkpoint's base model: the hydrated model's, else the selection. */
const checkpointBaseModel = (baseModel: string, model: unknown) =>
  (model as ResourceData | undefined)?.baseModel ?? baseModel;

export function acceleratorsFor(baseModel: string, model: unknown): AcceleratorOption[] {
  return getAccelerators(checkpointBaseModel(baseModel, model));
}

export const acceleratorKindOf = (resource: unknown): AcceleratorKind | undefined =>
  (resource as ResourceData | null | undefined)?.accelerator;

const isAcceleratorOf = (kinds: readonly AcceleratorKind[]) => (resource: unknown) => {
  const kind = acceleratorKindOf(resource);
  return !!kind && kinds.includes(kind);
};

/** The last to arrive wins: an accelerator LoRA brought in by any route replaces the one before it. */
function activeAccelerator(
  resources: readonly unknown[] | undefined,
  kinds: readonly AcceleratorKind[]
): ResourceData | undefined {
  if (!resources) return undefined;
  const isAccelerator = isAcceleratorOf(kinds);
  for (let i = resources.length - 1; i >= 0; i--) {
    if (isAccelerator(resources[i])) return resources[i] as ResourceData;
  }
  return undefined;
}

/** LoRAs of the types an accelerator can be, from the base models the fit rows load on the checkpoint. */
function acceleratorLoraOptions(baseModel: string, model: unknown): ResourceSelectOption[] {
  return getAddonOptions(checkpointBaseModel(baseModel, model))
    .filter((o) => TURBO_VARIANT_MODEL_TYPES.includes(o.type))
    .map((o) => ({ type: o.type, baseModels: o.full, partialSupport: o.partial }));
}

/** What the accelerator row reads and writes. An accelerator LoRA in `resources` is the option on. */
export interface ResourcesAcceleratorMeta {
  accelerators: AcceleratorOption[];
  /** No free slot to turn one on. */
  full: boolean;
  active: ResourceData | undefined;
  activeKind: AcceleratorKind | undefined;
  withoutAccelerator: ResourceData[];
  /** The picker for the LoRA, before it is pinned to a kind. */
  options: ResourcesMeta['options'];
}

/** The resources meta's accelerator part; undefined where the checkpoint takes none. */
export const acceleratorMetaOf = (meta: unknown) =>
  (meta as { accelerator?: ResourcesAcceleratorMeta } | undefined)?.accelerator;

/**
 * The Additional Resources list beside the accelerator row: its LoRA is the row's, so the list
 * neither shows it nor may drop it, and it takes one of the slots.
 */
export function additionalResources<T>(
  accelerator: ResourcesAcceleratorMeta | undefined,
  value: T[] | undefined,
  limit: number | undefined
) {
  const active = accelerator?.active;
  return {
    value: (accelerator ? accelerator.withoutAccelerator : value) as T[] | undefined,
    limit: limit != null && active ? limit - 1 : limit,
    commit: (next: T[]): T[] => (active ? [...next, active as T] : next),
  };
}

function acceleratorResourcesDef(opts: {
  baseModel: string;
  model: unknown;
  limit: number;
  accelerators: AcceleratorOption[];
}) {
  const { baseModel, model, limit, accelerators } = opts;
  const kinds = accelerators.map((a) => a.kind);
  const isAccelerator = isAcceleratorOf(kinds);
  const loraOptions = acceleratorLoraOptions(baseModel, model);
  const def = resourcesDef({ baseModel, limit });
  return {
    ...def,
    meta: (value: ResourceData[] | undefined) => {
      const resources = value ?? [];
      const base = def.meta(resources);
      const active = activeAccelerator(resources, kinds);
      return {
        ...base,
        // The accelerator row owns these.
        options: { ...base.options, excludeAccelerators: kinds },
        accelerator: {
          accelerators,
          full: !active && resources.length >= limit,
          active,
          activeKind: acceleratorKindOf(active),
          withoutAccelerator: resources.filter((r) => !isAccelerator(r)),
          options: {
            canGenerate: true,
            resources: loraOptions,
            excludeIds: active ? [active.id] : [],
          },
        } satisfies ResourcesAcceleratorMeta,
      };
    },
    // One accelerator LoRA at most: two distillations fight, and the row has one slot.
    correct: (value: ResourceData[]) => {
      const corrected = def.correct(value);
      const resources = corrected ? (corrected.value as ResourceData[]) : value;
      const active = activeAccelerator(resources, kinds);
      if (!active || resources.filter(isAccelerator).length < 2) return corrected;
      return {
        value: resources.filter((r) => r === active || !isAccelerator(r)),
        reason: 'accelerator_lora_replaced',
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

function acceleratedResourcesDef(opts: { baseModel: string; limit: number }) {
  const def = resourcesDef(opts);
  return {
    ...def,
    meta: (value: ResourceData[] | undefined) => {
      const base = def.meta(value ?? []);
      return { ...base, options: { ...base.options, excludeAccelerators: [...acceleratorKinds] } };
    },
  };
}

export const acceleratorResources = ({ _ext }: { _ext: ResourceBlockNeeds }) => {
  const base = { baseModel: _ext.baseModel, limit: _ext.limits.maxResources };
  const accelerators = acceleratorsFor(_ext.baseModel, _ext.model);
  if (accelerators.length)
    return acceleratorResourcesDef({ ...base, model: _ext.model, accelerators });
  return isAccelerated(checkpointBaseModel(_ext.baseModel, _ext.model))
    ? acceleratedResourcesDef(base)
    : resourcesDef(base);
};

type AcceleratorSliderCtx = {
  _ext: { baseModel: string; model?: unknown };
  resources?: readonly unknown[];
};

/**
 * With an accelerator LoRA on, the slider keeps the graph's range, widened to take in the target
 * base model's band (catalogue) and never narrowed: bands are advisory. It recommends the LoRA's
 * own band, clamped to that range since it is uploader-supplied, or else the target's.
 */
export const acceleratorSlider =
  (opts: SliderOpts, key: SamplingKey) => (ctx: AcceleratorSliderCtx) => {
    const { _ext, resources } = ctx;
    const accelerators = acceleratorsFor(_ext.baseModel, _ext.model);
    const active = activeAccelerator(
      resources,
      accelerators.map((a) => a.kind)
    );
    const kind = acceleratorKindOf(active);
    const target = accelerators.find((a) => a.kind === kind)?.sampling?.[key];
    const own = active?.recommendedSettings?.[key];
    if (!active || !kind || (!target && !own)) return perModelSlider(opts)(ctx);
    const min = Math.min(opts.min, target?.min ?? opts.min);
    const max = Math.max(opts.max, target?.max ?? opts.max);
    // The finer step, so the target's values stay reachable.
    const step = Math.min(opts.step ?? 1, target?.step ?? opts.step ?? 1);
    const clamp = (v: number) => Math.min(max, Math.max(min, v));
    const band = own
      ? { min: clamp(own.min), max: clamp(own.max), default: clamp(own.default) }
      : target!;
    const modelId = modelIdOf(_ext.model);
    const def = sliderDef({ ...opts, min, max, step, default: band.default });
    return {
      ...def,
      meta: { ...def.meta, recommended: { min: band.min, max: band.max } },
      scope: [...(modelId != null ? [modelId] : []), kind, active.id],
    };
  };

export function comfyResourceBlock(opts: { cfgScale?: SliderOpts; steps?: SliderOpts }) {
  const slider = (sliderOpts: SliderOpts | undefined, key: SamplingKey) =>
    sliderOpts ? acceleratorSlider(sliderOpts, key) : () => null;
  return defineGraph<ResourceBlockNeeds>()
    .field('resources', acceleratorResources)
    .field('cfgScale', slider(opts.cfgScale, 'cfgScale'))
    .field('steps', slider(opts.steps, 'steps'));
}
