import {
  allBaseModels,
  baseModelsOfEcosystem,
  getBaseModelName,
  getFamilyBaseModels,
  getLegacyEcosystemKey,
  getSurfaces,
} from '@civitai/shared/basemodel';

/**
 * Base models grouped the way people name them ("SDXL", "Pony", "Flux"); what a user saves as
 * their preferred base models.
 *
 * Hand-kept: the surface families are publishers (Stability AI holds SD 1.x and SDXL), so SD 1.x,
 * SDXL, Illustrious and NoobAI are named by old ecosystem key instead. A lineage given as a family
 * (`family:<id>`) covers a new surface in that family with no edit here.
 */
type LineageDef = { key: string; label: string } & (
  | { family: string }
  | { ecosystemKeys: string[] }
);

const lineageDefs: LineageDef[] = [
  { key: 'flux', label: 'Flux', family: 'family:1' },
  { key: 'krea', label: 'Krea', family: 'family:20' },
  { key: 'sd1', label: 'SD 1.x', ecosystemKeys: ['SD1'] },
  { key: 'sd2', label: 'SD 2.x', ecosystemKeys: ['SD2'] },
  { key: 'sd3', label: 'SD 3', ecosystemKeys: ['SD3', 'SD3_5M'] },
  { key: 'sdxl', label: 'SDXL', ecosystemKeys: ['SDXL', 'SDXLDistilled'] },
  { key: 'pony', label: 'Pony', family: 'family:9' },
  { key: 'illustrious', label: 'Illustrious', ecosystemKeys: ['Illustrious'] },
  { key: 'noobai', label: 'NoobAI', ecosystemKeys: ['NoobAI'] },
  { key: 'wan', label: 'Wan', family: 'family:5' },
  { key: 'qwen', label: 'Qwen', family: 'family:10' },
  { key: 'z-image', label: 'Z Image', family: 'family:11' },
  { key: 'ltx', label: 'LTX Video', family: 'family:16' },
  { key: 'hidream', label: 'HiDream', family: 'family:19' },
];

export type BaseModelLineage = { key: string; label: string; baseModels: string[] };

/**
 * The rest, one lineage per old ecosystem key: users have saved `eco:<key>` preferences, so the
 * keys stay the old ones. A split family's own key is labelled with its base model's name.
 */
function singleLineages(claimed: Set<string>): BaseModelLineage[] {
  const singles = new Map<string, BaseModelLineage>();
  for (const surface of getSurfaces()) {
    for (const baseModel of surface.baseModels) {
      const legacyKey = getLegacyEcosystemKey(baseModel);
      if (!legacyKey || claimed.has(baseModel)) continue;
      const key = `eco:${legacyKey}`;
      const label = legacyKey === surface.key ? surface.name : getBaseModelName(baseModel);
      if (!singles.has(key)) singles.set(key, { key, label, baseModels: [] });
      singles.get(key)!.baseModels.push(baseModel);
    }
  }
  // On no surface (not in the generator), so no ecosystem key to group it by.
  for (const { key: baseModel, surfaceId } of allBaseModels) {
    if (surfaceId !== null || claimed.has(baseModel)) continue;
    const key = `eco:${baseModel}`;
    singles.set(key, { key, label: getBaseModelName(baseModel), baseModels: [baseModel] });
  }
  return [...singles.values()];
}

function buildLineages() {
  const named = lineageDefs.map(({ key, label, ...def }) => ({
    key,
    label,
    baseModels:
      'family' in def
        ? getFamilyBaseModels(def.family)
        : def.ecosystemKeys.flatMap(baseModelsOfEcosystem),
  }));
  const claimed = new Set(named.flatMap((l) => l.baseModels));
  return [...named, ...singleLineages(claimed)].filter((l) => l.baseModels.length > 0);
}

/** Every lineage with at least one base model, the named ones first. */
export const baseModelLineages = buildLineages();
export const baseModelLineageByKey = new Map(baseModelLineages.map((l) => [l.key, l]));

/**
 * The base-model names a saved preference stands for, hidden ones included: hidden only stops new
 * uploads, and models and images published on them before still belong to the lineage.
 */
export function resolvePreferredBaseModels(keys: string[]) {
  const lineages = keys.map((k) => baseModelLineageByKey.get(k)).filter((l) => !!l);
  const baseModels = [...new Set(lineages.flatMap((l) => l.baseModels))];
  return { baseModels, labels: lineages.map((l) => l.label) };
}
