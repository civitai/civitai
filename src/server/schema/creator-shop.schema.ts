import type { Prisma } from '@prisma/client';
import * as z from 'zod';
import { CosmeticShopSort } from '~/server/common/enums';
import {
  COSMETIC_SHOP_DEFAULT_PAGE_SIZE,
  COSMETIC_SIMILARITY_LIMIT,
} from '~/shared/constants/cosmetic-shop.constants';
import { CosmeticShopItemStatus, CosmeticType } from '~/shared/utils/prisma/enums';
import { STICKER_MAX_ASPECT_RATIO, STICKER_SIZE } from '~/shared/utils/sticker-token';
import {
  CREATOR_BOX_MAX_CONTENTS,
  CREATOR_BOX_MAX_TIERS,
  CREATOR_BOX_MIN_TIERS,
  CREATOR_BOX_STEEPNESS,
  type CreatorBoxSteepness,
} from '@civitai/shared/creator-box-rules';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

/**
 * Creator Shop input contracts. See docs/features/creator-shop.md.
 * Creator cosmetics reuse the existing Cosmetic + CosmeticShopItem tables.
 */

// Business rules (shared by client + server).
// Every type is seeded at the same value today; the point of the lookup is that
// sticker economics can be tuned later without touching badges.
const PRICE_FLOOR_DEFAULT = 500;

/** Minimum Buzz a creator may list this cosmetic type for individually. */
export const cosmeticPriceFloor = (type: CosmeticType): number => {
  switch (type) {
    case CosmeticType.Sticker:
    case CosmeticType.Badge:
    case CosmeticType.ProfileDecoration:
    case CosmeticType.ProfileBackground:
    case CosmeticType.ContentDecoration:
    default:
      return PRICE_FLOOR_DEFAULT;
  }
};

/**
 * Per-member contribution a pack must clear for this type. Summed per member
 * rather than multiplied, so a mixed-type pack prices correctly once these
 * diverge; it degenerates to `count × floor` while they're all equal.
 */
export const packItemFloor = (type: CosmeticType): number => {
  switch (type) {
    case CosmeticType.Sticker:
    case CosmeticType.Badge:
    case CosmeticType.ProfileDecoration:
    case CosmeticType.ProfileBackground:
    case CosmeticType.ContentDecoration:
    default:
      return PRICE_FLOOR_DEFAULT;
  }
};

/**
 * Cheap zod gate only — the floor is type-dependent, so the authoritative check
 * is `cosmeticPriceFloor(type)` in the service. Computed rather than aliased, so
 * it stays the true minimum across all types once these diverge and can never
 * reject something the real floor would allow.
 */
export const COSMETIC_PRICE_FLOOR_MIN = Math.min(
  ...Object.values(CosmeticType).map((type) => cosmeticPriceFloor(type))
);
export const CREATOR_SHOP_MAX_FEATURED = 6;
// Creator keeps this share of each sale; platform keeps the remainder.
export const CREATOR_SHOP_CREATOR_SHARE = 0.7;
// A price edit beyond ±this fraction of the last approved price re-enters review.
export const PRICE_REVIEW_THRESHOLD = 0.25;

// The single source of truth for how a sale splits. `sellerShare` (0-70, % of
// price) is the reseller's cut out of the creator's 70% pool; the creator keeps
// the remainder; the platform always keeps 30%. Used by the payout AND the UI
// so the numbers shown always match what's paid.
export function computeCreatorShopSplit(price: number, sellerShare = 0) {
  const creatorPool = Math.floor(price * CREATOR_SHOP_CREATOR_SHARE);
  const share = Math.min(70, Math.max(0, sellerShare));
  const sellerAmount = Math.floor(price * (share / 100));
  const creatorAmount = creatorPool - sellerAmount;
  const platformCut = price - creatorPool;
  return { creatorPool, sellerAmount, creatorAmount, platformCut };
}

/**
 * The rights affirmation a creator must accept before their artwork can be sold.
 * Bump the version whenever the wording changes — the statement is stored
 * verbatim on the item, so old records keep the text that was actually agreed to
 * and the version says which wording it was.
 */
export const RIGHTS_AFFIRMATION_VERSION = 1;
export const RIGHTS_AFFIRMATION_STATEMENT =
  'I own this artwork, or otherwise hold the rights to sell it, and I accept responsibility for any claim arising from it being sold on Civitai.';

// Animated artwork limits (maximums only — no minimums). Tune freely.
export const MAX_ANIMATION_FRAMES = 150;
export const MAX_ANIMATION_FPS = 30;
// Compare per-frame delays against this instead of computed fps so a 33ms
// (~30.3fps) encode of a nominal 30fps animation isn't rejected by rounding.
export const MIN_ANIMATION_FRAME_DELAY_MS = Math.floor(1000 / MAX_ANIMATION_FPS);

export const LOOP_SEAM_CHECK_LABEL = 'No empty frame where the loop restarts';
export const LOOP_SEAM_FIX_HINT = 'The last frame is blank: remove it and re-export';
// A lone transparent final frame (a video→webp export sampling past the clip's end) flashes
// empty once per loop; an intentional fade has an empty first frame or a run of them.
export function hasEmptyLoopSeam(frameHasContent: {
  first: boolean;
  penultimate: boolean;
  last: boolean;
}) {
  return frameHasContent.first && frameHasContent.penultimate && !frameHasContent.last;
}

