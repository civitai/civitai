import { defineGraph } from 'form-graph';
import {
  samplingModes,
  getSamplingModes,
  getAddonOptions,
  type SamplingMode,
} from '@civitai/shared/basemodel2';
import { TURBO_VARIANT_MODEL_TYPES } from '~/shared/constants/generation.constants';
import type { GenerationResource } from '~/shared/types/generation.types';
import { asResourceValue, defaultStrength } from '~/shared/utils/resource.utils';
import {
  resourceInputSchema,
  resourceSchema,
  resourcesDef,
  sliderDef,
  type ResourceData,
  type ResourceSelectOption,
  type ResourcesMeta,
  withLegacyTurbo,
} from './defs';
import { modelIdOf, perModelScope, perModelSlider } from './shared';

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

/** A LoRA of one of these modes, or the remembered turbo pick, which may not be hydrated yet. */
const isSamplingModeOf =
  (modes: readonly SamplingMode[], pickId?: number) => (resource: unknown) => {
    const mode = samplingModeOf(resource);
    if (mode) return modes.includes(mode);
    return pickId != null && (resource as ResourceData | undefined)?.id === pickId;
  };

/** The last to arrive wins: a sampling mode LoRA brought in by any route replaces the one before it. */
function activeSamplingMode(
  resources: readonly unknown[] | undefined,
  modes: readonly SamplingMode[],
  pickId?: number
): ResourceData | undefined {
  if (!resources) return undefined;
  const isModeLora = isSamplingModeOf(modes, pickId);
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
  /** What switching Turbo on adds: the last pick for this checkpoint, else its default. */
  turboPick: ResourceData | undefined;
  /** What it adds instead when the pick can't be generated with: the base model's default. */
  turboDefault: ResourceData | undefined;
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
  turboLora: ResourceData | undefined;
}) {
  const { baseModel, model, limit, modes, turboLora } = opts;
  const modeKeys = modes.map((m) => m.mode);
  const pickId = turboLora?.id;
  const isModeLora = isSamplingModeOf(modeKeys, pickId);
  const turboDefault = catalogueTurboLora(baseModel, model);
  const loraOptions = samplingModeLoraOptions(baseModel, model);
  const def = withoutSamplingModeLoras({ baseModel, limit });
  return {
    ...def,
    meta: (value: ResourceData[] | undefined) => {
      const resources = value ?? [];
      const base = def.meta(resources);
      const active = activeSamplingMode(resources, modeKeys, pickId);
      return {
        ...base,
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
          turboPick: modeKeys.includes('turbo')
            ? turboLora ?? defaultTurboLora(baseModel, model)
            : undefined,
          turboDefault: modeKeys.includes('turbo') ? turboDefault : undefined,
        } satisfies ResourcesSamplingModeMeta,
      };
    },
    // One sampling mode LoRA at most: the row has one slot.
    correct: (value: ResourceData[]) => {
      const corrected = def.correct(value);
      const resources = corrected ? (corrected.value as ResourceData[]) : value;
      const active = activeSamplingMode(resources, modeKeys, pickId);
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

/**
 * Hides every sampling mode LoRA from the plain picker: they apply only through the sampling mode
 * row, and on a few-step build such as Anima Turbo one would distil twice. One brought in by a
 * remix is not removed.
 */
function withoutSamplingModeLoras(opts: { baseModel: string; limit: number }) {
  const def = resourcesDef(opts);
  return {
    ...def,
    meta: (value: ResourceData[] | undefined) => {
      const base = def.meta(value ?? []);
      return { ...base, options: { ...base.options, excludeSamplingModes: [...samplingModes] } };
    },
  };
}

const samplingModeResources = ({
  _ext,
  turboLora,
}: {
  _ext: ResourceBlockNeeds;
  turboLora?: ResourceData;
}) => {
  const base = { baseModel: _ext.baseModel, limit: _ext.limits.maxResources };
  const modes = samplingModesFor(_ext.baseModel, _ext.model);
  if (modes.length)
    return samplingModeResourcesDef({ ...base, model: _ext.model, modes, turboLora });
  return withoutSamplingModeLoras(base);
};

/** A LoRA by id, before it is hydrated; a strength left unset defers to the LoRA's own default. */
const loraValue = (id: number, strength?: number): ResourceData => ({
  id,
  model: { type: 'LORA' },
  ...(strength != null ? { strength } : {}),
});

function catalogueTurboLora(baseModel: string, model: unknown): ResourceData | undefined {
  const id = samplingModesFor(baseModel, model).find(
    (m) => m.mode === 'turbo'
  )?.defaultLoraVersionId;
  return id != null ? loraValue(id) : undefined;
}

/** The checkpoint's own turbo LoRA (its version settings), else the catalogue's. */
function defaultTurboLora(baseModel: string, model: unknown): ResourceData | undefined {
  const own = (
    model as { settings?: { turboLora?: { id: number; strength?: number } } } | undefined
  )?.settings?.turboLora;
  return own ? loraValue(own.id, own.strength) : catalogueTurboLora(baseModel, model);
}

const turboLoraInput = resourceInputSchema.optional();
const turboLoraOutput = resourceSchema.optional();

/**
 * The last turbo LoRA used with this checkpoint, so switching Turbo on adds it again. Kept under the
 * previous release's `turboLora` key and scope, so a pick survives the deploy and a rollback. Never
 * sent: the request carries the LoRA in `resources`.
 */
const turboLoraDef = ({ _ext }: { _ext: ResourceBlockNeeds }) =>
  samplingModesFor(_ext.baseModel, _ext.model).some((m) => m.mode === 'turbo')
    ? {
        input: turboLoraInput,
        output: turboLoraOutput,
        default: defaultTurboLora(_ext.baseModel, _ext.model),
        toOutput: () => undefined,
        scope: perModelScope({ model: _ext.model }),
      }
    : null;

type TurboState = {
  baseModel?: string;
  model?: unknown;
  turboLora?: ResourceData;
  resources?: unknown;
};

/**
 * `resources` and the remembered turbo pick, which follows whichever turbo LoRA arrives in it. A
 * checkpoint switch swaps the active turbo LoRA only when it is the old checkpoint's default (a Base
 * build's distill is wrong on an SFT one); any other stays, and a patch that brings its own
 * resources (a remix) wins.
 */
export const samplingModeBlock = defineGraph<ResourceBlockNeeds>()
  .field('turboLora', turboLoraDef)
  .field('resources', samplingModeResources)
  .effect({
    resources: (value: unknown, { next }: { next: TurboState }) => {
      if (!Array.isArray(value)) return;
      const active = activeSamplingMode(value, ['turbo'], next.turboLora?.id);
      return active && active.id !== next.turboLora?.id ? { turboLora: active } : undefined;
    },
    model: (
      model: unknown,
      {
        patch,
        state,
        next,
      }: { patch: Readonly<Record<string, unknown>>; state: TurboState; next: TurboState }
    ) => {
      const resources = next.resources;
      if ('resources' in patch || !Array.isArray(resources)) return;
      const old = state.turboLora;
      const oldDefault = defaultTurboLora(state.baseModel ?? '', state.model);
      if (!old || old.id !== oldDefault?.id) return;
      const active = activeSamplingMode(resources, ['turbo'], old.id);
      if (!active || active.id !== old.id) return;
      const fresh = defaultTurboLora(next.baseModel ?? '', model);
      if (!fresh || fresh.id === active.id) return;
      const existing = resources.find((r) => r !== active && (r as ResourceData).id === fresh.id);
      const rest = resources.filter((r) => r !== active && r !== existing);
      // Tagged, `turbo` too for the previous release: an untagged entry is recognised by the
      // remembered pick, which is still the old checkpoint's here.
      const lora = { ...((existing as ResourceData) ?? fresh), samplingMode: 'turbo', turbo: true };
      return { resources: [...rest, lora], turboLora: fresh };
    },
  });

type SamplingModeLoraToAdd =
  | { status: 'loading' }
  | { status: 'ready' | 'fallback'; lora: ResourceData }
  | { status: 'unavailable' };

/** What switching the option on adds: the pick once hydrated, else the base model's default when the pick can't be generated with. */
export function samplingModeLoraToAdd(args: {
  pick: ResourceData;
  hydrated: GenerationResource | undefined;
  loading: boolean;
  fallback: ResourceData | undefined;
  fallbackHydrated: GenerationResource | undefined;
}): SamplingModeLoraToAdd {
  const { pick, hydrated, loading, fallback, fallbackHydrated } = args;
  if (loading) return { status: 'loading' };
  if (hydrated && hydrated.canGenerate !== false)
    return { status: 'ready', lora: asResourceValue(hydrated, pick.strength) as ResourceData };
  if (!fallback || fallback.id === pick.id) return { status: 'unavailable' };
  if (!fallbackHydrated || fallbackHydrated.canGenerate === false) return { status: 'unavailable' };
  return {
    status: 'fallback',
    lora: {
      ...(asResourceValue(fallbackHydrated) as ResourceData),
      strength: defaultStrength(fallbackHydrated),
    },
  };
}

type SamplingModeSliderCtx = {
  _ext: { baseModel: string; model?: unknown };
  resources?: readonly unknown[];
};

/**
 * With a sampling mode LoRA on, the slider keeps the graph's range, widened to take in the mode's
 * band (catalogue) and never narrowed: bands are advisory. It recommends the LoRA's own band,
 * clamped to that range since it is uploader-supplied, or else the mode's.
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
    .use(samplingModeBlock)
    .field('cfgScale', slider(opts.cfgScale, 'cfgScale'))
    .field('steps', slider(opts.steps, 'steps'));
}
