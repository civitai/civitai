/**
 * The catalogue with every answer written out: no ecosystem, no group, no pool.
 *
 * A base model's add-ons work on itself. Every other pair is a `fit` row: add-ons of one
 * type made for one base model, used on another, at a level. A row is the whole answer for
 * its pair, direction and type; nothing spreads from one row to another base model.
 *
 * - `base_model`: the label every version carries, by its key, with its AIR segment, media
 *   types and settings (sampling bands among them).
 * - `base_model_sampling_mode`: a sampling mode (turbo, lightning, …) a base model offers, and its
 *   few-step build: a LoRA of that mode switches the base model's checkpoints to the build's band.
 * - `base_model_support`: one row per base model and support type (generation, training,
 *   auction): whether it is on, for which add-on types, and settings of that type's own. A
 *   generation row's settings hold the default checkpoint, whether it is locked, API-only and
 *   experimental, and the output types the generator opens on it; a training row's, the AIR
 *   segments its LoRAs carry where they differ.
 * - `fit`: one direction of compatibility between two base models, for one add-on type.
 * - `surface`: navigation. The key is the per-user settings bucket; a base model names the
 *   entry it is listed in.
 * - `version`: the existing ModelVersion, joined by its `baseModel` string, the base model's key.
 */
import * as z from 'zod';
import type { ModelType } from '@civitai/db-schema/enums';

export type { ModelType };
/** What a base model generates: the generator's output types, which include 3D models. */
export const outputTypes = ['image', 'video', 'audio', 'model3d'] as const;
export type OutputType = (typeof outputTypes)[number];
export type SupportType = 'generation' | 'training' | 'auction';
export type Level = 'full' | 'partial' | 'none';
const rangeSchema = z
  .object({ min: z.number(), max: z.number(), default: z.number(), step: z.number().optional() })
  .strict();
export type Range = z.infer<typeof rangeSchema>;
/** A slider left out is one the generator does not show for this base model. */
const samplingSchema = z
  .object({ cfgScale: rangeSchema.optional(), steps: rangeSchema.optional() })
  .strict();
export type Sampling = z.infer<typeof samplingSchema>;

/**
 * A base model's settings: what is read once the base model is in hand, never filtered or
 * joined on. A key left out takes its default: no sliders, no full/pruned choice, no clip skip,
 * the base model's own name for search.
 */
export const baseModelSettingsSchema = z
  .object({
    /** The steps and CFG sliders; absent where the generator shows neither (API models). */
    sampling: samplingSchema.optional(),
    /** Its checkpoint files come as full or pruned weights, so the uploader asks which. */
    prunedFiles: z.boolean().optional(),
    /** The version editor offers a recommended clip skip (CLIP text encoders: SD 1.x, SDXL). */
    clipSkip: z.boolean().optional(),
    /** The name search pages use, where it is not the base model's own. */
    seoName: z.string().optional(),
  })
  .strict();
export type BaseModelSettings = z.infer<typeof baseModelSettingsSchema>;

/**
 * A generation support row's settings: the checkpoint the form starts on (none for base models
 * with no checkpoint to pick, such as the 3D models), whether only it may generate, whether it
 * runs only through an external provider's API, whether the generator warns it is
 * experimental, the output types the generator opens on it, and the generator's own name for
 * it where that is not the base model's (the members of a grouped picker entry: "LTX Video 2"
 * for LTXV2).
 */
export const generationSupportSettingsSchema = z.object({
  defaultVersionId: z.number().int().positive().nullable(),
  // Defaults fail closed: a row omitting a flag is locked to its default and reached by the
  // self-hosted toggle.
  modelLocked: z.boolean().default(true),
  apiOnly: z.boolean().default(false),
  experimental: z.boolean().default(false),
  defaultFor: z.array(z.enum(outputTypes)).min(1).optional(),
  label: z.string().min(1).optional(),
});
/** A generation row's settings as data.ts stores them: the flags may be omitted. */
export type GenerationSupportSettings = z.input<typeof generationSupportSettingsSchema>;
/** A generation row's settings as read, with the schema's defaults filled in. */
export type ResolvedGenerationSettings = z.output<typeof generationSupportSettingsSchema>;

