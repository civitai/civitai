import type { ModelType } from '@civitai/db-schema/enums';
import type {
  SamplingMode,
  ResolvedGenerationSettings,
  OutputType,
  Sampling,
} from '../catalogue/explicit/model';
import { catalogue, data, getBaseModel } from './catalogue';

export type AddonLevel = 'full' | 'partial';

/**
 * The generation settings: the checkpoint the form starts on, whether it is locked to it,
 * API-only, experimental, and the output types it is the default base model for (`defaultFor`). Null where it does not generate. Replaces `getEcosystemDefaults`'
 * model and lock, `isEcosystemExperimental` and the self-hosted list.
 */
export function getGenerationSettings(key: string): ResolvedGenerationSettings | null {
  const b = getBaseModel(key);
  return b ? catalogue.generationSettings(b.id) : null;
}

/**
 * The base models generating on Civitai's own workers rather than an external provider's API: what
 * the self-hosted toggle switches off.
 */
export const selfHostedBaseModels: readonly string[] = data.baseModelSupport.flatMap((r) =>
  r.support === 'generation' && !catalogue.generationSettings(r.baseModelId)?.apiOnly
    ? [catalogue.baseModel(r.baseModelId).key]
    : []
);

/**
 * What the generator calls a base model: its own label where a grouped picker entry lists it
 * ("LTX Video 2" for LTXV2), else its name. Replaces the child ecosystems' `displayName`.
 */
export function getGeneratorLabel(key: string): string {
  const b = getBaseModel(key);
  if (!b) return key;
  return catalogue.generationSettings(b.id)?.label ?? catalogue.name(b.id);
}

/** The base model the generator opens on for an output type. Replaces the hubs' literals. */
export function getDefaultBaseModel(outputType: OutputType): string | undefined {
  const row = data.baseModelSupport.find(
    (r) => r.support === 'generation' && r.settings.defaultFor?.includes(outputType)
  );
  return row && catalogue.baseModel(row.baseModelId).key;
}

/** Only the default checkpoint may generate. Replaces `isModelLockedBaseModel`. */
export function isModelLocked(key: string): boolean {
  return !!getGenerationSettings(key)?.modelLocked;
}

/**
 * How add-ons of `modelType` made for `addonKey` work on a checkpoint of `checkpointKey`: full,
 * partial, or not at all (null). Replaces
 * `getResourceGenerationSupport`, `getResourceEcosystemCompatibility` and `getGenerationSupport`.
 */
export function getAddonLevel(
  checkpointKey: string,
  addonKey: string,
  modelType: ModelType
): AddonLevel | null {
  const c = getBaseModel(checkpointKey);
  const a = getBaseModel(addonKey);
  return c && a ? catalogue.addonLevel(a.id, c.id, modelType) : null;
}

/** Add-on base models for a checkpoint, by level. Replaces `getCompatibleBaseModels`. */
export function getCompatibleAddonBaseModels(
  checkpointKey: string,
  modelType: ModelType
): { full: string[]; partial: string[] } {
  const c = getBaseModel(checkpointKey);
  return c ? catalogue.compatibleAddons(c.id, modelType) : { full: [], partial: [] };
}

type ResourceLike = { baseModel?: string; model: { type: string } };

/**
 * Whether a resource can be used with a checkpoint of `checkpointKey`. A resource with no base
 * model, or one the catalogue does not know, passes.
 */
function isResourceCompatible(checkpointKey: string, r: ResourceLike): boolean {
  if (!getBaseModel(r.baseModel)) return true;
  return getAddonLevel(checkpointKey, r.baseModel!, r.model.type as ModelType) !== null;
}

/** Replaces `areResourcesCompatible`. */
export function areResourcesCompatible(checkpointKey: string, resources: ResourceLike[]): boolean {
  return resources.every((r) => isResourceCompatible(checkpointKey, r));
}

/** Replaces `filterCompatibleResources`. */
export function filterCompatibleResources<T extends ResourceLike & { id: number }>(
  checkpointKey: string,
  resources: T[],
  excludeIds?: Set<number>
): T[] {
  return resources.filter((r) => !excludeIds?.has(r.id) && isResourceCompatible(checkpointKey, r));
}

/**
 * Add-on base models a checkpoint offers, per add-on type it generates with. Replaces
 * `getGenerationBaseModelResourceOptions` (and `getGenerationBaseModels`), keyed by the
 * checkpoint's base model rather than its ecosystem.
 */
export function getAddonOptions(
  checkpointKey: string
): { type: ModelType; full: string[]; partial: string[] }[] {
  const c = getBaseModel(checkpointKey);
  const row =
    c && data.baseModelSupport.find((r) => r.baseModelId === c.id && r.support === 'generation');
  if (!c || !row || !catalogue.isSupported(c.id, 'generation')) return [];
  return row.modelTypes
    .map((type) => {
      const { full, partial } = catalogue.compatibleAddons(c.id, type);
      return {
        type,
        full,
        partial: partial.filter((key) => !getBaseModel(key)?.hidden),
      };
    })
    .filter((o) => o.full.length || o.partial.length);
}

/** Every default checkpoint version, for prefetching. Replaces `allEcosystemDefaultVersionIds`. */
export const allDefaultVersionIds: readonly number[] = [
  ...new Set(
    data.baseModelSupport.flatMap((r) =>
      r.support === 'generation' && r.settings.defaultVersionId ? [r.settings.defaultVersionId] : []
    )
  ),
];

/**
 * Base models that generate this output type. Replaces `getGenerationEcosystemsForMediaType`,
 * which answers ecosystems.
 */
export function getGeneratingBaseModels(outputType: OutputType): string[] {
  return data.baseModel
    .filter((b) => catalogue.isSupported(b.id, 'generation') && b.mediaTypes.includes(outputType))
    .map((b) => b.key);
}

/**
 * The sampling modes a checkpoint of this base model can take, each with the band the generation
 * then uses (its build's, which a LoRA's own band overrides) and the LoRA it starts on, if any.
 */
export function getSamplingModes(
  checkpointKey: string
): { mode: SamplingMode; sampling: Sampling; defaultLoraVersionId?: number }[] {
  const c = getBaseModel(checkpointKey);
  if (!c) return [];
  return data.baseModelSamplingMode.flatMap((m) => {
    const sampling =
      m.baseModelId === c.id && data.baseModel.find((b) => b.id === m.buildId)?.settings.sampling;
    if (!sampling) return [];
    return [
      {
        mode: m.mode,
        sampling,
        ...(m.defaultLoraVersionId != null && { defaultLoraVersionId: m.defaultLoraVersionId }),
      },
    ];
  });
}