// Cosmetic subtypes a creator may submit (merch is a separate, later product).
/** Review-queue filter value for packs, which have no CosmeticType of their own. */
export const PACK_FILTER_VALUE = 'Pack' as const;
/** Review-queue filter value for a creator's mystery pack: a box listing whose box has a seller. */
export const MYSTERY_PACK_FILTER_VALUE = 'MysteryPack' as const;
/** Above this value the review pane shows a content's shelf sales: a real price, not just a claimed one. */
export const SHELF_SALES_VALUE_THRESHOLD = 5_000;
/** A shop type filter: a CosmeticType, or the pack pseudo-type. */
export type ShopFilterType = CosmeticType | typeof PACK_FILTER_VALUE;
export const shopFilterTypeSchema = z.union([z.enum(CosmeticType), z.literal(PACK_FILTER_VALUE)]);

export const creatorCosmeticTypes = [
  CosmeticType.Badge,
  CosmeticType.ProfileDecoration,
  CosmeticType.ContentDecoration,
  CosmeticType.ProfileBackground,
  CosmeticType.SidebarBackground,
  CosmeticType.Sticker,
] as const;

const SUBMISSION_FEE_DEFAULT = 10000;
const SIDEBAR_BACKGROUND_SUBMISSION_FEE_DEFAULT = 5000;
/**
 * Packs list for less. The fee prices the review a submission costs, and a pack
 * has no artwork to validate — every member was reviewed and paid for when it
 * was submitted.
 */
const PACK_SUBMISSION_FEE_DEFAULT = 1000;
/** A mystery pack is built from the creator's own reviewed items, like a pack. */
const MYSTERY_PACK_SUBMISSION_FEE_DEFAULT = 1000;

/** What a creator pays to submit this cosmetic type for review. */
export const submissionFeeDefault = (type: CosmeticType): number => {
  switch (type) {
    case CosmeticType.SidebarBackground:
      return SIDEBAR_BACKGROUND_SUBMISSION_FEE_DEFAULT;
    case CosmeticType.Sticker:
    case CosmeticType.Badge:
    case CosmeticType.ProfileDecoration:
    case CosmeticType.ProfileBackground:
    case CosmeticType.ContentDecoration:
    default:
      return SUBMISSION_FEE_DEFAULT;
  }
};

/**
 * Operator-tunable submission fees. A pack and a mystery pack carry one figure
 * each rather than a per-type map because neither has a CosmeticType of its own.
 */
export type CreatorShopFees = {
  submission: Record<CreatorCosmeticType, number>;
  pack: number;
  mysteryPack: number;
};

export const DEFAULT_CREATOR_SHOP_FEES: CreatorShopFees = {
  submission: Object.fromEntries(
    creatorCosmeticTypes.map((type) => [type, submissionFeeDefault(type)])
  ) as Record<CreatorCosmeticType, number>,
  pack: PACK_SUBMISSION_FEE_DEFAULT,
  mysteryPack: MYSTERY_PACK_SUBMISSION_FEE_DEFAULT,
};

// A fee is charged before anything is reviewed, so a mistyped row must not reach
// the money path: anything outside this ceiling falls back to the default.
export const CREATOR_SHOP_FEE_MAX = 1_000_000;

// Buzz is integral, and each value falls back on its own rather than the row as
// a whole, so one bad number can't move the others.
const usableFee = (value: unknown, fallback: number): number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= CREATOR_SHOP_FEE_MAX
    ? value
    : fallback;

export const normalizeCreatorShopFees = (value: unknown): CreatorShopFees => {
  const row = (value ?? {}) as { submission?: unknown; pack?: unknown; mysteryPack?: unknown };
  const submission = (row.submission ?? {}) as Record<string, unknown>;
  return {
    submission: Object.fromEntries(
      creatorCosmeticTypes.map((type) => [
        type,
        usableFee(
          typeof submission === 'object' && submission !== null ? submission[type] : undefined,
          DEFAULT_CREATOR_SHOP_FEES.submission[type]
        ),
      ])
    ) as Record<CreatorCosmeticType, number>,
    pack: usableFee(row.pack, DEFAULT_CREATOR_SHOP_FEES.pack),
    mysteryPack: usableFee(row.mysteryPack, DEFAULT_CREATOR_SHOP_FEES.mysteryPack),
  };
};

// Consumables are priced per use, so a listing has to clear both floors.
export const STICKER_MIN_BUZZ_PER_USE = 5;
export const STICKER_DEFAULT_USES = 100;
// Bounds the creator's own 10x approval grant, which the flat submission fee
// does not scale with — the per-use price floor only governs what a BUYER pays.
export const STICKER_MAX_USES = 100;

/**
 * Minimum Buzz a creator may charge for a single top-up use.
 *
 * Deliberately NOT `cosmeticPriceFloor` — that governs what an *offer* may list
 * for (500), and charging that for one use would contradict the 5-Buzz-per-use
 * minimum the list price is already held to. Same per-type shape as the other
 * two floors so sticker economics stay tunable on their own.
 */
export const stickerPerUseFloor = (type: CosmeticType): number => {
  switch (type) {
    case CosmeticType.Sticker:
    default:
      return STICKER_MIN_BUZZ_PER_USE;
  }
};

// Consumables grant a balance rather than a thing, so buying one you already
// hold gives you more uses (D23). That makes them ineligible for the ownership
// discount and immune to the already-own check.
export const isConsumableCosmeticType = (type: CosmeticType): boolean =>
  type === CosmeticType.Sticker;

/**
 * A pack is a listing with no cosmetic of its own — its contents live in
 * `CosmeticShopItemCosmetic`. Nullable rather than pointed at a primary member
 * so an unmigrated read path fails loudly instead of silently rendering (and
 * granting) one cosmetic.
 */