const generationDefaults: Record<string, unknown> = generationSupportSettingsSchema.parse({
  defaultVersionId: null,
});

/** Settings as data.ts writes them: without the values the schema fills in by default. */
export function withoutGenerationDefaults(
  s: ResolvedGenerationSettings
): GenerationSupportSettings {
  return Object.fromEntries(
    Object.entries(s).filter(([k, v]) => k === 'defaultVersionId' || v !== generationDefaults[k])
  ) as GenerationSupportSettings;
}

/**
 * A training row's settings: the ecosystem names the trainers send the orchestrator, which its
 * trained LoRAs' AIRs carry, where they are not the base model's own `air` (null where they
 * are). A stopgap, dropped once the orchestrator uses our AIRs. Several where one base model
 * trains under several names.
 */
export const trainingSupportSettingsSchema = z.object({
  trainingAirs: z.array(z.string().min(1)).min(1),
});
export type TrainingSupportSettings = z.infer<typeof trainingSupportSettingsSchema>;

/**
 * One support type for one base model. No row: unsupported. A row with no add-on types:
 * supported, nothing to add (the 3D models generate this way). Settings are the support
 * type's own; auction has none.
 */
export type BaseModelSupportRow = {
  baseModelId: number;
  enabled: boolean;
  modelTypes: ModelType[];
} & (
  | { support: 'generation'; settings: GenerationSupportSettings }
  | { support: 'training'; settings: TrainingSupportSettings | null }
  | { support: 'auction'; settings: null }
);

export type BaseModelRow = {
  id: number;
  /** What versions carry and code branches on; unique. */
  key: string;
  /** Shown to people, set only where it differs from the key. */
  name?: string;
  air: string;
  /**
   * What it generates. Most list one; Grok lists image and video, and a media item's own type
   * then decides (see `mediaType`).
   */
  mediaTypes: OutputType[];
  licenceId: number | null;
  /** The picker entry that lists it. */
  surfaceId: number | null;
  /**
   * The constants' ecosystem key, set only where it is not its surface's key: the generator's
   * arms branch on it. Goes when they branch on surfaces (step 9 of the integration plan).
   */
  legacyEcosystemKey?: string;
  /** Display text; nothing reads it yet (see docs/basemodel-descriptions.md). */
  description?: string;
  settings: BaseModelSettings;
  /** Where mature content is refused for it; absent where it is refused nowhere. */
  matureRestricted?: ('generation' | 'models' | 'images')[];
  hidden: boolean;
  disabled: boolean;
};

/** Licence terms; a base model points at one by `licenceId`. */
export type LicenceRow = {
  id: number;
  name: string;
  url: string | null;
  notice: string | null;
  poweredBy: string | null;
  /** The exact string a licence obliges the product to show, where it obliges one. */
  attribution: string | null;
  /** Terms a user accepts by using the model, shown where they pick it. */
  usageTerms: (string | { text: string; href: string })[] | null;
  nonCommercial: boolean;
  /** Derivatives must carry the same licence, so the creator's `allowDifferentLicense` cannot apply. */
  requiresSameLicense: boolean;
};

/**
 * Add-ons of one type made for one base model, used on another. Each direction and type is its
 * own row with its own level; the primary key is (fromBaseModelId, toBaseModelId, modelType).
 */
export type FitRow = {
  fromBaseModelId: number;
  toBaseModelId: number;
  modelType: ModelType;
  level: Level;
  note: string | null;
};

/** A database enum: the mode needs a name, not a table. */
export const samplingModes = ['turbo', 'lightning', 'hyper', 'lcm'] as const;
export type SamplingMode = (typeof samplingModes)[number];

/**
 * A sampling mode a base model offers: a LoRA of that mode on one of its checkpoints samples with
 * the build's band (Anima's turbo, with Anima Turbo's). A base model with no row offers no mode.
 * The primary key is (baseModelId, mode). `defaultLoraVersionId` is the LoRA version the option
 * starts on where neither the user's last pick nor the checkpoint names one.
 */
export type BaseModelSamplingModeRow = {
  baseModelId: number;
  mode: SamplingMode;
  buildId: number;
  defaultLoraVersionId?: number | null;
};

