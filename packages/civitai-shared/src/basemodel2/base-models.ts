import type { ModelType } from '@civitai/db-schema/enums';
import type {
  BaseModelRow,
  BaseModelSettings,
  LicenceRow,
  OutputType,
  SupportType,
} from '../catalogue/explicit/model';
import { BM } from '../catalogue/explicit/data';
import { catalogue, data, getBaseModel } from './catalogue';
import { getSurfaces } from './surfaces';

export { getBaseModelsByAir } from './catalogue';

/** Every base model, hidden and disabled included. */
export const allBaseModels: readonly BaseModelRow[] = data.baseModel;

/** Every base model's key, hidden and disabled included. */
export const baseModelKeys: readonly string[] = data.baseModel.map((b) => b.key);

/** What people see: the name where one is set, else the key. */
export function getBaseModelName(key: string): string {
  const b = getBaseModel(key);
  return b ? catalogue.name(b.id) : key;
}

/**
 * Base models an uploader may pick: moderators see every one, others only those not hidden.
 */
export function getSelectableBaseModels(isModerator?: boolean): BaseModelRow[] {
  return data.baseModel.filter((b) => isModerator || !b.hidden);
}

export function isHiddenBaseModel(key: string | null | undefined): boolean {
  return !!getBaseModel(key)?.hidden;
}

/** Only moderators may put a version on a hidden base model; see `getSelectableBaseModels`. */
export function canUseBaseModel(key: string, isModerator?: boolean): boolean {
  return !!isModerator || !isHiddenBaseModel(key);
}

export function isBaseModelDisabled(key: string | null | undefined): boolean {
  return !!getBaseModel(key)?.disabled;
}

/**
 * Generation switched off for a known base model: disabled, or its generation row turned off.
 * Narrower than `!isSupported`: a base model that never generated is not switched off, so paths
 * that skip the type check (a LoRA attached to a generation) can apply it.
 */
export function isGenerationSwitchedOff(key: string | null | undefined): boolean {
  const b = getBaseModel(key);
  if (!b) return false;
  return (
    b.disabled ||
    data.baseModelSupport.some(
      (r) => r.baseModelId === b.id && r.support === 'generation' && !r.enabled
    )
  );
}

/** The disabled base models' keys, for error messages that list them. */
export const disabledBaseModelKeys: readonly string[] = data.baseModel
  .filter((b) => b.disabled)
  .map((b) => b.key);

export type BaseModelSelectGroup = { group: string; items: { value: string; label: string }[] };

/**
 * Select options for base model inputs, grouped under the surface family each base model sits
 * in (else its surface). With a media type, only base models of that type; a group left empty
 * is dropped. `includeHidden` is for filtering images: a hidden base model has no uploads, but
 * images made with it (generation-only or retired base models) exist.
 */
export function getBaseModelSelectData(
  mediaType?: OutputType,
  { includeHidden = false }: { includeHidden?: boolean } = {}
): BaseModelSelectGroup[] {
  const groupOf = new Map(
    getSurfaces().flatMap((s) => s.baseModels.map((key) => [key, s.family?.name ?? s.name]))
  );
  const groups = new Map<string, BaseModelSelectGroup['items']>();
  for (const b of data.baseModel) {
    if ((b.hidden && !includeHidden) || (mediaType && !b.mediaTypes.includes(mediaType))) continue;
    const group = groupOf.get(b.key) ?? b.key;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push({ value: b.key, label: catalogue.name(b.id) });
  }
  return [...groups].map(([group, items]) => ({ group, items }));
}

/** The base model a brand-new upload starts on, with no earlier choice to go by. */
export const defaultUploadBaseModel = 'Anima';

/**
 * The media type for a base model; with several (Grok), the item's own where listed, else the
 * first. The 3D models answer 'model3d'.
 */
export function getBaseModelMediaType(key: string, itemType?: OutputType): OutputType | undefined {
  const b = getBaseModel(key);
  return b && catalogue.mediaType(b.id, itemType);
}