export const isPackShopItem = (item: {
  cosmeticId: number | null;
  /** A mystery box listing has no cosmetic either. Required, so a row selected without it fails to compile. */
  itemDefinitionId: number | null;
}): boolean => item.cosmeticId == null && item.itemDefinitionId == null;

/** `isPackShopItem` as a `CosmeticShopItem` where clause. */
export const PACK_SHOP_ITEM_WHERE = { cosmeticId: null, itemDefinitionId: null } as const;

/**
 * Leaves out shop items whose seller deleted their account: a creator item's creator, or a pack's
 * lister or the creator of any of its members (each is paid from the sale). An official item (a cosmetic with no creator) has no seller to check; its addedById is the
 * moderator who listed it. Read at query time, so an account brought back by restoreUser sells again.
 */
export const LIVE_SELLER_SHOP_ITEM_WHERE: Prisma.CosmeticShopItemWhereInput = {
  OR: [
    {
      cosmeticId: null,
      OR: [{ addedById: null }, { addedBy: { deletedAt: null } }],
      members: { none: { cosmetic: { creator: { deletedAt: { not: null } } } } },
    },
    {
      cosmeticId: { not: null },
      cosmetic: { OR: [{ createdById: null }, { creator: { deletedAt: null } }] },
    },
  ],
};

export type PackMemberPricing = {
  cosmeticId: number;
  type: CosmeticType;
  /** The member's authoritative individual list price. */
  listPrice: number;
  /** Whether the pack's creator also created this member. */
  isOwn: boolean;
};

/**
 * Minimum a pack may be listed for. Foreign members must be covered at their
 * own list price so bundling can't undercut their creators; every member must
 * additionally clear its type's pack floor, summed rather than multiplied so a
 * mixed-type pack prices correctly once the per-type floors diverge.
 */
export const packPriceFloor = (members: PackMemberPricing[]): number => {
  const foreignSum = members.reduce((sum, m) => (m.isOwn ? sum : sum + m.listPrice), 0);
  const typeSum = members.reduce((sum, m) => sum + packItemFloor(m.type), 0);
  return Math.max(foreignSum, typeSum);
};

/**
 * Per-member discount shown to a buyer who already owns part of a pack (D16).
 * Only the pack creator's own portion is discountable — foreign members are
 * already covered at their list price, and discounting them would pay their
 * creator less than they listed for.
 *
 * Consumable members still carry weight in the split but earn no discount
 * (D23): owning one means the purchase tops it up, which is not a lesser good.
 * The weight they hold therefore stays with the pack creator rather than
 * inflating the discount on the rest.
 */
export const computePackOwnershipDiscount = ({
  packPrice,
  members,
  ownedCosmeticIds,
}: {
  packPrice: number;
  members: PackMemberPricing[];
  ownedCosmeticIds: number[];
}): { discount: number; perMember: { cosmeticId: number; discount: number }[] } => {
  const owned = new Set(ownedCosmeticIds);
  const foreignSum = members.reduce((sum, m) => (m.isOwn ? sum : sum + m.listPrice), 0);
  const ownPortion = Math.max(0, packPrice - foreignSum);
  const ownMembers = members.filter((m) => m.isOwn);
  const weightTotal = ownMembers.reduce((sum, m) => sum + m.listPrice, 0);

  const perMember = ownMembers.map((m) => {
    const eligible =
      weightTotal > 0 && owned.has(m.cosmeticId) && !isConsumableCosmeticType(m.type);
    // Floored individually (D18) so rounding favours the creator rather than
    // accumulating into a larger discount.
    return {
      cosmeticId: m.cosmeticId,
      discount: eligible ? Math.floor((m.listPrice / weightTotal) * ownPortion) : 0,
    };
  });

  return { discount: perMember.reduce((sum, m) => sum + m.discount, 0), perMember };
};

/**
 * A member the buyer created, listed by someone else.
 *
 * The buyer is neither charged for it, paid for it, nor granted it — charging
 * and then paying them back through the bank would cost them the platform's cut
 * to buy their own work. The charge and the grant derive from here; while
 * the grant read its own rule, a subtracted member was still granted, and a pack
 * of the buyer's own uncapped stickers minted free top-ups indefinitely.
 *
 * `computePackPayouts` states the rule a third time and is deliberately NOT
 * routed through this: its filter runs where `buyerId` may be absent, and `0`
 * is a real account id there, so the two disagree on a falsy buyer. Widen one
 * and you must widen the other by hand.
 */
export const isSelfAuthoredPackMember = (
  member: { createdById: number | null },
  buyerId: number | undefined,
  packCreatorId: number | null
) => !!buyerId && member.createdById === buyerId && member.createdById !== packCreatorId;

/**
 * How many of the members a pack was built with it can no longer deliver; only
 * zero is purchasable. The purchase refuses on it and the detail view disables
 * the button on it, so the two cannot disagree about a short pack.
 *
 * Measured against `meta.packMemberCount`, never the join rows: deleting a member
 * Cosmetic cascades its row away, so a live count shrinks with the pack and
 * agrees with itself. A pack with no recorded count cannot be shown whole, so it
 * counts as short rather than falling back to the rows.
 */
export const packMembersMissing = (packMemberCount: number | undefined, deliverableCount: number) =>
  packMemberCount == null ? 1 : Math.abs(packMemberCount - deliverableCount);