/** A picker entry; it starts on its default base model's default checkpoint. */
export type SurfaceRow = {
  id: number;
  key: string;
  name: string;
  defaultBaseModelId: number | null;
  /** Picker order among its siblings, lowest first. */
  sortOrder: number;
  /** The family this entry is listed under: a surface with entries and no base models of its own. */
  parentId: number | null;
  /** Shown in the picker; an entry without one shows its family's. */
  description: string | null;
};

/** A LoRA version names only the mode; the checkpoint's base model decides which build applies. */
export type VersionSettings = { sampling?: Partial<Sampling>; samplingMode?: SamplingMode };
export type VersionRow = {
  id: number;
  baseModel: string;
  modelType: ModelType;
  settings: VersionSettings | null;
};

export type Tables = {
  baseModel: BaseModelRow[];
  baseModelSupport: BaseModelSupportRow[];
  licence: LicenceRow[];
  fit: FitRow[];
  baseModelSamplingMode: BaseModelSamplingModeRow[];
  surface: SurfaceRow[];
  version: VersionRow[];
};

export class CatalogueReader {
  private readonly baseModelById = new Map<number, BaseModelRow>();
  private readonly baseModelIdByKey = new Map<string, number>();
  private readonly versionById = new Map<number, VersionRow>();
  private readonly generationById = new Map<number, ResolvedGenerationSettings>();
  private readonly compatibleAddonsCache = new Map<string, { full: string[]; partial: string[] }>();

  constructor(private readonly t: Tables) {
    for (const b of t.baseModel) this.baseModelById.set(b.id, b);
    for (const b of t.baseModel) this.baseModelIdByKey.set(b.key, b.id);
    for (const v of t.version) this.versionById.set(v.id, v);
  }

  baseModel(id: number): BaseModelRow {
    const b = this.baseModelById.get(id);
    if (!b) throw new Error(`unknown base model ${id}`);
    return b;
  }

  baseModelByKey(key: string): BaseModelRow | undefined {
    const id = this.baseModelIdByKey.get(key);
    return id === undefined ? undefined : this.baseModelById.get(id);
  }

  name(baseModelId: number): string {
    const b = this.baseModel(baseModelId);
    return b.name ?? b.key;
  }

  air(baseModelId: number): string {
    return this.baseModel(baseModelId).air;
  }

  sampling(baseModelId: number): Sampling | null {
    return this.baseModel(baseModelId).settings.sampling ?? null;
  }

  prunedFiles(baseModelId: number): boolean {
    return !!this.baseModel(baseModelId).settings.prunedFiles;
  }

  clipSkip(baseModelId: number): boolean {
    return !!this.baseModel(baseModelId).settings.clipSkip;
  }

  seoName(baseModelId: number): string {
    return this.baseModel(baseModelId).settings.seoName ?? this.name(baseModelId);
  }

  licence(baseModelId: number): LicenceRow | undefined {
    const id = this.baseModel(baseModelId).licenceId;
    return this.t.licence.find((l) => l.id === id);
  }

  private isFamily(s: SurfaceRow): boolean {
    return this.t.surface.some((x) => x.parentId === s.id);
  }

  /** The families (surfaces some entry is listed under), in order; ties keep table order. */
  familiesInOrder(): SurfaceRow[] {
    return this.t.surface.filter((s) => this.isFamily(s)).sort((a, b) => a.sortOrder - b.sortOrder);
  }

  /** Picker entries (surfaces that list base models), in order, ignoring families. */
  entriesInOrder(): SurfaceRow[] {
    return this.t.surface
      .filter((s) => !this.isFamily(s))
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }

  surfaceDescription(surfaceKey: string): string | null {
    const s = this.t.surface.find((x) => x.key === surfaceKey);
    if (!s) return null;
    return s.description ?? this.t.surface.find((x) => x.id === s.parentId)?.description ?? null;
  }

  mediaTypes(baseModelId: number): OutputType[] {
    return this.baseModel(baseModelId).mediaTypes;
  }

  /**
   * The media type for a base model given the item at hand: the only one it lists, else the
   * item's own where listed, else the first.
   */
  mediaType(baseModelId: number, itemType?: OutputType): OutputType | undefined {
    const types = this.mediaTypes(baseModelId);
    if (types.length === 1) return types[0];
    return itemType && types.includes(itemType) ? itemType : types[0];
  }

