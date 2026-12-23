import { data } from '../catalogue/explicit/data';
import { CatalogueReader, type BaseModelRow, type OutputType } from '../catalogue/explicit/model';

export { data };
export const catalogue = new CatalogueReader(data);

export function getBaseModel(key: string | null | undefined): BaseModelRow | undefined {
  return key ? catalogue.baseModelByKey(key) : undefined;
}

/** Any base model key, hidden and disabled included: what a stored or received `baseModel` may hold. */
export function isKnownBaseModel(key: string | null | undefined): boolean {
  return !!getBaseModel(key);
}

const baseModelsByAir = new Map<string, string[]>();
for (const b of data.baseModel)
  baseModelsByAir.set(b.air, [...(baseModelsByAir.get(b.air) ?? []), b.key]);

/** The base models whose AIR segment is this one, ignoring case. */
export function getBaseModelsByAir(segment: string): string[] {
  return [...(baseModelsByAir.get(segment.toLowerCase()) ?? [])];
}

// Here rather than in generation.ts, which reads surfaces.ts: surfaces.ts needs it too.
export function getGeneratingBaseModels(outputType: OutputType): string[] {
  return data.baseModel
    .filter((b) => catalogue.isSupported(b.id, 'generation') && b.mediaTypes.includes(outputType))
    .map((b) => b.key);
}
