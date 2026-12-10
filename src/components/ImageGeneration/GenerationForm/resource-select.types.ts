import { versionGeneratableFor } from '~/shared/generation/coverage-fields';
import * as z from 'zod';
import type { BaseModel } from '~/shared/constants/basemodel.constants';
import { constants } from '~/server/common/constants';
import type { ModelType } from '~/shared/utils/prisma/enums';
import { MediaType, TrainingStatus } from '~/shared/utils/prisma/enums';
import { baseModels } from '~/shared/constants/basemodel.constants';
import type { ModelPricingFilter } from '~/shared/search/model-pricing-filter';
import type { SamplingMode } from '@civitai/shared/basemodel2/model';
import { hasPricingFilter } from '~/shared/search/model-pricing-filter';

export type ResourceSelectOptions = {
  canGenerate?: boolean;
  resources?: {
    type: string;
    baseModels?: string[];
    partialSupport?: string[];
  }[];
  excludeIds?: number[];
  /** Pins the picker to sampling mode LoRAs of one mode; the chip is then not offered. */
  samplingModeOnly?: SamplingMode;
  /**
   * Hides sampling mode LoRAs of these modes, where another control owns them; with 'turbo' among
   * them the Turbo chip is not offered. Filtered client-side: a Meilisearch negation would hide models that mix sampling mode
   * and plain versions.
   */
  excludeSamplingModes?: SamplingMode[];
};

const selectSources = ['generation', 'training', 'addResource', 'modelVersion', 'auction'] as const;
export type ResourceSelectSource = (typeof selectSources)[number];

export type ResourceFilter = {
  types: ModelType[];
  baseModels: BaseModel[];
  loadedOnly: boolean;
  samplingMode: SamplingMode | undefined;
} & ModelPricingFilter;

export const resourceSelectTabs = [
  'all',
  'featured',
  'recent',
  'liked',
  'official',
  'mine',
] as const;
export type Tabs = (typeof resourceSelectTabs)[number];

// The official/mine tabs let a creator link any of their own / the official
// component models regardless of base-model match (e.g. a VAE shared across SDXL
// variants). Mirrors the same predicate on the server picker service.
export function skipBaseModelForOwnTabs(tab: Tabs | undefined, selectSource?: string): boolean {
  return (tab === 'mine' || tab === 'official') && selectSource === 'modelVersion';
}

/** The fields the picker filters a hit's versions on. */
export type SelectableVersion = {
  id: number;
  baseModel: string;
  canGenerate?: boolean;
  canGenerateNext?: boolean;
  generatorLoaded?: boolean;
  samplingMode?: string | null;
  turbo?: boolean;
};

/** A document indexed before `versions.samplingMode` carries only `turbo`. */
const versionSamplingMode = (version: SelectableVersion) =>
  version.samplingMode ?? (version.turbo ? 'turbo' : null);

export type VersionHiddenReason =
  | 'added'
  | 'baseModel'
  | 'generate'
  | 'loaded'
  | 'samplingMode'
  | 'excluded';

type VersionScope = {
  canGenerate?: boolean;
  /** Which indexed coverage field the server gated this page on. */
  coverageNext?: boolean;
  /** Whether this user gets the expansion — the server resolved it for the same page. */
  member?: boolean;
  isCheckpoint?: boolean;
  loadedOnly?: boolean;
  samplingMode?: SamplingMode;
  excludeSamplingModes?: readonly string[];
  skipBaseModel: boolean;
  modelBaseModels: string[];
  excludedIds: number[];
};

/** The picker-wide part of the scope, the same for every hit. */
export type VersionFilter = Pick<
  VersionScope,
  'canGenerate' | 'loadedOnly' | 'samplingMode' | 'excludeSamplingModes' | 'excludedIds'
>;

/** Why the picker hides a version, or null when it may be picked. */
export function versionHiddenReason(
  version: SelectableVersion,
  scope: VersionScope
): VersionHiddenReason | null {
  if (scope.excludedIds.includes(version.id)) return 'added';
  if (
    !scope.skipBaseModel &&
    scope.modelBaseModels.length > 0 &&
    !scope.modelBaseModels.includes(version.baseModel)
  )
    return 'baseModel';
  if (
    scope.canGenerate &&
    !versionGeneratableFor(version, {
      coverageNext: scope.coverageNext,
      member: !!scope.member,
      isCheckpoint: !!scope.isCheckpoint,
    })
  )
    return 'generate';
  if (scope.loadedOnly && !version.generatorLoaded) return 'loaded';
  const mode = versionSamplingMode(version);
  if (scope.samplingMode && mode !== scope.samplingMode) return 'samplingMode';
  if (mode && scope.excludeSamplingModes?.includes(mode)) return 'excluded';
  return null;
}

/**
 * The versions of one hit a user may pick, re-checked client-side: the index filters MODELS, and
 * Meilisearch matching a nested array only proves some version qualified — so a card could otherwise
 * land on one that does not.
 */
export const selectableVersions = <V extends SelectableVersion>(
  versions: V[],
  scope: VersionScope
) => versions.filter((version) => !versionHiddenReason(version, scope));