  private supportRow(baseModelId: number, support: SupportType): BaseModelSupportRow | undefined {
    return this.t.baseModelSupport.find(
      (r) => r.baseModelId === baseModelId && r.support === support
    );
  }

  private supports(b: BaseModelRow, support: SupportType, type: ModelType): boolean {
    const s = this.supportRow(b.id, support);
    return !!s && s.enabled && s.modelTypes.includes(type);
  }

  private hasSupport(b: BaseModelRow, support: SupportType): boolean {
    return !!this.supportRow(b.id, support)?.enabled;
  }

  /** This base model's generation settings, or null where it does not generate. */
  generationSettings(baseModelId: number): ResolvedGenerationSettings | null {
    const cached = this.generationById.get(baseModelId);
    if (cached) return cached;
    const row = this.supportRow(baseModelId, 'generation');
    if (row?.support !== 'generation') return null;
    const settings = generationSupportSettingsSchema.parse(row.settings);
    this.generationById.set(baseModelId, settings);
    return settings;
  }

  /** The AIR segments this base model's trained LoRAs carry: its own, unless the row says otherwise. */
  trainingAirs(baseModelId: number): string[] {
    const row = this.supportRow(baseModelId, 'training');
    return (
      (row?.support === 'training' && row.settings?.trainingAirs) || [
        this.baseModel(baseModelId).air,
      ]
    );
  }

  isSupported(baseModelId: number, support: SupportType, type?: ModelType): boolean {
    const b = this.baseModel(baseModelId);
    if (b.disabled) return false;
    return type ? this.supports(b, support, type) : this.hasSupport(b, support);
  }

  /**
   * The fit row for this direction and type, else full on itself, else nothing. The add-on
   * must take the type; the checkpoint must generate at all.
   */
  addonLevel(addonId: number, checkpointId: number, type: ModelType): 'full' | 'partial' | null {
    const a = this.baseModel(addonId);
    const c = this.baseModel(checkpointId);
    if (a.disabled || c.disabled) return null;
    if (!this.supports(a, 'generation', type) || !this.hasSupport(c, 'generation')) return null;
    const row = this.t.fit.find(
      (f) => f.fromBaseModelId === a.id && f.toBaseModelId === c.id && f.modelType === type
    );
    const level: Level =
      row?.level ?? (a.id === c.id && this.supports(c, 'generation', type) ? 'full' : 'none');
    return level === 'none' ? null : level;
  }

  /** Scans every base model, and the generation form asks on every pass, so it is cached. */
  compatibleAddons(checkpointId: number, type: ModelType): { full: string[]; partial: string[] } {
    const cacheKey = `${checkpointId}|${type}`;
    let cached = this.compatibleAddonsCache.get(cacheKey);
    if (!cached) {
      cached = { full: [], partial: [] };
      for (const b of this.t.baseModel) {
        const level = this.addonLevel(b.id, checkpointId, type);
        if (level === 'full') cached.full.push(b.key);
        else if (level === 'partial') cached.partial.push(b.key);
      }
      this.compatibleAddonsCache.set(cacheKey, cached);
    }
    return { full: [...cached.full], partial: [...cached.partial] };
  }

  /**
   * The sampling for a checkpoint with these LoRAs applied. When a LoRA names a mode the checkpoint's
   * base model offers (the first such LoRA, in the order given): that mode's build's band under the
   * LoRA's own. Otherwise the checkpoint's own.
   */
  samplingFor(checkpointVersionId: number, loraVersionIds: number[] = []): Partial<Sampling> {
    const checkpoint = this.versionById.get(checkpointVersionId);
    if (!checkpoint) throw new Error(`unknown version ${checkpointVersionId}`);
    const from = this.baseModelIdByKey.get(checkpoint.baseModel);
    if (from === undefined) throw new Error(`no base model keyed ${checkpoint.baseModel}`);
    const modes = this.t.baseModelSamplingMode.filter((m) => m.baseModelId === from);
    for (const id of loraVersionIds) {
      const lora = this.versionById.get(id);
      const mode = modes.find((m) => m.mode === lora?.settings?.samplingMode);
      if (mode) return { ...this.sampling(mode.buildId), ...lora?.settings?.sampling };
    }
    return { ...this.sampling(from), ...checkpoint.settings?.sampling };
  }
}