/**
 * What a specific viewer owes for a pack.
 *
 * Shared deliberately: the detail view quotes this and the purchase charges it.
 * Two implementations of the same arithmetic drifted apart once already — the
 * button subtracted a discount the server never applied — and the only way that
 * cannot recur is for there to be one.
 */
export const computePackAmountDue = ({
  packPrice,
  members,
  ownedCosmeticIds,
  buyerId,
  packCreatorId,
}: {
  packPrice: number;
  members: (PackMemberPricing & { createdById: number | null })[];
  ownedCosmeticIds: number[];
  buyerId?: number;
  packCreatorId: number | null;
}) => {
  const { discount, perMember } = computePackOwnershipDiscount({
    packPrice,
    members,
    ownedCosmeticIds,
  });
  const selfAuthored = buyerId
    ? members
        .filter((m) => isSelfAuthoredPackMember(m, buyerId, packCreatorId))
        .reduce((sum, m) => sum + m.listPrice, 0)
    : 0;

  // The pack's own lister is refused outright rather than priced specially — see
  // assertPackPurchasable. A second pricing branch here priced an all-own pack
  // at zero, which bought unlimited free consumable top-ups and a way to exhaust
  // a member's quantity so that *other* creators' packs containing it refused.
  return {
    discount,
    perMember,
    selfAuthored,
    amountDue: Math.max(0, packPrice - discount - selfAuthored),
  };
};

export type CreatorCosmeticType = (typeof creatorCosmeticTypes)[number];
export const isCreatorCosmeticType = (type: CosmeticType): type is CreatorCosmeticType =>
  (creatorCosmeticTypes as readonly CosmeticType[]).includes(type);

// Stickers render height-driven, so the constraint is on the long edge and the
// ratio rather than on width and height. The floor is derived from the jumbo
// render size so it can't drift away from what a 2x screen actually needs.
export const STICKER_MIN_LONG_EDGE = STICKER_SIZE.jumbo * 2;
export const STICKER_MAX_LONG_EDGE = 512;

/**
 * Per-type artwork requirements.
 * - `exact` — dimensions must match precisely.
 * - `atLeast` — width/height are minimums, and the upload must keep their ratio.
 * - `freeform` — any orientation within a ratio cap, sized by the long edge.
 */
export type CosmeticImageRequirement = { requireTransparency: boolean } & (
  | { kind: 'exact'; width: number; height: number }
  | { kind: 'atLeast'; width: number; height: number }
  | { kind: 'freeform'; minLongEdge: number; maxLongEdge: number; maxAspectRatio: number }
);
export const cosmeticImageRequirements = (type: CosmeticType): CosmeticImageRequirement => {
  switch (type) {
    case CosmeticType.ProfileDecoration:
      return { kind: 'atLeast', width: 120, height: 120, requireTransparency: true };
    case CosmeticType.ProfileBackground:
      return { kind: 'atLeast', width: 450, height: 144, requireTransparency: false };
    // Drawn across the 320px sidebar top at twice its size (SidebarBackgroundArt).
    case CosmeticType.SidebarBackground:
      return { kind: 'atLeast', width: 640, height: 480, requireTransparency: false };
    case CosmeticType.ContentDecoration:
      return { kind: 'atLeast', width: 256, height: 256, requireTransparency: true };
    case CosmeticType.Sticker:
      return {
        kind: 'freeform',
        minLongEdge: STICKER_MIN_LONG_EDGE,
        maxLongEdge: STICKER_MAX_LONG_EDGE,
        maxAspectRatio: STICKER_MAX_ASPECT_RATIO,
        requireTransparency: true,
      };
    case CosmeticType.Badge:
    default:
      return { kind: 'atLeast', width: 144, height: 144, requireTransparency: true };
  }
};

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

// Human-readable aspect ratio, e.g. 144×144 -> "1:1", 450×144 -> "25:8".
export const aspectRatioLabel = (width: number, height: number): string => {
  const g = gcd(width, height) || 1;
  return `${width / g}:${height / g}`;
};

// Dimensions requirement label — shared by the submit form and both validators.
export const cosmeticDimensionsLabel = (req: CosmeticImageRequirement): string => {
  switch (req.kind) {
    case 'exact':
      return `${req.width}×${req.height}px`;
    case 'atLeast':
      return `At least ${req.width}×${req.height}px · ${aspectRatioLabel(
        req.width,
        req.height
      )} ratio`;
    case 'freeform':
      return `${req.minLongEdge}–${req.maxLongEdge}px on the long edge · at most ${req.maxAspectRatio}:1, either orientation`;
  }
};

export const cosmeticDimensionsPass = (
  req: CosmeticImageRequirement,
  width: number,
  height: number
): boolean => {
  if (width <= 0 || height <= 0) return false;
  switch (req.kind) {
    case 'exact':
      return width === req.width && height === req.height;
    case 'atLeast': {
      const targetRatio = req.width / req.height;
      const ratioMatch = Math.abs(width / height - targetRatio) <= 0.02 * targetRatio;
      return width >= req.width && height >= req.height && ratioMatch;
    }
    case 'freeform': {
      const longEdge = Math.max(width, height);
      const shortEdge = Math.min(width, height);
      return (
        longEdge >= req.minLongEdge &&
        longEdge <= req.maxLongEdge &&
        longEdge / shortEdge <= req.maxAspectRatio
      );
    }
  }
};

// Computed SERVER-SIDE from the uploaded artwork and persisted to item meta so
// moderators can see them. Not accepted as client input.
export type AutoCheck = z.infer<typeof autoCheckSchema>;
export const autoCheckSchema = z.object({
  key: z.string(),
  label: z.string(),
  passed: z.boolean(),
  detail: z.string().optional(),
});

