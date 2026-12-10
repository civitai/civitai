/** Builds the explicit catalogue from basemodel.constants.ts; data.ts's header says how. */
import {
  baseModelRecords,
  baseModelHasFileSize,
  baseModelSupportsClipSkip,
  ecosystemFamilies,
  getBaseModelSeoName,
  MODEL3D_ECOSYSTEM_IDS,
  licenses,
  crossEcosystemRules,
  ecosystemGroups,
  ecosystemSettings,
  ecosystems,
  getCanAuctionForGeneration,
  getEcosystemSupport,
  isSelfHostedEcosystem,
  getRootEcosystem,
  supportOverrides,
} from '../../basemodel.constants';
import type { MediaType, ModelType } from '@civitai/db-schema/enums';
import { fitUnreadable, type OutputType } from './model';
import type {
  SamplingModeRow,
  Sampling,
  BaseModelSettings,
  BaseModelSupportRow,
  LicenceRow,
  BaseModelRow,
  FitRow,
  SurfaceRow,
  Tables,
} from './model';

const airToday = (ecosystemId: number) => {
  const root = getRootEcosystem(ecosystemId).key;
  return (root === 'Upscaler' ? 'Other' : root).toLowerCase();
};
const seoNameToday = (name: string) => {
  const seo = getBaseModelSeoName(name);
  return seo === name ? null : seo;
};
const settingsOf = (s: {
  sampling: Sampling | null;
  prunedFiles: boolean;
  clipSkip: boolean;
  seoName: string | null;
}): BaseModelSettings => ({
  ...(s.sampling && { sampling: s.sampling }),
  ...(s.prunedFiles && { prunedFiles: true }),
  ...(s.clipSkip && { clipSkip: true }),
  ...(s.seoName && { seoName: s.seoName }),
});
// 3D models claim "image" today but output 3D models; Other is an unknown architecture, for
// which today's resolver answers no media type.
const mediaTypesToday = (b: {
  name: string;
  type: MediaType | MediaType[];
  ecosystemId: number;
}): OutputType[] =>
  b.name === 'Other'
    ? []
    : MODEL3D_ECOSYSTEM_IDS.has(b.ecosystemId)
    ? ['model3d']
    : Array.isArray(b.type)
    ? [...b.type]
    : [b.type];

/**
 * Default checkpoints are declared on each generation row of data.ts and kept as written, as is
 * `defaultFor`, except that a base model alone in its ecosystem always takes the constants'
 * default. A base model data.ts lacks takes its ecosystem's default when it is that ecosystem's
 * first base model.
 */
function defaultVersionToday(
  baseModelId: number,
  key: string,
  ecosystemId: number,
  declared: DeclaredDefaults
): number | null {
  const today =
    ecosystemSettings.find((e) => e.ecosystemId === ecosystemId)?.defaults?.model?.id ?? null;
  const members = baseModelRecords.filter((b) => b.ecosystemId === ecosystemId);
  // A base model alone in its ecosystem takes the constants' default, so a change to it there
  // is never masked by the default carried over from the written file.
  if (members.length === 1 && members[0]!.id === baseModelId) return today;
  if (declared.has(key)) return declared.get(key)!.defaultVersionId;
  return members[0]?.id === baseModelId ? today : null;
}

function generationRowsToday(
  baseModelId: number,
  key: string,
  ecosystemId: number,
  declared: DeclaredDefaults
): BaseModelSupportRow[] {
  const s = getEcosystemSupport(ecosystemId, 'generation');
  if (!s) return [];
  let enabled = !s.disabled;
  let modelTypes = [...s.modelTypes];
  for (const o of supportOverrides.filter(
    (o) =>
      o.supportType === 'generation' &&
      (o.baseModelId === baseModelId || (!o.baseModelId && o.ecosystemId === ecosystemId))
  )) {
    if (o.disabled) enabled = false;
    if (o.modelTypes) modelTypes = modelTypes.filter((t) => o.modelTypes!.includes(t));
  }
  const defaults = ecosystemSettings.find((e) => e.ecosystemId === ecosystemId)?.defaults;
  const defaultVersionId = defaultVersionToday(baseModelId, key, ecosystemId, declared);
  const label = generatorLabelToday(baseModelId, ecosystemId);
  const settings = {
    defaultVersionId,
    modelLocked: !!defaultVersionId && !!defaults?.modelLocked,
    apiOnly: !isSelfHostedEcosystem(ecosystems.find((e) => e.id === ecosystemId)?.key),
    experimental: !!baseModelRecords.find((b) => b.id === baseModelId)?.experimental,
    ...(declared.get(key)?.defaultFor && { defaultFor: declared.get(key)!.defaultFor }),
    ...(label && { label }),
  };
  return [{ baseModelId, support: 'generation', enabled, modelTypes, settings }];
}