/**
 * What the database cannot enforce about base model rows. Key uniqueness is the database's;
 * checked here while the rows live in code.
 */
export function baseModelProblems(t: Tables): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const families = new Set(t.surface.map((s) => s.parentId));
  const entries = new Set(t.surface.filter((s) => !families.has(s.id)).map((s) => s.id));
  for (const b of t.baseModel) {
    if (seen.has(b.key)) problems.push(`two base models keyed ${b.key}`);
    seen.add(b.key);
    if (b.name === b.key) problems.push(`${b.key} repeats its key as its name`);
    if (!baseModelSettingsSchema.safeParse(b.settings).success)
      problems.push(`${b.key} has malformed settings`);
    if (b.surfaceId !== null && !entries.has(b.surfaceId))
      problems.push(`${b.key} is listed in a surface that is not a picker entry`);
  }
  return problems;
}

/**
 * What the database cannot enforce about support rows. Only the base model a surface opens on
 * needs a default checkpoint: a default is filed under one base model.
 */
export function supportProblems(t: Tables): string[] {
  const problems: string[] = [];
  const name = (id: number) => t.baseModel.find((b) => b.id === id)?.key ?? String(id);
  const seen = new Set<string>();
  for (const r of t.baseModelSupport) {
    const key = `${r.baseModelId}:${r.support}`;
    if (seen.has(key)) problems.push(`${name(r.baseModelId)} has two ${r.support} rows`);
    seen.add(key);
    if (r.support === 'generation') {
      const parsed = generationSupportSettingsSchema.safeParse(r.settings);
      if (!parsed.success) {
        problems.push(`${name(r.baseModelId)} has malformed generation settings`);
        continue;
      }
      if (parsed.data.modelLocked && !parsed.data.defaultVersionId)
        problems.push(`${name(r.baseModelId)} is locked but names no default`);
    } else if (r.support === 'training' && r.settings !== null) {
      if (!trainingSupportSettingsSchema.safeParse(r.settings).success)
        problems.push(`${name(r.baseModelId)} has malformed training settings`);
      else if (
        r.settings.trainingAirs.join() === t.baseModel.find((b) => b.id === r.baseModelId)?.air
      )
        problems.push(`${name(r.baseModelId)} repeats its own AIR as its training AIR`);
    } else if ((r.settings as unknown) !== null) {
      problems.push(`${name(r.baseModelId)} has settings on its ${r.support} row`);
    }
  }
  const generationRows = t.baseModelSupport.filter(
    (r): r is Extract<BaseModelSupportRow, { support: 'generation' }> => r.support === 'generation'
  );
  const generating = generationRows.filter(
    (r) => r.enabled && !t.baseModel.find((b) => b.id === r.baseModelId)?.disabled
  );
  for (const r of generating)
    if (t.baseModel.find((b) => b.id === r.baseModelId)?.surfaceId === null)
      problems.push(`${name(r.baseModelId)} generates but is listed in no surface`);
  for (const s of t.surface) {
    const r = generating.find((g) => g.baseModelId === s.defaultBaseModelId);
    if (r?.modelTypes.includes('Checkpoint') && !r.settings.defaultVersionId)
      problems.push(`${s.key} opens on ${name(r.baseModelId)}, which names no default checkpoint`);
  }
  for (const type of outputTypes) {
    const makers = generating.filter((r) =>
      t.baseModel.find((b) => b.id === r.baseModelId)?.mediaTypes.includes(type)
    );
    const defaults = generationRows.filter((r) => r.settings.defaultFor?.includes(type));
    if (makers.length && defaults.length !== 1)
      problems.push(`${type} has ${defaults.length} default base models, not one`);
    for (const r of defaults)
      if (!makers.includes(r))
        problems.push(`${name(r.baseModelId)} is the ${type} default but does not generate it`);
  }
  return problems;
}