export type CosmeticImageMeta = z.infer<typeof cosmeticImageMetaSchema>;
export const cosmeticImageMetaSchema = z.object({
  width: z.number(),
  height: z.number(),
  hasTransparency: z.boolean(),
});

// Per-side fit adjustment for avatar decorations, stored on the cosmetic's
// `data.offsets` as pixels. Negative extends the frame outside the avatar —
// effectively scaling it up (see decorationFrameStyle).
export const CREATOR_OFFSET_LIMIT = 20;
export const MODERATOR_OFFSET_LIMIT = 50;
// The schema takes the moderator ceiling because moderators call the same procedures;
// the creator range is enforced in the service (`assertCreatorOffsets`).
const cosmeticOffsetSideSchema = z
  .number()
  .int()
  .min(-MODERATOR_OFFSET_LIMIT)
  .max(MODERATOR_OFFSET_LIMIT);
export type CosmeticOffsets = z.infer<typeof cosmeticOffsetsSchema>;
export const cosmeticOffsetsSchema = z.object({
  top: cosmeticOffsetSideSchema,
  right: cosmeticOffsetSideSchema,
  bottom: cosmeticOffsetSideSchema,
  left: cosmeticOffsetSideSchema,
});

const rightsAffirmedSchema = z
  .boolean()
  .refine((value) => value === true, 'You must confirm you have the rights to sell this artwork');

// The fee the form quoted. The server charges its own value and rejects the
// submission when the two disagree, so a form left open across a fee change
// can't be charged a number the creator never saw.
const quotedFeeSchema = z.number().int().min(0).max(CREATOR_SHOP_FEE_MAX);

// Minted by the client once per submission and resent on its retries. The fee is charged under an
// id derived from it, so a retry after an unanswered submit cannot charge again. Optional: without
// one, every call is a new submission charged under a new id, with no dedup.
const submissionIdempotencyKeySchema = z.string().uuid().optional();

export type SubmitCreatorShopItemInput = z.infer<typeof submitCreatorShopItemSchema>;
export const submitCreatorShopItemSchema = z
  .object({
    cosmeticType: z.enum(creatorCosmeticTypes),
    name: z.string().min(1).max(255),
    description: z.string().max(1000).nullish(),
    // CF image id from the upload. The server builds the cosmetic `data` from this
    // and validates the artwork itself (format/dimensions/transparency).
    imageUrl: z.string().min(1),
    animated: z.boolean().optional(),
    // Sticker only — the `:slug:` users type. Required for Sticker, ignored otherwise.
    slug: z.string().optional(),
    // Sticker only — uses granted per purchase.
    uses: z.number().int().positive().max(STICKER_MAX_USES).optional(),
    // Sticker only — what one additional use costs when a buyer runs out.
    // Intrinsic to the sticker, not to the offer: resale by reference means one
    // cosmetic can be listed at several prices, and a top-up must cost the same
    // whichever listing the buyer came through.
    pricePerUse: z.number().int().positive().optional(),
    price: z.number().int().min(COSMETIC_PRICE_FLOOR_MIN),
    availableQuantity: z.number().int().positive().nullish(),
    buzzType: z.enum(['green', 'yellow', 'blue']).default('yellow'),
    // Allow other creators to list this cosmetic, giving the seller this % of the
    // price (0-70, out of the creator's 70% pool).
    sellableByOthers: z.boolean().default(false),
    sellerShare: z.number().int().min(0).max(70).default(0),
    // Accept Blue Buzz from buyers (fully or partially); the creator is paid
    // blue for the blue-paid portion.
    acceptsBlueBuzz: z.boolean().default(false),
    // ProfileDecoration only — per-side fit adjustment (ignored for other types).
    offsets: cosmeticOffsetsSchema.nullish(),
    // The creator's affirmation that they hold the rights to sell this artwork.
    // Recorded on the item (see cosmeticShopItemMeta.rightsAffirmation).
    rightsAffirmed: rightsAffirmedSchema,
    quotedFee: quotedFeeSchema,
    idempotencyKey: submissionIdempotencyKeySchema,
  })
  .superRefine((input, ctx) => {
    // `uses` drives the buyer's balance AND the creator's 10x grant. Absent, both
    // read as unlimited — so a sticker without it sells an unlimited balance at a
    // finite price. Required here, at submission, rather than guessed downstream.
    if (input.cosmeticType === CosmeticType.Sticker && !input.uses)
      ctx.addIssue({
        code: 'custom',
        path: ['uses'],
        message: 'Stickers must specify how many uses a purchase grants',
      });
    // Without a per-use price there is nothing to offer a buyer who runs dry
    // mid-comment, and the price is never derived from the listing — so it is
    // required here rather than guessed later.
    if (input.cosmeticType === CosmeticType.Sticker && !input.pricePerUse)
      ctx.addIssue({
        code: 'custom',
        path: ['pricePerUse'],
        message: 'Stickers must specify what one additional use costs',
      });
  });

// A pack is flat by construction (D15): a member is always a cosmetic, never
// another pack, so the floor is a sum rather than a recursion and the delist
// cascade is one level deep.
export const PACK_MIN_MEMBERS = 2;
export const PACK_MAX_MEMBERS = 20;

