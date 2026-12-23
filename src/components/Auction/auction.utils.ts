import type { ResourceSelectOptions } from '~/components/ImageGeneration/GenerationForm/resource-select.types';
import type { GetAuctionBySlugReturn } from '~/server/services/auction.service';
import {
  canAuction,
  getAddonAuctionKeys,
  getBaseModel,
  getMergedAddonOptions,
  getSelectableBaseModels,
  getSurfaceBaseModels,
  getSurfaceGeneratingBaseModels,
} from '@civitai/shared/basemodel2';
import { miscModelTypes } from '~/shared/constants/generation.constants';
import { ModelType } from '~/shared/utils/prisma/enums';
import { nsfwWordsSoft as nsfwWords } from '@civitai/mod-utils/prompt-audit/lists';

// export const modelsToAddToCollection = 3;
export const miscAuctionName = 'Misc';

export const getCleanedNSFWWords = () => {
  return nsfwWords.filter((word) => /^[a-zA-Z ]+$/.test(word));
};
const cleanedWords = getCleanedNSFWWords();
export const hasNSFWWords = (str: string | undefined) => {
  if (!str || !str.length) return false;
  return cleanedWords.some((word) => str.toLowerCase().includes(word.toLowerCase()));
};

type ResourceOptions = Exclude<ResourceSelectOptions['resources'], undefined>;

/**
 * The add-ons an add-on auction takes: those that generate on a checkpoint it covers. Its key
 * is a surface key (the surface's generating base models) or else a base model key (that base
 * model alone); see `getAddonAuctionKeys`. Many keys name both, and the stored keys were
 * ecosystem keys, so the surface wins.
 */
function getAddonAuctionOptions(auctionKey: string): ResourceOptions {
  const checkpoints = getSurfaceBaseModels(auctionKey).length
    ? getSurfaceGeneratingBaseModels(auctionKey)
    : getBaseModel(auctionKey)
    ? [auctionKey]
    : [];
  return getMergedAddonOptions(checkpoints, { skipCheckpoint: true }).map(
    ({ type, full, partial }) => ({
      type,
      baseModels: full,
      partialSupport: partial.filter((b) => !full.includes(b)),
    })
  );
}

/**
 * The auction a model bids into: a checkpoint into the featured-checkpoints auction (no key), an
 * add-on into the one keyed by its base model, else its surface.
 */
export function findModelAuction<T extends { auctionBase: { ecosystem: string | null } }>(
  auctions: T[],
  { baseModel, isCheckpoint }: { baseModel: string; isCheckpoint: boolean }
): T | undefined {
  if (isCheckpoint) return auctions.find((a) => a.auctionBase.ecosystem === null);
  for (const key of getAddonAuctionKeys(baseModel)) {
    const auction = auctions.find((a) => a.auctionBase.ecosystem === key);
    if (auction) return auction;
  }
}

export const getModelTypesForAuction = (ab: GetAuctionBySlugReturn['auctionBase'] | undefined) => {
  if (!ab) return [] as ResourceOptions;

  if (ab.ecosystem === null) {
    const allowedBaseModels = getSelectableBaseModels(false)
      .map((b) => b.key)
      .filter((key) => canAuction(key));
    return [{ type: ModelType.Checkpoint, baseModels: allowedBaseModels }] as ResourceOptions;
  }

  if (ab.ecosystem === miscAuctionName) {
    return miscModelTypes.map((m) => ({
      type: m,
    })) as ResourceOptions;
  }

  return getAddonAuctionOptions(ab.ecosystem);
};

/**
 * Whether an auction takes a version on this base model. The featured-checkpoints auction (no key)
 * takes any base model with an auction row, hidden ones included (its picker lists only the
 * selectable ones); Misc takes any; an add-on auction, the base models it lists for the type.
 */
export function auctionTakesBaseModel(
  auctionKey: string | null,
  { modelType, baseModel }: { modelType: ModelType; baseModel: string }
): boolean {
  if (auctionKey === null) return canAuction(baseModel);
  if (auctionKey === miscAuctionName) return true;
  return getAddonAuctionOptions(auctionKey).some(
    (o) => o.type === modelType && (o.baseModels ?? []).includes(baseModel)
  );
}