/**
 * Why `addonLevel` can never return this fit row's level, or null where it can: either base
 * model disabled, the source not generating add-ons of the row's type, or the target not
 * generating at all.
 */
export function fitUnreadable(t: Tables, f: FitRow): string | null {
  const from = t.baseModel.find((b) => b.id === f.fromBaseModelId);
  const to = t.baseModel.find((b) => b.id === f.toBaseModelId);
  if (!from || !to) return null;
  if (from.disabled || to.disabled) return 'a base model is disabled';
  const generation = (id: number) =>
    t.baseModelSupport.find((r) => r.baseModelId === id && r.support === 'generation' && r.enabled);
  if (!generation(from.id)?.modelTypes.includes(f.modelType))
    return `${from.key} does not generate ${f.modelType}`;
  if (!generation(to.id)) return `${to.key} does not generate`;
  return null;
}

/**
 * What the database's keys and foreign keys would hold across tables: every id a row names
 * exists, and fit, sampling mode and surface rows are unique where their key says. Checked here
 * while the rows live in code. Also what no key can hold: a sampling mode's build has a band and takes
 * the base model's add-ons by a fit row, and every fit row can be read.
 */
export function tableProblems(t: Tables): string[] {
  const problems: string[] = [];
  const baseModels = new Map(t.baseModel.map((b) => [b.id, b]));
  const name = (id: number) => baseModels.get(id)?.key ?? String(id);
  const surfaces = new Set(t.surface.map((s) => s.id));
  const licences = new Set(t.licence.map((l) => l.id));
  const missing = (what: string, id: number) =>
    problems.push(`${what} names base model ${id}, which does not exist`);
  for (const b of t.baseModel) {
    if (b.licenceId !== null && !licences.has(b.licenceId))
      problems.push(`${b.key} names licence ${b.licenceId}, which does not exist`);
    if (b.surfaceId !== null && !surfaces.has(b.surfaceId))
      problems.push(`${b.key} names surface ${b.surfaceId}, which does not exist`);
  }
  for (const r of t.baseModelSupport)
    if (!baseModels.has(r.baseModelId)) missing(`a ${r.support} row`, r.baseModelId);
  const fits = new Set<string>();
  for (const f of t.fit) {
    for (const id of [f.fromBaseModelId, f.toBaseModelId])
      if (!baseModels.has(id)) missing('a fit row', id);
    const key = `${name(f.fromBaseModelId)} > ${name(f.toBaseModelId)} for ${f.modelType}`;
    if (fits.has(key)) problems.push(`two fit rows for ${key}`);
    fits.add(key);
    const unread = fitUnreadable(t, f);
    if (unread) problems.push(`the fit row ${key} is never read: ${unread}`);
  }
  const modes = new Set<string>();
  for (const m of t.baseModelSamplingMode) {
    for (const id of [m.baseModelId, m.buildId])
      if (!baseModels.has(id)) missing(`a ${m.mode} row`, id);
    const key = `${m.mode} on ${name(m.baseModelId)}`;
    if (modes.has(key)) problems.push(`two ${key} rows`);
    modes.add(key);
    const build = baseModels.get(m.buildId);
    if (build && !build.settings.sampling)
      problems.push(`${key} samples as ${name(m.buildId)}, which has no sampling`);
    // The mode only picks the band; whether the base model's add-ons work on the build is fit's.
    if (
      !t.fit.some(
        (f) =>
          f.fromBaseModelId === m.baseModelId && f.toBaseModelId === m.buildId && f.level !== 'none'
      )
    )
      problems.push(
        `${key} samples as ${name(m.buildId)}, but no fit row offers its add-ons there`
      );
  }
  const surfaceKeys = new Set<string>();
  for (const s of t.surface) {
    if (surfaceKeys.has(s.key)) problems.push(`two surfaces keyed ${s.key}`);
    surfaceKeys.add(s.key);
    if (s.defaultBaseModelId !== null && !baseModels.has(s.defaultBaseModelId))
      missing(`surface ${s.key}`, s.defaultBaseModelId);
    if (s.parentId !== null && !surfaces.has(s.parentId))
      problems.push(`surface ${s.key} names parent ${s.parentId}, which does not exist`);
  }
  return problems;
}