export type SubmitCreatorShopPackInput = z.infer<typeof submitCreatorShopPackSchema>;
export const submitCreatorShopPackSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(1000).nullish(),
  // Members are named by cosmetic, not by listing: resale-by-reference means one
  // cosmetic can be reachable through several listings, and bundling must not
  // let the builder pick whichever of them is cheapest.
  memberCosmeticIds: z
    .array(z.number())
    .min(PACK_MIN_MEMBERS)
    .max(PACK_MAX_MEMBERS)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'A pack cannot contain the same cosmetic twice',
    }),
  // Authoritative floor is per-member and type-dependent, so the real check runs
  // in the service; this only rejects what no pack could ever clear.
  price: z
    .number()
    .int()
    .min(COSMETIC_PRICE_FLOOR_MIN * PACK_MIN_MEMBERS),
  availableQuantity: z.number().int().positive().nullish(),
  buzzType: z.enum(['green', 'yellow', 'blue']).default('yellow'),
  // Requested, not granted: the service clears it unless every member's own
  // listing accepts blue, since paying blue for a pack pays each member's
  // creator in blue.
  acceptsBlueBuzz: z.boolean().default(false),
  // Optional cover art. A pack's cover is a storefront image, not a cosmetic
  // anyone receives, so it has none of the artwork rules a cosmetic does — and
  // without one the card shows the contents instead.
  imageUrl: z.string().optional(),
  // Required only with a cover: it is a statement about artwork, and a pack
  // without one supplies none. Its members were each affirmed at submission.
  rightsAffirmed: rightsAffirmedSchema.optional(),
  quotedFee: quotedFeeSchema,
  idempotencyKey: submissionIdempotencyKeySchema,
});

export type UpdateCreatorShopPackInput = z.infer<typeof updateCreatorShopPackSchema>;
export const updateCreatorShopPackSchema = z.object({
  id: z.number(),
  name: z.string().min(1).max(255).optional(),
  description: z.string().max(1000).nullish(),
  price: z.number().int().min(COSMETIC_PRICE_FLOOR_MIN).optional(),
  availableQuantity: z.number().int().positive().nullish(),
  acceptsBlueBuzz: z.boolean().optional(),
  // `null` clears the cover; omitted leaves it as-is.
  imageUrl: z.string().nullish(),
  // Re-snapshots every member's floor, so changing contents re-prices the pack
  // against today's list prices rather than the ones it was built against.
  memberCosmeticIds: z
    .array(z.number())
    .min(PACK_MIN_MEMBERS)
    .max(PACK_MAX_MEMBERS)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'A pack cannot contain the same cosmetic twice',
    })
    .optional(),
  rightsAffirmed: rightsAffirmedSchema.optional(),
});

export type UpdateCreatorShopItemInput = z.infer<typeof updateCreatorShopItemSchema>;
export const updateCreatorShopItemSchema = z.object({
  id: z.number(),
  name: z.string().min(1).max(255).optional(),
  description: z.string().max(1000).nullish(),
  // Only present when replacing artwork (blocked once the item is published).
  imageUrl: z.string().optional(),
  animated: z.boolean().optional(),
  price: z.number().int().min(COSMETIC_PRICE_FLOOR_MIN).optional(),
  availableQuantity: z.number().int().positive().nullish(),
  // Payment term like price/quantity — editable on published items, no re-review.
  acceptsBlueBuzz: z.boolean().optional(),
  // Resale terms, same deal: editable after publish, no re-review. Changing them
  // only ever affects listings made from here on — creators already reselling
  // keep the share recorded on their UserCosmeticShopItemResale row.
  sellableByOthers: z.boolean().optional(),
  sellerShare: z.number().int().min(0).max(70).optional(),
  // ProfileDecoration only — null clears the adjustment; treated as a content
  // change (same rules as name/description/artwork).
  offsets: cosmeticOffsetsSchema.nullish(),
  // Sticker only. Omitted leaves the existing slug alone — replacing artwork must
  // not silently drop it, since owners' `:slug:` text depends on it.
  slug: z.string().optional(),
  uses: z.number().int().positive().max(STICKER_MAX_USES).optional(),
  pricePerUse: z.number().int().positive().optional(),
  // Required by the service when `imageUrl` replaces the artwork: the stored
  // affirmation covers the art that was submitted, so new art needs a new one.
  rightsAffirmed: rightsAffirmedSchema.optional(),
});

export type SetCreatorShopItemListedInput = z.infer<typeof setCreatorShopItemListedSchema>;
export const setCreatorShopItemListedSchema = z.object({
  id: z.number(),
  listed: z.boolean(),
});

export type CheckStickerSlugInput = z.infer<typeof checkStickerSlugSchema>;
export const checkStickerSlugSchema = z.object({
  slug: z.string(),
  // Editing an unpublished sticker: its own slug isn't a conflict with itself.
  excludeCosmeticId: z.number().optional(),
});

export type GetCreatorShopInput = z.infer<typeof getCreatorShopSchema>;
export const getCreatorShopSchema = z.object({
  userId: z.number(),
  // Moderator-only: return site-wide sample data so an empty/unset shop still
  // renders every populated section for design work. Honored only for mods.
  preview: z.boolean().optional(),
});

export type GetEarlyAccessPricesInput = z.infer<typeof getEarlyAccessPricesSchema>;
export const getEarlyAccessPricesSchema = z.object({
  modelVersionIds: z.array(z.number()).max(200),
});

// Cross-creator selling: resell another creator's sellable shop item (by id) in
// your own shop — a reference, not a copy, so the original owns price/inventory.
export type ResoldItemInput = z.infer<typeof resoldItemSchema>;
export const resoldItemSchema = z.object({
  shopItemId: z.number(),
});