/** Whether a page of hits needs its versions re-checked client-side; false passes the page through whole. */
export const needsVersionFilter = (
  f: Omit<VersionFilter, 'excludedIds'> & { resources: readonly unknown[] }
): boolean =>
  !!f.canGenerate ||
  f.resources.length > 0 ||
  f.loadedOnly ||
  !!f.samplingMode ||
  !!f.excludeSamplingModes?.length;

/** The chip asks a generate-price question, which is the wrong one for the other picker sources. */
export const showsPricingFilter = (selectSource: ResourceSelectSource): boolean =>
  selectSource === 'generation';

/**
 * Which version a picker card should open on.
 *
 * Meilisearch flattens `versions[]`, so the version that satisfied the pricing clause need not be the
 * one that satisfied the base-model clause, nor the first. Compatibility outranks price: a free
 * version this ecosystem cannot use is not a resource the viewer can generate with.
 *
 * With no pricing filter this returns the `preferred` version, else 0 — the short-circuit lives HERE
 * rather than at the call site so a test can reach it. Re-selecting on compatibility alone would
 * change which version an untouched picker opens on, which is the one thing this must never do.
 *
 * `preferred` is the version the caller knows is meant (the featured one); it wins whenever it is
 * compatible and the pricing filter allows it.
 */
export function pickInitialVersionIndex<T>(
  versions: T[],
  {
    filter,
    satisfiesFilter,
    isCompatible,
    preferred,
  }: {
    filter: ModelPricingFilter;
    satisfiesFilter: (version: T) => boolean;
    isCompatible: (version: T) => boolean;
    preferred?: (version: T) => boolean;
  }
): number {
  const meant = preferred ? versions.findIndex((v) => preferred(v) && isCompatible(v)) : -1;
  if (!hasPricingFilter(filter)) return Math.max(meant, 0);
  if (meant >= 0 && satisfiesFilter(versions[meant])) return meant;
  const both = versions.findIndex((v) => isCompatible(v) && satisfiesFilter(v));
  if (both >= 0) return both;
  const compatible = versions.findIndex(isCompatible);
  return compatible >= 0 ? compatible : 0;
}

/**
 * The image a picker card shows for its selected version. The search doc carries a cover for the
 * newest version of each base model, but `images[0]` is the model's primary cover: keep it while it
 * belongs to the selected version's base model (the creator's pick), else show that version's own.
 */
export function pickVersionCover<I extends { modelVersionId?: number | null }>(
  images: I[],
  versions: { id: number; baseModel: string }[],
  selected: { id: number; baseModel: string } | undefined
): I | undefined {
  const primary = images[0];
  if (!primary || !selected) return primary;
  const primaryBaseModel = versions.find((v) => v.id === primary.modelVersionId)?.baseModel;
  if (primaryBaseModel === selected.baseModel) return primary;
  return images.find((image) => image.modelVersionId === selected.id) ?? primary;
}

/**
 * A mounted card outlives a filter change, so a once-seeded `useState` would keep showing the version
 * the viewer just asked to hide. Keyed rather than reset by an effect.
 */
export function resolveSelectedIndex({
  override,
  filterKey,
  versionCount,
  initialIndex,
}: {
  override: { key: string; index: number } | null;
  filterKey: string;
  versionCount: number;
  initialIndex: number;
}): number {
  if (!override || override.key !== filterKey) return initialIndex;
  return override.index < versionCount ? override.index : initialIndex;
}

/**
 * The tRPC input a picker filter maps to. One place, because the wire between the chip and the query
 * is a single optional property — dropping it leaves the chip rendering, the count incrementing, and
 * the filter silently doing nothing, with typecheck green.
 */
export const toResourceSelectFilterInput = (filters: ResourceFilter) => ({
  filterTypes: filters.types,
  filterBaseModels: filters.baseModels,
  hidePaid: filters.hidePaid,
  filterLoaded: filters.loadedOnly,
  filterSamplingMode: filters.samplingMode,
  // A previous-release server knows only this.
  filterTurbo: filters.samplingMode === 'turbo',
});

export const resourceSort = {
  relevance: 'Relevance',
  popularity: 'Popularity',
  newest: 'Newest',
} as const;
export type ResourceSort = keyof typeof resourceSort;

export type ImageSelectSource = 'generation' | 'training' | 'uploaded';

export const imageSelectTrainingFilterSchema = z.object({
  hasLabels: z.boolean().nullable(),
  labelType: z.enum(constants.autoLabel.labelTypes).nullable(),
  statuses: z.array(z.enum(TrainingStatus)),
  types: z.array(z.enum(constants.trainingModelTypes)),
  mediaTypes: z.array(z.enum(constants.trainingMediaTypes)),
  baseModels: z.array(z.enum(baseModels)),
});
export type ImageSelectTrainingFilter = z.infer<typeof imageSelectTrainingFilterSchema>;

export const imageSelectProfileFilterSchema = z.object({
  mediaTypes: z.array(z.enum(MediaType)),
});
export type ImageSelectProfileFilter = z.infer<typeof imageSelectProfileFilterSchema>;
