import type { OutputType } from '../catalogue/explicit/model';
import { catalogue, data, getBaseModel } from './catalogue';
import { getGeneratingBaseModels } from './generation';

export type SurfaceFamily = { key: string; name: string; description: string | null };
export type Surface = {
  /** Also the generator's per-user settings bucket. */
  key: string;
  name: string;
  description: string | null;
  family: SurfaceFamily | null;
  baseModels: string[];
  defaultBaseModel: string | null;
  compatible: boolean;
};

const surfaceById = new Map(data.surface.map((s) => [s.id, s]));
const surfaceByKey = new Map(data.surface.map((s) => [s.key, s]));
const baseModelByLegacyKey = new Map(
  data.baseModel.flatMap((b) => (b.legacyEcosystemKey ? [[b.legacyEcosystemKey, b.key]] : []))
);
const baseModelsByAir = new Map<string, string[]>();
for (const b of data.baseModel)
  baseModelsByAir.set(b.air, [...(baseModelsByAir.get(b.air) ?? []), b.key]);
const keyOf = (id: number | null) => (id === null ? null : catalogue.baseModel(id).key);

function familyOf(parentId: number | null): SurfaceFamily | null {
  const f = parentId === null ? undefined : surfaceById.get(parentId);
  return f ? { key: f.key, name: f.name, description: f.description } : null;
}

function baseModelsOf(surfaceId: number): string[] {
  return data.baseModel
    .filter((b) => b.surfaceId === surfaceId)
    .sort((a, b) => a.id - b.id)
    .map((b) => b.key);
}

/** The surface families, by name. Replaces `ecosystemFamilies` as the picker reads it. */
export function getSurfaceFamilies(): SurfaceFamily[] {
  return catalogue
    .familiesInOrder()
    .map((s) => ({ key: s.key, name: s.name, description: s.description }));
}

/**
 * The surfaces the picker lists, in order: those `isCompatible` accepts first, then the rest,
 * each in picker order. With an output type, only surfaces listing a base model that generates
 * it. Replaces `getEcosystemDisplayItems`.
 */
export function getSurfaces(
  options: { outputType?: OutputType; isCompatible?: (surface: Surface) => boolean } = {}
): Surface[] {
  const { outputType, isCompatible } = options;
  const generating = outputType ? new Set(getGeneratingBaseModels(outputType)) : null;
  const surfaces = catalogue
    .entriesInOrder()
    .map((s) => ({
      key: s.key,
      name: s.name,
      description: catalogue.surfaceDescription(s.key),
      family: familyOf(s.parentId),
      baseModels: baseModelsOf(s.id),
      defaultBaseModel: keyOf(s.defaultBaseModelId),
      compatible: true,
    }))
    .filter((s) => !generating || s.baseModels.some((k) => generating.has(k)));
  for (const s of surfaces) s.compatible = isCompatible ? isCompatible(s) : true;
  return [...surfaces.filter((s) => s.compatible), ...surfaces.filter((s) => !s.compatible)];
}

/** One surface by key. Replaces `getEcosystemGroupByKey`. */
export function getSurface(key: string): Surface | undefined {
  return getSurfaces().find((s) => s.key === key);
}

/**
 * The base model a saved `baseModel` or `ecosystem` value names. New generations record a base
 * model key; older params, image metadata and presets an ecosystem key: a base model's
 * `legacyEcosystemKey`, a surface key (its default base model) or the AIR of one base model.
 * Undefined otherwise. Old and new values can coincide (`Anima`) and resolve alike. Replaces the
 * ecosystem lookups in `inferBaseModel`.
 */
export function resolveBaseModel(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  if (getBaseModel(value)) return value;
  const legacy = baseModelByLegacyKey.get(value);
  if (legacy) return legacy;
  const surface = surfaceByKey.get(value);
  if (surface) return keyOf(surface.defaultBaseModelId) ?? undefined;
  const byAir = baseModelsByAir.get(value.toLowerCase());
  return byAir?.length === 1 ? byAir[0] : undefined;
}

/** The key of the surface listing a base model, without building the surface list. */
export function getSurfaceKeyFor(baseModelKey: string): string | undefined {
  const surfaceId = getBaseModel(baseModelKey)?.surfaceId;
  return surfaceId ? surfaceById.get(surfaceId)?.key : undefined;
}

/** The surface listing a base model. */
export function getSurfaceFor(baseModelKey: string): Surface | undefined {
  const key = getSurfaceKeyFor(baseModelKey);
  return key ? getSurface(key) : undefined;
}