/**
 * A grouped picker entry lists its members by their ecosystem's name, which the catalogue keeps
 * only where it is not the base model's own.
 */
function generatorLabelToday(baseModelId: number, ecosystemId: number): string | undefined {
  if (!ecosystemGroups.some((g) => g.ecosystemIds.includes(ecosystemId))) return undefined;
  const name = ecosystems.find((e) => e.id === ecosystemId)?.displayName;
  const key = baseModelRecords.find((b) => b.id === baseModelId)?.name;
  return name && name !== key ? name : undefined;
}

/**
 * The auction row, from the rule auctions apply (`getCanAuctionForGeneration`), not the
 * constants' auction support, which no caller reads.
 */
function auctionRowsToday(baseModelId: number, answersLike: string): BaseModelSupportRow[] {
  return getCanAuctionForGeneration(answersLike)
    ? [
        {
          baseModelId,
          support: 'auction',
          enabled: true,
          modelTypes: ['Checkpoint', 'LORA'],
          settings: null,
        },
      ]
    : [];
}

/**
 * A base model a trainer (the in-app trainer or the Training Studio) offers, with the ecosystem
 * name its training input sends, which its trained LoRAs' AIRs carry. Training rows follow the
 * trainers, not the constants' training support, which nothing reads and which disagrees with
 * them.
 */
export type TrainerOffer = { baseModel: string; enabled: boolean; ecosystem?: string };

/**
 * Each base model's sliders as the generator shows them, keyed by name; read from the app-side
 * graphs by the caller.
 */
export type SamplingToday = Record<string, Sampling | null | undefined>;

/**
 * Each generation row's defaults as data.ts declares them, by base model key: the ids of base models
 * the constants lack are assigned in order, so they move when main adds a base model.
 */
export type DeclaredDefaults = ReadonlyMap<
  string,
  { defaultVersionId: number | null; defaultFor?: OutputType[] }
>;

/**
 * Few-step builds filed under their full base model, whose versions the graphs give their own
 * sliders by version id. Each becomes its own base model. Anima Turbo is also the base model
 * Anima's turbo sampling mode takes its sliders from.
 */
export const FEW_STEP_BUILDS: { name: string; source: string; versionIds: number[] }[] = [
  { name: 'Anima Turbo', source: 'Anima', versionIds: [3108589] },
  { name: 'Ernie Turbo', source: 'Ernie', versionIds: [2863892] },
  { name: 'Boogu Turbo', source: 'Boogu', versionIds: [3050010, 3113427] },
  { name: 'Lens Turbo', source: 'Lens', versionIds: [2982241] },
  { name: 'MageFlow Turbo', source: 'MageFlow', versionIds: [3172039, 3172044] },
];