/**
 * Whether a base model makes this media type; any of several (Grok) counts. Undefined for an
 * unknown key and for Other, which lists none: callers decide whether that passes.
 */
export function makesMediaType(
  key: string | null | undefined,
  type: OutputType
): boolean | undefined {
  const types = getBaseModel(key)?.mediaTypes;
  return types?.length ? types.includes(type) : undefined;
}

export type MatureRestrictedSurface = NonNullable<BaseModelRow['matureRestricted']>[number];

// A stored base model string differing only in case is still restricted.
const baseModelByLowerKey = new Map(data.baseModel.map((b) => [b.key.toLowerCase(), b]));

/** Whether mature content is refused for this base model on `surface`; matched ignoring case. */
export function isMatureRestricted(
  key: string | null | undefined,
  surface: MatureRestrictedSurface
): boolean {
  return !!key && !!baseModelByLowerKey.get(key.toLowerCase())?.matureRestricted?.includes(surface);
}

/**
 * Whether a group of base models (a surface, an ecosystem) is restricted: only when every one in
 * it is, since SDXL holds SDXL Turbo but is not restricted. An empty group is not.
 */
export function isEveryMatureRestricted(
  keys: readonly string[],
  surface: MatureRestrictedSurface
): boolean {
  return keys.length > 0 && keys.every((key) => isMatureRestricted(key, surface));
}

export function matureRestrictedBaseModels(surface: MatureRestrictedSurface): string[] {
  return data.baseModel.filter((b) => b.matureRestricted?.includes(surface)).map((b) => b.key);
}

/**
 * Other: the catch-all for any architecture. It names no base model, so no fit can be proved for
 * or against it.
 */
export function isCatchAllBaseModel(key: string | null | undefined): boolean {
  return getBaseModel(key)?.id === BM.Other;
}

/**
 * The name search pages use; 'Stable Diffusion' for no base model and 'Other' for an unknown one.
 */
export function getBaseModelSeoName(key?: string | null): string {
  if (!key) return 'Stable Diffusion';
  const b = getBaseModel(key);
  return b ? catalogue.seoName(b.id) : 'Other';
}

export function getBaseModelLicence(key: string): LicenceRow | undefined {
  const b = getBaseModel(key);
  return b && catalogue.licence(b.id);
}

/** Its licence forbids commercial use: no purchases, licensing fees or creator earnings on it. */
export function isNonCommercialBaseModel(key?: string | null): boolean {
  return !!key && !!getBaseModelLicence(key)?.nonCommercial;
}

/** The exact string the base model's licence obliges the product to show, where it obliges one. */
export function getBaseModelAttribution(key: string): string | undefined {
  return getBaseModel(key)?.settings.attribution;
}

/** The credit or disclaimer the model page shows with the base model's licence. */
export function getBaseModelPoweredBy(key: string): string | undefined {
  return getBaseModel(key)?.settings.poweredBy;
}

export type LicenceAgreement = NonNullable<BaseModelSettings['agreement']>;

/** Civitai's own agreement covering use of this base model on Civitai, where it has one. */
export function getBaseModelAgreement(key: string): LicenceAgreement | undefined {
  return getBaseModel(key)?.settings.agreement;
}

/** The AIR ecosystem segment. */
export function getBaseModelAir(key: string): string | undefined {
  const b = getBaseModel(key);
  return b && catalogue.air(b.id);
}

/** The uploader asks whether a checkpoint file is full or pruned. */
export function hasPrunedFiles(key: string | null | undefined): boolean {
  const b = getBaseModel(key);
  return !!b && catalogue.prunedFiles(b.id);
}

/** The version editor offers a recommended clip skip. */
export function supportsClipSkip(key: string | null | undefined): boolean {
  const b = getBaseModel(key);
  return !!b && catalogue.clipSkip(b.id);
}

/**
 * Whether a base model generates (trains, auctions) at all, or for one add-on type. A disabled
 * or unknown base model supports nothing.
 */
export function isSupported(key: string, support: SupportType, modelType?: ModelType): boolean {
  const b = getBaseModel(key);
  return !!b && catalogue.isSupported(b.id, support, modelType);
}
