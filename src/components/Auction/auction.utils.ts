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
} from '@civitai/shared/basemodel';
import { miscModelTypes } from '~/shared/constants/generation.constants';
import { AuctionBaseKind, ModelType } from '~/shared/utils/prisma/enums';
import { nsfwWordsSoft as nsfwWords } from '@civitai/mod-utils/prompt-audit/lists';

/** What an auction takes, as its AuctionBase row says. */
export type AuctionScope = { kind: AuctionBaseKind; addonKey: string | null };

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
 * model alone); see `getAddonAuctionKeys`. A key that names both is read as the surface.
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
 * The auction a model bids into: a checkpoint into the featured-checkpoints auction, an add-on into
 * the one keyed by its base model, else its surface.
 */
export function findModelAuction<T extends { auctionBase: AuctionScope }>(
  auctions: T[],
  { baseModel, isCheckpoint }: { baseModel: string; isCheckpoint: boolean }
): T | undefined {
  if (isCheckpoint) return auctions.find((a) => a.auctionBase.kind === AuctionBaseKind.checkpoints);
  for (const key of getAddonAuctionKeys(baseModel)) {
    const auction = auctions.find(
      (a) => a.auctionBase.kind === AuctionBaseKind.addons && a.auctionBase.addonKey === key
    );
    if (auction) return auction;
  }
}

export const getModelTypesForAuction = (ab: GetAuctionBySlugReturn['auctionBase'] | undefined) => {
  if (!ab) return [] as ResourceOptions;

  if (ab.kind === AuctionBaseKind.checkpoints) {
    const allowedBaseModels = getSelectableBaseModels(false)
      .map((b) => b.key)
      .filter((key) => canAuction(key));
    return [{ type: ModelType.Checkpoint, baseModels: allowedBaseModels }] as ResourceOptions;
  }

  if (ab.kind === AuctionBaseKind.misc) {
    return miscModelTypes.map((m) => ({
      type: m,
    })) as ResourceOptions;
  }

  return ab.addonKey ? getAddonAuctionOptions(ab.addonKey) : [];
};

/**
 * Whether an auction takes a version on this base model. The featured-checkpoints auction takes
 * any base model with an auction row, hidden ones included (its picker lists only the selectable
 * ones); Misc takes any; an add-on auction, the base models it lists for the type.
 */
export function auctionTakesBaseModel(
  { kind, addonKey }: AuctionScope,
  { modelType, baseModel }: { modelType: ModelType; baseModel: string }
): boolean {
  if (kind === AuctionBaseKind.checkpoints) return canAuction(baseModel);
  if (kind === AuctionBaseKind.misc) return true;
  if (!addonKey) return false;
  return getAddonAuctionOptions(addonKey).some(
    (o) => o.type === modelType && (o.baseModels ?? []).includes(baseModel)
  );
}