// Storefront order of the caller's own resale listings.
export type ReorderResoldItemsInput = z.infer<typeof reorderResoldItemsSchema>;
export const reorderResoldItemsSchema = z.object({
  shopItemIds: z.array(z.number()).max(500),
});

// Who resells one of your items (and on what terms) — the creator-facing view of
// who a resale-terms change would affect.
export type GetShopItemResellersInput = z.infer<typeof getShopItemResellersSchema>;
export const getShopItemResellersSchema = z.object({
  shopItemId: z.number(),
});

export type GetPublicShopItemsInput = z.infer<typeof getPublicShopItemsSchema>;
export const getPublicShopItemsSchema = z.object({
  limit: z.number().min(1).max(100).default(50),
  cursor: z.number().optional(),
  cosmeticTypes: z.array(z.enum(CosmeticType)).optional(),
  // Matches the item title OR the owning creator's username.
  query: z.string().optional(),
});

// Site-wide community cosmetics hub on /shop — every published creator cosmetic
// from public shops. The only shop grid paged server-side; the others hold their
// whole (bounded) list already.
export type GetCommunityCosmeticsInput = z.infer<typeof getCommunityCosmeticsSchema>;
export const getCommunityCosmeticsSchema = z.object({
  limit: z.number().min(1).max(100).default(COSMETIC_SHOP_DEFAULT_PAGE_SIZE),
  page: z.number().min(1).default(1),
  // 'Pack' is not a CosmeticType — a pack has no cosmetic and therefore no type.
  // It rides in this filter because to a shopper it is one more kind of thing on
  // the same shelf.
  cosmeticTypes: z.array(shopFilterTypeSchema).optional(),
  sort: z.enum(CosmeticShopSort).default(CosmeticShopSort.Newest),
  // Viewer-scoped, so both are ignored for anonymous callers.
  wishlisted: z.boolean().optional(),
  owned: z.enum(['owned', 'notOwned']).optional(),
  // Capped quantity and/or a hard end date.
  limited: z.boolean().optional(),
  acceptsBlueBuzz: z.boolean().optional(),
  // Matched against the listing title and description, the cosmetic's own name,
  // and a sticker's slug. Empty after
  // trimming is dropped so a cleared search box doesn't filter on ''.
  query: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

export type ReviewCreatorShopItemInput = z.infer<typeof reviewCreatorShopItemSchema>;
export const reviewCreatorShopItemSchema = z
  .object({
    id: z.number(),
    // reject = terminal; request-changes = creator can edit & resubmit;
    // revert = pull a published item back into the review queue.
    action: z.enum(['approve', 'reject', 'request-changes', 'revert']),
    rejectionReason: z.string().max(1000).optional(),
    // A mystery pack's verdict names the edit (BoxRevision) the moderator reviewed.
    boxRevisionId: z.number().int().positive().optional(),
    // `shopItemReviewVersion` of the item as the moderator saw it; refused if it has moved since.
    // shortcut: optional so API callers keep working; make it required once none omit it.
    reviewedVersion: z.string().nullish(),
  })
  .refine((v) => v.action === 'approve' || !!v.rejectionReason?.length, {
    message: 'A note is required when rejecting, requesting changes, or reverting',
    path: ['rejectionReason'],
  });

export type TakedownCosmeticShopItemInput = z.infer<typeof takedownCosmeticShopItemSchema>;
export const takedownCosmeticShopItemSchema = z.object({
  id: z.number(),
  reason: z.string().min(1).max(1000),
});

export type RefundShopPurchasesInput = z.infer<typeof refundShopPurchasesSchema>;
export const refundShopPurchasesSchema = z.object({
  buzzTransactionIds: z.array(z.string().min(1)).min(1).max(50),
  clawback: z.boolean(),
  /** Also refund each buyer's unspent sticker top-up uses, on the same terms. */
  includeTopUps: z.boolean().default(false),
  reason: z.string().min(1).max(1000),
  dryRun: z.boolean().default(true),
});

export const reviewQueueSortValues = ['oldest', 'newest'] as const;
export type ReviewQueueSort = (typeof reviewQueueSortValues)[number];

// 'Pack' is not a CosmeticType — a pack has no cosmetic and therefore no type.
// It rides in this filter because to a moderator it is one more kind of thing
// in the same queue. So does a creator's mystery pack.
const reviewQueueType = z.union([
  z.enum(CosmeticType),
  z.literal(PACK_FILTER_VALUE),
  z.literal(MYSTERY_PACK_FILTER_VALUE),
]);

export const reviewQueueResaleValues = ['resellable', 'ownerOnly'] as const;
export const reviewQueueEventTagValues = ['tagged', 'untagged'] as const;
export const reviewQueueQuantityValues = ['limited', 'unlimited'] as const;

export type ReviewQueueFilters = z.infer<typeof reviewQueueFiltersSchema>;
const reviewQueueFiltersSchema = z.object({
  // No status = every status, Archived included (the queue's All tab).
  status: z.enum(CosmeticShopItemStatus).optional(),
  username: z.string().optional(),
  userId: z.number().optional(),
  cosmeticTypes: z.array(reviewQueueType).optional(),
  // A title, `@creator`, event tag or item id (`#123` or `123`).
  query: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((value) => (value ? value : undefined)),
  resale: z.enum(reviewQueueResaleValues).optional(),
  eventTags: z.enum(reviewQueueEventTagValues).optional(),
  quantity: z.enum(reviewQueueQuantityValues).optional(),
});

export type GetReviewQueueInput = z.infer<typeof getReviewQueueSchema>;
export const getReviewQueueSchema = reviewQueueFiltersSchema.extend({
  limit: z.number().min(1).max(100).default(20),
  page: z.number().min(1).optional(),
  // Oldest-first is the triage order the queue has always used, so it stays the
  // default; a moderator scanning an already-processed status wants newest.
  sort: z.enum(reviewQueueSortValues).default('oldest'),
});

export type GetReviewQueueCountsInput = z.infer<typeof getReviewQueueCountsSchema>;
export const getReviewQueueCountsSchema = reviewQueueFiltersSchema.extend({
  // The type chips to count within `status`; each is counted alone, ignoring `cosmeticTypes`.
  countTypes: z.array(reviewQueueType).max(10).default([]),
});

export const getCreatorReviewRecordSchema = z.object({ userId: z.number().int().positive() });

export const getReviewActorsSchema = z.object({
  userIds: z.array(z.number().int().positive()).min(1).max(100),
});

export type GetManageItemsInput = z.infer<typeof getManageItemsSchema>;
export const getManageItemsSchema = z.object({
  // Moderators may inspect another creator's shop by passing their userId.
  userId: z.number().optional(),
});

// Storefront section order + per-section visibility (stored in User.settings).
export const creatorShopSectionKeys = [
  'featured',
  'cosmetics',
  'resold',
  'services',
  'merch',
  'models',
  'mysteryPacks',
] as const;
export type CreatorShopSectionKey = (typeof creatorShopSectionKeys)[number];
export const creatorShopSectionSchema = z.object({
  key: z.enum(creatorShopSectionKeys),
  visible: z.boolean(),
});

export type UpdateCreatorShopSettingsInput = z.infer<typeof updateCreatorShopSettingsSchema>;
export const getCreatorShopSettingsSchema = z.object({
  // Moderators may read another creator's settings by passing their userId.
  userId: z.number().optional(),
});
export type GetCreatorShopSettingsInput = z.infer<typeof getCreatorShopSettingsSchema>;

export const updateCreatorShopSettingsSchema = z.object({
  // Moderators may target another creator's shop by passing their userId.
  userId: z.number().optional(),
  // Whether the shop is public. Off by default so creators can prep in private.
  enabled: z.boolean().optional(),
  showModels: z.boolean().optional(),
  featuredItemIds: z.array(z.number()).max(CREATOR_SHOP_MAX_FEATURED).optional(),
  description: z.string().max(1000).nullish(),
  coverImageId: z.number().nullish(),
  sections: z.array(creatorShopSectionSchema).optional(),
});

export const getSimilarCosmeticsSchema = z.object({
  cosmeticId: z.number(),
  limit: z.number().min(1).max(COSMETIC_SIMILARITY_LIMIT).optional(),
});
export type GetSimilarCosmeticsInput = z.infer<typeof getSimilarCosmeticsSchema>;

/**
 * The one gate for mystery pack procedures; don't check a subset. Packs need `creatorShop` and
 * `cosmeticPacks`, and the box they make needs `mysteryBox`.
 */
export const creatorMysteryPacksEnabled = (
  features: Pick<
    FeatureAccess,
    'creatorShop' | 'cosmeticPacks' | 'mysteryBox' | 'creatorMysteryPacks'
  >
) =>
  features.creatorShop &&
  features.cosmeticPacks &&
  features.mysteryBox &&
  features.creatorMysteryPacks;

/** A mystery pack's contents: cosmetic ids by tier, commonest first. */
const mysteryPackTiersSchema = z
  .array(z.array(z.number().int().positive()).min(1).max(CREATOR_BOX_MAX_CONTENTS))
  .min(CREATOR_BOX_MIN_TIERS)
  .max(CREATOR_BOX_MAX_TIERS)
  // Bounded here, before the service loads each item.
  .refine((tiers) => tiers.flat().length <= CREATOR_BOX_MAX_CONTENTS, {
    message: `A mystery pack holds at most ${CREATOR_BOX_MAX_CONTENTS} items`,
  })
  .refine((tiers) => new Set(tiers.flat()).size === tiers.flat().length, {
    message: 'A mystery pack cannot contain the same item twice',
  });

const mysteryPackProposalSchema = z.object({
  steepness: z.enum(Object.keys(CREATOR_BOX_STEEPNESS) as [CreatorBoxSteepness]),
  tiers: mysteryPackTiersSchema,
  price: z.number().int().positive(),
});

export type SubmitMysteryPackInput = z.infer<typeof submitMysteryPackSchema>;
export const submitMysteryPackSchema = mysteryPackProposalSchema.extend({
  name: z.string().min(1).max(255),
  description: z.string().max(1000).nullish(),
  imageUrl: z.string().optional(),
  rightsAffirmed: rightsAffirmedSchema.optional(),
  buzzType: z.enum(['green', 'yellow', 'blue']).default('yellow'),
  quotedFee: quotedFeeSchema,
  idempotencyKey: submissionIdempotencyKeySchema,
});

export type ReviseMysteryPackInput = z.infer<typeof reviseMysteryPackSchema>;
export const reviseMysteryPackSchema = mysteryPackProposalSchema.extend({ boxId: z.number() });

export type WithdrawMysteryPackRevisionInput = z.infer<typeof withdrawMysteryPackRevisionSchema>;
export const withdrawMysteryPackRevisionSchema = z.object({ boxId: z.number() });

export type LowerMysteryPackPriceInput = z.infer<typeof lowerMysteryPackPriceSchema>;
export const lowerMysteryPackPriceSchema = z.object({
  boxId: z.number(),
  price: z.number().int().positive(),
});
