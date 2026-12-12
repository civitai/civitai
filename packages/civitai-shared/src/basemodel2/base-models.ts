import type { ModelType } from '@civitai/db-schema/enums';
import type {
  BaseModelRow,
  LicenceRow,
  OutputType,
  SupportType,
} from '../catalogue/explicit/model';
import { catalogue, data, getBaseModel } from './catalogue';
import { getSurfaces } from './surfaces';

/** Every base model, hidden and disabled included. Replaces `baseModelRecords`, `baseModels`. */
export const allBaseModels: readonly BaseModelRow[] = data.baseModel;

/** What people see: the name where one is set, else the key. */
export function getBaseModelName(key: string): string {
  const b = getBaseModel(key);
  return b ? catalogue.name(b.id) : key;
}

/**
 * Base models an uploader may pick: moderators see every one, others only those not hidden.
 * Replaces `getActiveBaseModels` and `activeBaseModels`.
 */
export function getSelectableBaseModels(isModerator?: boolean): BaseModelRow[] {
  return data.baseModel.filter((b) => isModerator || !b.hidden);
}

/** Whether a base model is disabled. */
export function isBaseModelDisabled(key: string | null | undefined): boolean {
  return !!getBaseModel(key)?.disabled;
}

/** The disabled base models' keys, for error messages that list them. Replaces `DEPRECATED_BASE_MODELS`. */
export const disabledBaseModelKeys: readonly string[] = data.baseModel
  .filter((b) => b.disabled)
  .map((b) => b.key);

export type BaseModelSelectGroup = { group: string; items: { value: string; label: string }[] };

/**
 * Select options for base model inputs, grouped under the surface family each base model sits
 * in (else its surface). With a media type, only base models of that type; a group left empty
 * is dropped. Replaces `baseModelSelectData`.
 */
export function getBaseModelSelectData(mediaType?: OutputType): BaseModelSelectGroup[] {
  const groupOf = new Map(
    getSurfaces().flatMap((s) => s.baseModels.map((key) => [key, s.family?.name ?? s.name]))
  );
  const groups = new Map<string, BaseModelSelectGroup['items']>();
  for (const b of data.baseModel) {
    if (b.hidden || (mediaType && !b.mediaTypes.includes(mediaType))) continue;
    const group = groupOf.get(b.key) ?? b.key;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push({ value: b.key, label: catalogue.name(b.id) });
  }
  return [...groups].map(([group, items]) => ({ group, items }));
}

/** The base model a brand-new upload starts on, with no earlier choice to go by. Replaces `defaultBaseModel`. */
export const defaultUploadBaseModel = 'Anima';

/**
 * The media type for a base model; with several (Grok), the item's own where listed, else the
 * first. The 3D models answer 'model3d'. Replaces `getBaseModelMediaType`.
 */
export function getBaseModelMediaType(key: string, itemType?: OutputType): OutputType | undefined {
  const b = getBaseModel(key);
  return b && catalogue.mediaType(b.id, itemType);
}

/**
 * The name search pages use. Replaces `getBaseModelSeoName`, keeping its answers for no base
 * model ('Stable Diffusion') and an unknown one ('Other').
 */
export function getBaseModelSeoName(key?: string | null): string {
  if (!key) return 'Stable Diffusion';
  const b = getBaseModel(key);
  return b ? catalogue.seoName(b.id) : 'Other';
}

/** Replaces `getBaseModelLicense`. */
export function getBaseModelLicence(key: string): LicenceRow | undefined {
  const b = getBaseModel(key);
  return b && catalogue.licence(b.id);
}

/** The AIR ecosystem segment. Replaces `getAirEcosystem`'s base model lookup. */
export function getBaseModelAir(key: string): string | undefined {
  const b = getBaseModel(key);
  return b && catalogue.air(b.id);
}

/** The uploader asks whether a checkpoint file is full or pruned. Replaces `baseModelHasFileSize`. */
export function hasPrunedFiles(key: string | null | undefined): boolean {
  const b = getBaseModel(key);
  return !!b && catalogue.prunedFiles(b.id);
}

/** The version editor offers a recommended clip skip. Replaces `baseModelSupportsClipSkip`. */
export function supportsClipSkip(key: string | null | undefined): boolean {
  const b = getBaseModel(key);
  return !!b && catalogue.clipSkip(b.id);
}

/**
 * Whether a base model generates (trains, auctions) at all, or for one add-on type. A disabled
 * or unknown base model supports nothing. Replaces `isModelSupported`,
 * `isBaseModelGenerationSupported` and `hasGenerationSupport` for base model keys.
 */
export function isSupported(key: string, support: SupportType, modelType?: ModelType): boolean {
  const b = getBaseModel(key);
  return !!b && catalogue.isSupported(b.id, support, modelType);
}