export function tablesFromConstants(
  trainerOffers: TrainerOffer[],
  samplingToday: SamplingToday,
  declaredDefaults: DeclaredDefaults
): Tables {
  const baseModel: BaseModelRow[] = baseModelRecords.map((b) => ({
    id: b.id,
    key: b.name,
    air: airToday(b.ecosystemId),
    mediaTypes: mediaTypesToday(b),
    licenceId: b.licenseId ?? null,
    surfaceId: null,
    settings: settingsOf({
      sampling: samplingToday[b.name] ?? null,
      prunedFiles: baseModelHasFileSize(b.name),
      clipSkip: baseModelSupportsClipSkip(b.name),
      seoName: seoNameToday(b.name),
    }),
    ...(b.matureRestricted?.length && { matureRestricted: [...b.matureRestricted] }),
    hidden: !!b.hidden,
    disabled: !!b.disabled,
  }));
  // A disabled base model supports nothing, so it gets no generation or auction row.
  const baseModelSupport: BaseModelSupportRow[] = baseModelRecords
    .filter((b) => !b.disabled)
    .flatMap((b) => [
      ...generationRowsToday(b.id, b.name, b.ecosystemId, declaredDefaults),
      ...auctionRowsToday(b.id, b.name),
    ]);
  const idByName = new Map(baseModelRecords.map((b) => [b.name, b.id]));
  const trainable = new Map<number, boolean>();
  const trainingAirs = new Map<number, Set<string>>();
  for (const o of trainerOffers) {
    const id = idByName.get(o.baseModel);
    if (id === undefined) throw new Error(`a trainer offers an unknown base model: ${o.baseModel}`);
    trainable.set(id, (trainable.get(id) ?? false) || o.enabled);
    if (o.ecosystem) {
      const airs = trainingAirs.get(id) ?? new Set();
      airs.add(o.ecosystem.toLowerCase());
      trainingAirs.set(id, airs);
    }
  }
  for (const [baseModelId, enabled] of trainable) {
    const airs = [...(trainingAirs.get(baseModelId) ?? [])].sort();
    const own = baseModel.find((b) => b.id === baseModelId)?.air;
    baseModelSupport.push({
      baseModelId,
      support: 'training',
      enabled,
      modelTypes: ['LORA'],
      settings: airs.length && airs.join() !== own ? { trainingAirs: airs } : null,
    });
  }
  const labelsOf = (ecosystemId: number) =>
    baseModelRecords.filter((b) => b.ecosystemId === ecosystemId).map((b) => b.id);

  const fit: FitRow[] = [];
  const covered = (fromId: number, toId: number) =>
    new Set(
      fit
        .filter((r) => r.fromBaseModelId === fromId && r.toBaseModelId === toId)
        .map((r) => r.modelType)
    );
  const add = (
    fromId: number,
    toId: number,
    types: ModelType[],
    level: FitRow['level'],
    note: string | null
  ) => {
    const already = covered(fromId, toId);
    for (const modelType of types.filter((t) => !already.has(t)))
      fit.push({ fromBaseModelId: fromId, toBaseModelId: toId, modelType, level, note });
  };

  for (const e of ecosystems) {
    const labels = labelsOf(e.id);
    const types = getEcosystemSupport(e.id, 'generation')?.modelTypes ?? [];
    for (const a of labels)
      for (const b of labels) if (a !== b) add(a, b, [...types], 'full', null);
  }

  const anyTypes = [...new Set(baseModelSupport.flatMap((r) => r.modelTypes))];
  const typesOf = (types: ModelType[] | undefined): ModelType[] => types ?? anyTypes;
  const generation = crossEcosystemRules.filter((r) => r.supportType === 'generation');

  for (const r of generation)
    for (const a of labelsOf(r.sourceEcosystemId))
      for (const b of labelsOf(r.targetEcosystemId))
        add(a, b, typesOf(r.modelTypes), r.support, null);

  // A rule aimed at a root ecosystem also reaches that root's children today.
  for (const child of ecosystems.filter((e) => e.parentEcosystemId)) {
    const root = getRootEcosystem(child.id);
    if (root.id === child.id) continue;
    for (const r of generation.filter((g) => g.targetEcosystemId === root.id)) {
      if (r.sourceEcosystemId === child.id) continue;
      for (const a of labelsOf(r.sourceEcosystemId))
        for (const b of labelsOf(child.id))
          add(a, b, typesOf(r.modelTypes), r.support, 'via the root fallback today');
    }
  }

  // A hidden few-step sliders base model and a turbo sampling mode, per turbo preset.
  const samplingMode: SamplingModeRow[] = [];
  let nextBaseModelId = Math.max(...baseModelRecords.map((b) => b.id)) + 1;
  for (const s of ecosystemSettings) {
    const preset = s.defaults?.turbo?.settings;
    const source = baseModelRecords.find((b) => b.ecosystemId === s.ecosystemId);
    if (!preset || !source) continue;
    const sampling = { cfgScale: { ...preset.cfgScale }, steps: { ...preset.steps } };
    // A real base model named "<source> Turbo" (Fibo 2.0 Turbo, an edit build) is the sliders base
    // model itself. It keeps its own band, and the sampling mode carries the preset the toggle applied.
    const existing = baseModel.find((b) => b.key === `${source.name} Turbo`);
    if (existing) {
      samplingMode.push({
        id: samplingMode.length + 1,
        mode: 'turbo',
        baseModelId: source.id,
        slidersFromBaseModelId: existing.id,
        sampling,
      });
      continue;
    }
    const id = nextBaseModelId++;
    baseModel.push({
      id,
      key: `${source.name} Turbo`,
      air: airToday(source.ecosystemId),
      mediaTypes: mediaTypesToday(source),
      licenceId: source.licenseId ?? null,
      surfaceId: null,
      settings: settingsOf({
        sampling,
        prunedFiles: baseModelHasFileSize(source.name),
        clipSkip: baseModelSupportsClipSkip(source.name),
        seoName: getBaseModelSeoName(source.name),
      }),
      hidden: true,
      disabled: false,
    });
    add(
      source.id,
      id,
      [...(getEcosystemSupport(source.ecosystemId, 'generation')?.modelTypes ?? [])].filter(
        (t) => t !== 'Checkpoint'
      ),
      'partial',
      'few-step build: base add-ons work with some loss; train on the base'
    );
    baseModelSupport.push(
      ...generationRowsToday(id, `${source.name} Turbo`, source.ecosystemId, declaredDefaults),
      ...auctionRowsToday(id, source.name)
    );
    samplingMode.push({
      id: samplingMode.length + 1,
      mode: 'turbo',
      baseModelId: source.id,
      slidersFromBaseModelId: id,
    });
  }

  // Every few-step build is listed: the hidden slider base model a turbo mode made is reused and
  // shown, and the rest are created.
  const builds: { id: number; sourceId: number }[] = [];
  for (const build of FEW_STEP_BUILDS) {
    const source = baseModelRecords.find((b) => b.name === build.source);
    if (!source) throw new Error(`unknown source base model ${build.source}`);
    let row = baseModel.find((b) => b.key === build.name);
    if (!row) {
      row = {
        id: nextBaseModelId++,
        key: build.name,
        air: airToday(source.ecosystemId),
        mediaTypes: mediaTypesToday(source),
        licenceId: source.licenseId ?? null,
        surfaceId: null,
        settings: settingsOf({
          sampling: null,
          prunedFiles: baseModelHasFileSize(source.name),
          clipSkip: baseModelSupportsClipSkip(source.name),
          seoName: getBaseModelSeoName(source.name),
        }),
        hidden: false,
        disabled: false,
      };
      baseModel.push(row);
      baseModelSupport.push(
        ...generationRowsToday(row.id, row.key, source.ecosystemId, declaredDefaults),
        ...auctionRowsToday(row.id, source.name)
      );
      const addons = [
        ...(getEcosystemSupport(source.ecosystemId, 'generation')?.modelTypes ?? []),
      ].filter((t) => t !== 'Checkpoint');
      if (addons.length)
        add(
          source.id,
          row.id,
          addons,
          'partial',
          'few-step build: base add-ons work with some loss; train on the base'
        );
    }
    row.hidden = false;
    const sampling = samplingToday[build.name] ?? row.settings.sampling;
    row.settings = { ...row.settings, ...(sampling && { sampling }) };
    builds.push({ id: row.id, sourceId: source.id });
  }

  // Each entry opens on the base model in its default ecosystem holding the constants' default checkpoint,
  // else on the first that names one, else on the ecosystem's first base model.
  const openingBaseModel = (ecosystemId: number) => {
    const ids = baseModelRecords.filter((b) => b.ecosystemId === ecosystemId).map((b) => b.id);
    const today = ecosystemSettings.find((e) => e.ecosystemId === ecosystemId)?.defaults?.model?.id;
    const rows = baseModelSupport.filter(
      (r) =>
        ids.includes(r.baseModelId) && r.support === 'generation' && r.settings.defaultVersionId
    );
    const withDefault =
      rows.find((r) => r.support === 'generation' && r.settings.defaultVersionId === today) ??
      rows[0];
    return baseModelRecords.find((b) => b.id === (withDefault?.baseModelId ?? ids[0]));
  };
  const entries: { id: number; key: string; name: string }[] = [];
  const listedIn = surfacesFromConstants(entries);
  const defaultEcosystemOf = (key: string) =>
    ecosystemGroups.find((g) => g.id === key)?.defaultEcosystemId ??
    ecosystems.find((e) => e.key === key)?.id;
  const sortOrderOf = (key: string) =>
    ecosystemGroups.find((g) => g.id === key)?.sortOrder ??
    ecosystems.find((e) => e.key === key)?.sortOrder ??
    999;
  // Families are surfaces one level up, keyed by family id (names repeat) and ordered by name,
  // as the picker orders them.
  const familySurfaceId = new Map<number, number>();
  const byName = [...ecosystemFamilies].sort((a, b) => a.name.localeCompare(b.name));
  const families: SurfaceRow[] = byName.map((f, i) => {
    const id = entries.length + i + 1;
    familySurfaceId.set(f.id, id);
    return {
      id,
      key: `family:${f.id}`,
      name: f.name,
      defaultBaseModelId: null,
      sortOrder: i + 1,
      parentId: null,
      description: f.description,
    };
  });
  const surface: SurfaceRow[] = entries.map((s) => {
    const ecosystemId = defaultEcosystemOf(s.key);
    const first = ecosystemId === undefined ? undefined : openingBaseModel(ecosystemId);
    const familyId = ecosystems.find((e) => e.id === ecosystemId)?.familyId;
    return {
      id: s.id,
      key: s.key,
      name: s.name,
      defaultBaseModelId: first?.id ?? null,
      sortOrder: sortOrderOf(s.key),
      parentId: (familyId && familySurfaceId.get(familyId)) || null,
      description: ecosystems.find((e) => e.id === ecosystemId)?.description ?? null,
    };
  });
  surface.push(...families);
  // Few-step builds and turbo slider base models are listed with the base model they are built from.
  for (const { id, sourceId } of [
    ...builds,
    ...samplingMode.map((m) => ({ id: m.slidersFromBaseModelId, sourceId: m.baseModelId })),
  ]) {
    const surfaceId = listedIn.get(sourceId);
    if (surfaceId && !listedIn.has(id)) listedIn.set(id, surfaceId);
  }
  for (const b of baseModel) b.surfaceId = listedIn.get(b.id) ?? null;
  const surfaceKey = new Map(surface.map((s) => [s.id, s.key]));
  for (const r of baseModelRecords) {
    const b = baseModel.find((row) => row.id === r.id);
    const ecosystemKey = ecosystems.find((e) => e.id === r.ecosystemId)?.key;
    if (b && ecosystemKey && ecosystemKey !== surfaceKey.get(b.surfaceId ?? 0))
      b.legacyEcosystemKey = ecosystemKey;
  }

  const licence: LicenceRow[] = licenses.map((l) => ({
    id: l.id,
    name: l.name,
    url: l.url ?? null,
    notice: l.notice ?? null,
    poweredBy: l.poweredBy ?? null,
    attribution: l.attribution ?? null,
    usageTerms: l.usageTerms ?? null,
    nonCommercial: !!l.nonCommercial,
    requiresSameLicense: !!l.requiresSameLicense,
  }));
  const tables: Tables = {
    baseModel,
    baseModelSupport,
    licence,
    fit,
    samplingMode,
    surface,
    version: [],
  };
  // Rows the constants imply but nothing can read (a disabled base model, a type the source does
  // not generate, a target that does not generate) are left out.
  return { ...tables, fit: fit.filter((r) => !fitUnreadable(tables, r)) };
}

/**
 * Every ecosystem group, then every ecosystem in no group as its own entry. The key is the
 * generator's per-user settings bucket (the group's id, else the ecosystem's key); each of
 * today's buckets keeps a surface.
 */
function surfacesFromConstants(
  surface: { id: number; key: string; name: string }[]
): Map<number, number> {
  const listedIn = new Map<number, number>();
  const add = (key: string, name: string, ecosystemIds: number[]) => {
    const id = surface.length + 1;
    surface.push({ id, key, name });
    for (const ecosystemId of ecosystemIds)
      for (const b of baseModelRecords.filter((r) => r.ecosystemId === ecosystemId))
        listedIn.set(b.id, id);
  };
  const grouped = new Set(ecosystemGroups.flatMap((g) => g.ecosystemIds));
  for (const g of [...ecosystemGroups].sort((a, b) => a.sortOrder - b.sortOrder))
    add(g.id, g.displayName, g.ecosystemIds);
  for (const e of [...ecosystems].sort((a, b) => a.sortOrder - b.sortOrder))
    if (!grouped.has(e.id) && baseModelRecords.some((b) => b.ecosystemId === e.id))
      add(e.key, e.displayName, [e.id]);
  return listedIn;
}
