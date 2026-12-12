import {
  baseModelRecords,
  ecosystemByKey,
  ecosystems,
  type EcosystemRecord,
} from '~/shared/constants/basemodel.constants';

/**
 * Base models grouped the way people name them ("SDXL", "Pony", "Flux"); what a user saves as
 * their preferred base models.
 *
 * Hand-kept: the ecosystem families are publishers (Stability AI holds SD 1.x and SDXL), and the
 * parent links put Pony, Illustrious and NoobAI under SDXL. A lineage given as a family covers a new
 * ecosystem in that family with no edit here.
 */
type LineageDef = { key: string; label: string } & (
  | { familyId: number }
  | { ecosystemKeys: string[] }
);

const lineageDefs: LineageDef[] = [
  { key: 'flux', label: 'Flux', familyId: 1 },
  { key: 'krea', label: 'Krea', familyId: 20 },
  { key: 'sd1', label: 'SD 1.x', ecosystemKeys: ['SD1'] },
  { key: 'sd2', label: 'SD 2.x', ecosystemKeys: ['SD2'] },
  { key: 'sd3', label: 'SD 3', ecosystemKeys: ['SD3', 'SD3_5M'] },
  { key: 'sdxl', label: 'SDXL', ecosystemKeys: ['SDXL', 'SDXLDistilled'] },
  { key: 'pony', label: 'Pony', familyId: 9 },
  { key: 'illustrious', label: 'Illustrious', ecosystemKeys: ['Illustrious'] },
  { key: 'noobai', label: 'NoobAI', ecosystemKeys: ['NoobAI'] },
  { key: 'wan', label: 'Wan', familyId: 5 },
  { key: 'qwen', label: 'Qwen', familyId: 10 },
  { key: 'z-image', label: 'Z Image', familyId: 11 },
  { key: 'ltx', label: 'LTX Video', familyId: 16 },
  { key: 'hidream', label: 'HiDream', familyId: 19 },
];

export type BaseModelLineage = {
  key: string;
  label: string;
  ecosystems: EcosystemRecord[];
  baseModels: string[];
};

function withBaseModels(key: string, label: string, ecos: EcosystemRecord[]): BaseModelLineage {
  const ids = new Set(ecos.map((e) => e.id));
  return {
    key,
    label,
    ecosystems: ecos,
    baseModels: baseModelRecords.filter((m) => ids.has(m.ecosystemId)).map((m) => m.name),
  };
}

function buildLineages() {
  const claimed = new Set<number>();
  const named = lineageDefs.map((def) => {
    const ecos =
      'familyId' in def
        ? ecosystems.filter((e) => e.familyId === def.familyId)
        : def.ecosystemKeys.map((k) => ecosystemByKey.get(k)).filter((e) => !!e);
    for (const e of ecos) claimed.add(e.id);
    return withBaseModels(def.key, def.label, ecos);
  });
  const single = [...ecosystems]
    .filter((e) => !claimed.has(e.id))
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((e) => withBaseModels(`eco:${e.key}`, e.displayName, [e]));
  return [...named, ...single].filter((l) => l.baseModels.length > 0);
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
