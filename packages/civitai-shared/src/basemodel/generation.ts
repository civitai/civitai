import type { ModelType } from '@civitai/db-schema/enums';
import type {
  SamplingMode,
  ResolvedGenerationSettings,
  OutputType,
  Sampling,
} from '../catalogue/explicit/model';
import { catalogue, data, getBaseModel } from './catalogue';
import { isCatchAllBaseModel } from './base-models';
import { resolveBaseModel } from './surfaces';

export { getGeneratingBaseModels } from './catalogue';

export type AddonLevel = 'full' | 'partial';

/**
 * The generation settings: the checkpoint the form starts on, whether it is locked to it,
 * API-only, experimental, and the output types it is the default base model for (`defaultFor`).
 * Null where it does not generate.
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

/** The base model the generator opens on for an output type. */
export function getDefaultBaseModel(outputType: OutputType): string | undefined {
  const row = data.baseModelSupport.find(
    (r) => r.support === 'generation' && r.settings.defaultFor?.includes(outputType)
  );
  return row && catalogue.baseModel(row.baseModelId).key;
}

/** Only the default checkpoint may generate. */
export function isModelLocked(key: string): boolean {
  return !!getGenerationSettings(key)?.modelLocked;
}

/**
 * How add-ons of `modelType` made for `addonKey` work on a checkpoint of `checkpointKey`: full,
 * partial, or not at all (null).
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

/**
 * How add-ons of `modelType` made for `addonKey` work on a checkpoint of `checkpointKey` by their
 * fit alone, whether or not either generates on Civitai: for judging off-site work, such as a
 * challenge entry. The generator asks `getAddonLevel`.
 */
export function getFitLevel(
  checkpointKey: string,
  addonKey: string,
  modelType: ModelType
): AddonLevel | null {
  const c = getBaseModel(checkpointKey);
  const a = getBaseModel(addonKey);
  return c && a ? catalogue.fitLevel(a.id, c.id, modelType) : null;
}

const addonTargets = new Map<string, string[]>();

/** The checkpoint base models add-ons of `modelType` made for `addonKey` generate on. */
export function getAddonTargets(addonKey: string, modelType: ModelType): string[] {
  const a = getBaseModel(addonKey);
  if (!a) return [];
  const cacheKey = `${a.id}|${modelType}`;
  let targets = addonTargets.get(cacheKey);
  if (!targets) {
    targets = data.baseModel
      .filter((c) => catalogue.addonLevel(a.id, c.id, modelType) !== null)
      .map((c) => c.key);
    addonTargets.set(cacheKey, targets);
  }
  return [...targets];
}

/** Add-on base models for a checkpoint, by level. */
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

export function areResourcesCompatible(checkpointKey: string, resources: ResourceLike[]): boolean {
  return resources.every((r) => isResourceCompatible(checkpointKey, r));
}

export function filterCompatibleResources<T extends ResourceLike & { id: number }>(
  checkpointKey: string,
  resources: T[],
  excludeIds?: Set<number>
): T[] {
  return resources.filter((r) => !excludeIds?.has(r.id) && isResourceCompatible(checkpointKey, r));
}

/**
 * Add-on base models a checkpoint offers, per add-on type it generates with, keyed by the
 * checkpoint's base model.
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

/**
 * `getAddonOptions` over several checkpoint base models, merged per add-on type in first-seen
 * order. A base model can be in both `full` and `partial` when the checkpoints disagree.
 */
export function getMergedAddonOptions(
  checkpointKeys: string[],
  { skipCheckpoint = false }: { skipCheckpoint?: boolean } = {}
): { type: ModelType; full: string[]; partial: string[] }[] {
  const byType = new Map<ModelType, { full: Set<string>; partial: Set<string> }>();
  for (const option of checkpointKeys.flatMap(getAddonOptions)) {
    if (skipCheckpoint && option.type === 'Checkpoint') continue;
    const entry = byType.get(option.type) ?? { full: new Set(), partial: new Set() };
    option.full.forEach((b) => entry.full.add(b));
    option.partial.forEach((b) => entry.partial.add(b));
    byType.set(option.type, entry);
  }
  return [...byType].map(([type, { full, partial }]) => ({
    type,
    full: [...full],
    partial: [...partial],
  }));
}

export const allDefaultVersionIds: readonly number[] = [
  ...new Set(
    data.baseModelSupport.flatMap((r) =>
      r.support === 'generation' && r.settings.defaultVersionId ? [r.settings.defaultVersionId] : []
    )
  ),
];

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

/**
 * The base model a set of resources implies, for a remix or an old image with no base model of its
 * own: the checkpoint's, else the resources' own base model that most of them generate on
 * (`getAddonLevel`), the first on a tie. Other and unknown base models are no candidates; old
 * ecosystem keys resolve.
 */
export function getBaseModelFromResources<T extends { modelType: ModelType; baseModel: string }>(
  resources: T[]
): string | undefined {
  // A version carries a base model key, which can also be a surface key (LTXV).
  const keyOf = (v: string) => (getBaseModel(v) ? v : resolveBaseModel(v));
  const checkpoint = resources.find((r) => r.modelType === 'Checkpoint');
  if (checkpoint) return keyOf(checkpoint.baseModel);
  const resolved = resources.map((r) => ({ ...r, key: keyOf(r.baseModel) }));
  const candidates = [
    ...new Set(resolved.flatMap((r) => (r.key && !isCatchAllBaseModel(r.key) ? [r.key] : []))),
  ];
  let best: string | undefined;
  let bestScore = 0;
  for (const candidate of candidates) {
    const score = resolved.filter(
      (r) => r.key && getAddonLevel(candidate, r.key, r.modelType) !== null
    ).length;
    if (!best || score > bestScore) [best, bestScore] = [candidate, score];
  }
  return best;
}
