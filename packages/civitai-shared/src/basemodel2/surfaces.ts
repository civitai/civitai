import type { OutputType } from '../catalogue/explicit/model';
import {
  catalogue,
  data,
  getBaseModel,
  getBaseModelsByAir,
  getGeneratingBaseModels,
} from './catalogue';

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
const keyOf = (id: number | null) => (id === null ? null : catalogue.baseModel(id).key);

function familyOf(parentId: number | null): SurfaceFamily | null {
  const f = parentId === null ? undefined : surfaceById.get(parentId);
  return f ? { key: f.key, name: f.name, description: f.description } : null;
}

const baseModelsBySurfaceId = new Map<number, string[]>();
for (const b of [...data.baseModel].sort((x, y) => x.id - y.id))
  if (b.surfaceId !== null)
    baseModelsBySurfaceId.set(b.surfaceId, [
      ...(baseModelsBySurfaceId.get(b.surfaceId) ?? []),
      b.key,
    ]);

function baseModelsOf(surfaceId: number): string[] {
  return baseModelsBySurfaceId.get(surfaceId) ?? [];
}

/** The base models a surface lists, in id order. */
export function getSurfaceBaseModels(surfaceKey: string): string[] {
  const surface = surfaceByKey.get(surfaceKey);
  return surface ? baseModelsOf(surface.id) : [];
}

/** The base models on a surface that generate, in id order: a switched-off generation row doesn't count. */
export function getSurfaceGeneratingBaseModels(surfaceKey: string): string[] {
  return getSurfaceBaseModels(surfaceKey).filter((b) =>
    catalogue.isSupported(getBaseModel(b)!.id, 'generation')
  );
}

/**
 * The base models an old ecosystem key names, for stored or received values that still carry one
 * (gate rules and generator messages with no `baseModels`, the self-hosted list from an older
 * server): a split family's own base model, else the base models of the surface with that key that
 * have no key of their own.
 */
export function baseModelsOfEcosystem(key: string): string[] {
  const own = baseModelByLegacyKey.get(key);
  if (own) return [own];
  return getSurfaceBaseModels(key).filter((b) => !getBaseModel(b)?.legacyEcosystemKey);
}

/**
 * The old ecosystem key of a base model, for values written for a release that still reads them
 * (gate rules, presets, params, licence terms): its own legacy key, else its surface's key.
 */
export function getLegacyEcosystemKey(key: string | null | undefined): string | undefined {
  const b = getBaseModel(key);
  if (!b) return undefined;
  return (
    b.legacyEcosystemKey ?? (b.surfaceId === null ? undefined : surfaceById.get(b.surfaceId)?.key)
  );
}

/** Every old ecosystem key a base model answers to, for matching stored values. */
export const legacyEcosystemKeys: readonly string[] = [
  ...new Set(data.baseModel.flatMap((b) => getLegacyEcosystemKey(b.key) ?? [])),
];

const legacyKeyByLowerCase = new Map(legacyEcosystemKeys.map((k) => [k.toLowerCase(), k]));

/**
 * The base models an ecosystem spelling names, ignoring case: an old ecosystem key's (see
 * `baseModelsOfEcosystem`), else those whose AIR it is. For orchestrator `ecosystem` values.
 */
export function baseModelsOfSpelling(spelling: string): string[] {
  const legacyKey = legacyKeyByLowerCase.get(spelling.toLowerCase());
  if (legacyKey) return baseModelsOfEcosystem(legacyKey);
  return getBaseModelsByAir(spelling);
}

const familySurfaces = (familyKey: string) => {
  const family = surfaceByKey.get(familyKey);
  return family ? catalogue.entriesInOrder().filter((s) => s.parentId === family.id) : [];
};

/** The base models of every surface listed under a family (`family:<id>`). */
export function getFamilyBaseModels(familyKey: string): string[] {
  return familySurfaces(familyKey).flatMap((s) => baseModelsOf(s.id));
}

export function getSurfaceFamilies(): SurfaceFamily[] {
  return catalogue
    .familiesInOrder()
    .map((s) => ({ key: s.key, name: s.name, description: s.description }));
}

// Frozen: every caller shares these objects.
const allSurfaces: readonly Surface[] = catalogue.entriesInOrder().map((s) =>
  Object.freeze({
    key: s.key,
    name: s.name,
    description: catalogue.surfaceDescription(s.key),
    family: familyOf(s.parentId),
    baseModels: Object.freeze([...baseModelsOf(s.id)]) as string[],
    defaultBaseModel: keyOf(s.defaultBaseModelId),
    compatible: true,
  })
);
const allSurfaceByKey = new Map(allSurfaces.map((s) => [s.key, s]));

/**
 * The surfaces the picker lists, in order: those `isCompatible` accepts first, then the rest,
 * each in picker order. With an output type, only surfaces listing a base model that generates
 * it.
 */
export function getSurfaces(
  options: { outputType?: OutputType; isCompatible?: (surface: Surface) => boolean } = {}
): Surface[] {
  const { outputType, isCompatible } = options;
  const generating = outputType ? new Set(getGeneratingBaseModels(outputType)) : null;
  const surfaces = generating
    ? allSurfaces.filter((s) => s.baseModels.some((k) => generating.has(k)))
    : allSurfaces;
  if (!isCompatible) return [...surfaces];
  const marked = surfaces.map((s) => ({ ...s, compatible: isCompatible(s) }));
  return [...marked.filter((s) => s.compatible), ...marked.filter((s) => !s.compatible)];
}

export function getSurface(key: string): Surface | undefined {
  return allSurfaceByKey.get(key);
}

/**
 * The base model a saved `baseModel` or `ecosystem` value names. New generations record a base
 * model key; older params, image metadata and presets an ecosystem key: a base model's
 * `legacyEcosystemKey`, a surface key (its default base model) or the AIR of one base model.
 * Undefined otherwise. Old and new values can coincide (`Anima`) and resolve alike. A surface key
 * names its default even where an older base model shares the key (`LTXV`, whose default is a
 * later build): the picker hands its surface key here.
 */
export function resolveBaseModel(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const surfaceDefault = keyOf(surfaceByKey.get(value)?.defaultBaseModelId ?? null);
  if (surfaceDefault) return surfaceDefault;
  if (getBaseModel(value)) return value;
  const legacy = baseModelByLegacyKey.get(value);
  if (legacy) return legacy;
  const byAir = getBaseModelsByAir(value);
  return byAir.length === 1 ? byAir[0] : undefined;
}

/** The key of the surface listing a base model, for any value `resolveBaseModel` reads. */
export function getSurfaceKeyFor(value: string | null | undefined): string | undefined {
  const surfaceId = getBaseModel(resolveBaseModel(value) ?? '')?.surfaceId;
  return surfaceId ? surfaceById.get(surfaceId)?.key : undefined;
}

export function getSurfaceFor(baseModelKey: string): Surface | undefined {
  const key = getSurfaceKeyFor(baseModelKey);
  return key ? getSurface(key) : undefined;
}
