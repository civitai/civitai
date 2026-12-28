import type { Prisma } from '@prisma/client';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { refreshOwnedStickerCache } from '~/server/redis/caches';
import { TransactionType } from '~/shared/constants/buzz.constants';
import type {
  CosmeticPurchaseMeta,
  CosmeticShopItemMeta,
} from '~/server/schema/cosmetic-shop.schema';
import {
  computeCreatorShopSplit,
  computePackAmountDue,
  isConsumableCosmeticType,
  isSelfAuthoredPackMember,
  LIVE_SELLER_SHOP_ITEM_WHERE,
  packMembersMissing,
} from '~/server/schema/creator-shop.schema';
import {
  createBuzzTransaction,
  createMultiAccountBuzzTransaction,
  refundMultiAccountTransaction,
} from '~/server/services/buzz.service';
import { getBlockedPairIds } from '~/server/services/user-preferences.service';
import {
  isPrismaUniqueViolation,
  throwBadRequestError,
  withRetries,
} from '~/server/utils/errorHandling';
import { isEventShopItemData } from '~/server/events/event-shop-item';
import {
  assertConfirmedPrice,
  beginShopPurchase,
  chargeForShopPurchase,
  chargeRetryOptions,
  claimShopPurchase,
  markClaimPaid,
  purchaseStateUnknown,
  refundCallOptions,
  refundClaimedCharge,
  resumeShopPurchase,
  runPurchaseChecks,
  type ShopPurchaseClaim,
  type ShopPurchaseStart,
} from '~/server/services/shop-purchase-charge';
import { countShopItemSaleAfterGrant } from '~/server/services/cosmetic-shop-sale-count';
import { lockItemHolder } from '~/server/services/item-holder-lock';
import { stickerUsesFromCosmeticData } from '~/shared/utils/sticker-token';
import { CosmeticShopItemStatus, CosmeticType } from '~/shared/utils/prisma/enums';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';

export type PackMemberListing = {
  cosmeticId: number;
  name: string;
  type: CosmeticType;
  data: unknown;
  createdById: number | null;
  /** The member's own listing — a pack does not create one for it. */
  listingId: number;
  listingMeta: CosmeticShopItemMeta;
  addedById: number | null;
  availableQuantity: number | null;
  availableFrom: Date | null;
  availableTo: Date | null;
  /** Individual sales plus grants made through any pack, so an edition cap holds. */
  soldCount: number;
  /** Price snapshotted into the pack at build time. */
  floorAmount: number;
};

/**
 * Loads each member alongside the listing that authorises selling it.
 *
 * Delisted members are deliberately included: delisting stops individual sale
 * while staying bundlable, which is the whole reason `listed` exists. Archived
 * and never-published ones are not — withdrawn is withdrawn.
 */
export const getPackMembers = async (shopItemId: number): Promise<PackMemberListing[]> => {
  const rows = await dbRead.cosmeticShopItemCosmetic.findMany({
    where: { shopItemId },
    orderBy: { index: 'asc' },
    select: {
      cosmeticId: true,
      floorAmount: true,
      cosmetic: { select: { id: true, name: true, type: true, data: true, createdById: true } },
    },
  });
  if (!rows.length) return [];

  const cosmeticIds = rows.map((r) => r.cosmeticId);
  const listings = await dbRead.cosmeticShopItem.findMany({
    // `archivedAt` as well as `status`: a moderator archiving a listing through
    // the product editor stamps the date and leaves `status` alone, so a
    // status-only filter keeps selling it inside every pack that contains it.
    where: {
      cosmeticId: { in: cosmeticIds },
      status: CosmeticShopItemStatus.Published,
      archivedAt: null,
      // A member whose creator deleted their account is off sale, so the pack counts it missing
      // rather than paying its share into the deleted account.
      AND: [LIVE_SELLER_SHOP_ITEM_WHERE],
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      cosmeticId: true,
      unitAmount: true,
      meta: true,
      addedById: true,
      availableQuantity: true,
      availableFrom: true,
      availableTo: true,
      _count: { select: { purchases: true } },
    },
  });
  // A pack sale never writes a purchase row against the member's own listing, so
  // counting only those would let limited members be oversold through bundles.
  // Refunded components release their stock. A row still is not a delivery: one
  // is written for a durable the buyer already holds, which the grant skips.
  const packSales = await dbRead.userCosmeticShopPurchaseCosmetic.groupBy({
    by: ['cosmeticId'],
    where: { cosmeticId: { in: cosmeticIds }, purchase: { refunded: false } },
    _count: { cosmeticId: true },
  });
  const packSoldByCosmetic = new Map(packSales.map((s) => [s.cosmeticId, s._count.cosmeticId]));

  // The SAME listing the pack was priced against — the highest-priced one (see
  // resolvePackMembers). Picking a different listing here would price the pack
  // off one set of terms and then sell, pay out and stock-check it against
  // another, which is exactly what resale-by-reference makes possible.
  const listingByCosmetic = new Map<number, (typeof listings)[number]>();
  // Stock stays a property of the ONE listing the pack is priced and paid
  // against. Aggregating across listings sounds more correct and isn't: an
  // unlimited listing's sales counted against a limited listing's cap would
  // permanently sell out every pack containing that cosmetic, while neither
  // listing had.
  for (const listing of listings) {
    if (listing.cosmeticId == null) continue;
    const current = listingByCosmetic.get(listing.cosmeticId);
    if (!current || listing.unitAmount > current.unitAmount)
      listingByCosmetic.set(listing.cosmeticId, listing);
  }

  return rows.flatMap((row) => {
    const listing = listingByCosmetic.get(row.cosmeticId);
    if (!listing || !row.cosmetic) return [];
    return [
      {
        cosmeticId: row.cosmeticId,
        name: row.cosmetic.name,
        type: row.cosmetic.type,
        data: row.cosmetic.data,
        createdById: row.cosmetic.createdById,
        listingId: listing.id,
        listingMeta: (listing.meta ?? {}) as CosmeticShopItemMeta,
        addedById: listing.addedById,
        availableQuantity: listing.availableQuantity,
        availableFrom: listing.availableFrom,
        availableTo: listing.availableTo,
        soldCount: listing._count.purchases + (packSoldByCosmetic.get(row.cosmeticId) ?? 0),
        floorAmount: row.floorAmount,
      },
    ];
  });
};

/**
 * A pack accepts Blue Buzz only if every member's own listing does (zuri,
 * 2026-08-04). `acceptsBlueBuzz` is a creator's decision about their own
 * cosmetic, and paying blue for a pack pays each member's creator in blue, so
 * one opt-out has to veto the pack. Returns the members that block it, which is
 * what the pack builder needs to show.
 */
export const packBlueBuzzVeto = (members: PackMemberListing[]) =>
  members.filter((m) => !m.listingMeta.acceptsBlueBuzz);

/**
 * Every guard the single purchase enforces, answered once per member.
 *
 * The failure this exists to prevent is a rule that is correct for the pack and
 * wrong for a member: a pack must not sell a sold-out member, a withdrawn one,
 * or one whose creator the buyer has blocked. The pack's own status says nothing
 * about any of that.
 */
type PackPurchaseGateInput = {
  userId: number;
  members: PackMemberListing[];
  /** How many members the pack was built with (`meta.packMemberCount`). */
  memberCount: number | undefined;
  packCreatorId?: number | null;
  stickersEnabled?: boolean;
};

export const assertPackPurchasable = async (input: PackPurchaseGateInput) => {
  await assertPackSellableTo(input);
  assertPackMembersOnSale(input.members);
};

/** Whether this pack may be sold to this buyer at all, whatever today's stock. */
const assertPackSellableTo = async ({
  userId,
  members,
  memberCount,
  packCreatorId,
  stickersEnabled,
}: PackPurchaseGateInput) => {
  // The single purchase refuses a creator buying their own cosmetic; this is the
  // same rule one level up. Pricing it instead — charging only what is owed to
  // others — made an all-own pack free, and a free purchase is not merely a
  // discount: each one grants another consumable balance and consumes a member's
  // quantity, which is a way to make third-party packs containing that member
  // refuse. Their own members are already theirs; foreign ones can be bought
  // individually.
  if (packCreatorId && packCreatorId === userId)
    throw throwBadRequestError(
      "You can't buy your own pack — the items other creators made are on sale individually"
    );

  if (packMembersMissing(memberCount, members.length) > 0)
    throw throwBadRequestError('This pack contains an item that is no longer available');

  if (!stickersEnabled && members.some((m) => m.type === CosmeticType.Sticker))
    throw throwBadRequestError('This pack is not available');

  // Event items are gated per buyer (event window, team, paid Buzz only) at the
  // single purchase; a pack would grant them past all three.
  if (members.some((m) => isEventShopItemData(m.data)))
    throw throwBadRequestError('This pack is not available');

  const creatorIds = members
    .flatMap((m) => [m.createdById, m.addedById])
    .filter((id): id is number => id != null);
  if (creatorIds.length) {
    const blockedPairIds = await getBlockedPairIds(userId);
    // Same generic error as the single purchase so a block isn't revealed.
    if (creatorIds.some((id) => blockedPairIds.includes(id)))
      throw throwBadRequestError('This pack is not available');
  }
};

/** Today's stock and sale window of every member. */
const assertPackMembersOnSale = (members: PackMemberListing[]) => {
  const now = new Date();
  for (const member of members) {
    if (member.availableQuantity !== null && member.soldCount >= member.availableQuantity)
      throw throwBadRequestError('This pack contains an item that is sold out');
    // The single purchase refuses on both windows; a bundle must not be a way to
    // buy a member before its drop or after it ended.
    if (member.availableFrom && member.availableFrom > now)
      throw throwBadRequestError('This pack contains an item that is not available yet');
    if (member.availableTo && member.availableTo < now)
      throw throwBadRequestError('This pack contains an item that is no longer available');
  }
};

/**
 * Grants the members it is given — which is not every member of the pack. The
 * caller decides what the buyer was charged for; see `paidFor`.
 *
 * Two behaviours, per D16 and D23. A consumable the buyer already holds is not a
 * duplicate — the purchase adds uses, so it lands as `remaining + n` on the
 * existing holding. Everything else is granted only if lacking. Neither can be
 * expressed as `createMany({ skipDuplicates: true })`: the `UserCosmetic` key is
 * `[userId, cosmeticId, claimKey]` and each purchase carries a fresh claimKey,
 * so nothing ever collides and the skip never fires.
 */
export const grantPackMembers = async ({
  tx,
  userId,
  members,
  claimKey,
}: {
  tx: Prisma.TransactionClient;
  userId: number;
  members: PackMemberListing[];
  claimKey: string;
}) => {
  const consumable = members.filter((m) => isConsumableCosmeticType(m.type));
  const durable = members.filter((m) => !isConsumableCosmeticType(m.type));

  for (const member of consumable) {
    const uses = stickerUsesFromCosmeticData(member.data);
    // No usable `uses` means the grant would read as unlimited. That state is a
    // data fault (see creatorGrantRemaining), and honouring it here would sell
    // an unlimited balance at a finite price.
    if (!uses)
      throw throwBadRequestError('This pack contains an item that cannot be granted right now');
    await tx.$executeRaw`
      INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", "remaining")
      VALUES (${userId}, ${member.cosmeticId}, ${claimKey}, ${uses})
      ON CONFLICT ("userId", "cosmeticId", "claimKey")
      DO UPDATE SET "remaining" = COALESCE("UserCosmetic"."remaining", 0) + ${uses}
    `;
  }

  if (durable.length) {
    const owned = await tx.userCosmetic.findMany({
      where: { userId, cosmeticId: { in: durable.map((m) => m.cosmeticId) } },
      select: { cosmeticId: true },
    });
    const ownedIds = new Set(owned.map((o) => o.cosmeticId));
    const toGrant = durable.filter((m) => !ownedIds.has(m.cosmeticId));
    if (toGrant.length)
      await tx.userCosmetic.createMany({
        // Reads the balance rather than assuming NULL, exactly as the single
        // purchase does for every type. Partitioning on `isConsumableCosmeticType`
        // is an optimisation; if it ever disagrees with what a cosmetic's data
        // says, this branch must not be the one that grants unlimited uses.
        data: toGrant.map((m) => ({
          userId,
          cosmeticId: m.cosmeticId,
          claimKey,
          remaining: stickerUsesFromCosmeticData(m.data),
        })),
      });
  }
};

/**
 * What each party is owed for a pack sale.
 *
 * Foreign members pay their creator as if sold at the price snapshotted into the
 * pack, with their own listing's sellerShare. The pack creator is paid on the
 * remainder, so the platform's 30% comes out of every component.
 *
 * The invariant this function owes the rest of the system: total payout is at
 * most 70% of what was collected. It is enforced here rather than assumed from
 * the price floor, because the floor is checked against live list prices and the
 * payout runs off snapshots taken when the pack was built.
 */
export const computePackPayouts = ({
  packPrice,
  packCreatorId,
  members,
  buyerId,
  resaleShareByCosmeticId,
}: {
  /** What the buyer was actually charged, after any ownership discount. */
  packPrice: number;
  packCreatorId: number | null;
  members: PackMemberListing[];
  buyerId?: number;
  /**
   * cosmeticId → the seller share the pack creator snapshotted when they listed
   * that member for resale (`UserCosmeticShopItemResale`). Present only for
   * members the pack creator actually resells; the pack creator is then this
   * member's reseller, paid out of the member's own pool.
   */
  resaleShareByCosmeticId?: Map<number, number>;
}) => {
  const components: { cosmeticId: number; userId: number; amount: number; unitAmount: number }[] =
    [];

  const payable = members.filter(
    (m) =>
      m.createdById != null &&
      m.createdById !== packCreatorId &&
      // Paying the buyer for a member they created would round-trip their own
      // Buzz through the bank and burn the platform's 30% on the way. They are
      // not charged for it either — see the purchase path.
      m.createdById !== buyerId
  );
  // A platform cosmetic in a creator's pack is priced as a foreign member (it is
  // not `isOwn`), so its share of the price is the bank's. Left out of this
  // split, it fell into the remainder and paid the pack creator for it.
  const official = members.filter((m) => m.createdById == null && packCreatorId != null);
  const snapshotTotal = [...payable, ...official].reduce((sum, m) => sum + m.floorAmount, 0);

  // The floor is checked against LIVE list prices while payouts run off the
  // SNAPSHOT, so the two can diverge: a member re-priced down lets the pack be
  // re-priced down with it, while its component still pays the old, higher
  // amount. Unbounded, that pays out more than the pack collected — a mint, and
  // a repeatable one. Every component is therefore scaled into the collected
  // amount rather than trusted to fit inside it.
  const scale = snapshotTotal > packPrice && snapshotTotal > 0 ? packPrice / snapshotTotal : 1;

  let foreignTotal = 0;
  const attributed = new Map<number, number>();

  for (const member of payable) {
    // Floored per member, so scaling can only ever round in the platform's
    // favour and the total stays inside the price.
    const basis = scale === 1 ? member.floorAmount : Math.floor(member.floorAmount * scale);
    attributed.set(member.cosmeticId, Math.max(0, basis));
    if (basis <= 0) continue;
    foreignTotal += basis;
    // A member is resold by the pack creator only when a resale row exists for
    // it — resale is by reference (`UserCosmeticShopItemResale`), so the
    // member's own listing is always its creator's and its `addedById` never
    // names a reseller. The share comes from that snapshot, not the member's
    // current listing: the creator can cut it, or withdraw resale, long after
    // the pack was built on the terms they offered. The buyer can't be the
    // reseller here — a creator can't buy their own pack.
    const resaleShare = resaleShareByCosmeticId?.get(member.cosmeticId);
    const isReseller = resaleShare !== undefined && packCreatorId != null;
    const { creatorPool, sellerAmount, creatorAmount } = computeCreatorShopSplit(
      basis,
      isReseller ? resaleShare : 0
    );
    const resellerId = isReseller ? packCreatorId : null;
    if (resellerId && sellerAmount > 0) {
      if (creatorAmount > 0)
        components.push({
          cosmeticId: member.cosmeticId,
          userId: member.createdById as number,
          amount: creatorAmount,
          unitAmount: basis,
        });
      components.push({
        cosmeticId: member.cosmeticId,
        userId: resellerId,
        amount: sellerAmount,
        unitAmount: basis,
      });
    } else if (creatorPool > 0) {
      components.push({
        cosmeticId: member.cosmeticId,
        userId: member.createdById as number,
        amount: creatorPool,
        unitAmount: basis,
      });
    }
  }

  // Rounded up per member, the opposite of the payout basis, so a scaling crumb
  // lands with the bank rather than in the pack creator's remainder. Capped at
  // what the price has left, so the attributions never sum past it.
  let officialTotal = 0;
  for (const member of official) {
    const basis = scale === 1 ? member.floorAmount : Math.ceil(member.floorAmount * scale);
    const share = Math.max(0, Math.min(basis, packPrice - foreignTotal - officialTotal));
    attributed.set(member.cosmeticId, share);
    officialTotal += share;
  }

  const remainder = Math.max(0, packPrice - foreignTotal - officialTotal);

  // The rest of the price is the pack creator's, spread over their own members
  // by snapshot weight so a member's row says what it actually sold for.
  const own = members.filter((m) => m.createdById === packCreatorId);
  const ownWeight = own.reduce((sum, m) => sum + m.floorAmount, 0);
  for (const member of own)
    attributed.set(
      member.cosmeticId,
      ownWeight > 0 ? Math.floor((member.floorAmount / ownWeight) * remainder) : 0
    );

  // Not paid to the buyer: a pack creator buying their own pack is not charged
  // for their own portion (see computePackAmountDue), so there is nothing to pay
  // back — and paying it would book a Sell crediting them for a sale they funded.
  const packCreatorAmount =
    packCreatorId && packCreatorId !== buyerId ? computeCreatorShopSplit(remainder).creatorPool : 0;

  return {
    components,
    /**
     * cosmeticId → the part of `packPrice` this member was sold for. Sums to at
     * most `packPrice`. A member the buyer authored is absent: it was neither
     * charged for nor delivered.
     */
    attributed,
    foreignTotal,
    officialTotal,
    remainder,
    packCreatorAmount,
    scaled: scale !== 1,
  };
};

/**
 * cosmeticId → the pack creator's snapshotted seller share, for the foreign
 * members they resell. Keyed on the member's own listing (`listingId`), which is
 * the creator listing a resale row references. Empty when the pack creator
 * resells none of the members, which is the common case.
 */
export const packOwnerResaleShares = async (
  packCreatorId: number | null,
  members: PackMemberListing[]
): Promise<Map<number, number>> => {
  const shares = new Map<number, number>();
  if (!packCreatorId) return shares;
  const foreign = members.filter((m) => m.createdById !== packCreatorId);
  if (!foreign.length) return shares;

  const resales = await dbRead.userCosmeticShopItemResale.findMany({
    where: { userId: packCreatorId, shopItemId: { in: foreign.map((m) => m.listingId) } },
    select: { shopItemId: true, sellerShare: true },
  });
  if (!resales.length) return shares;

  const shareByListing = new Map(resales.map((r) => [r.shopItemId, r.sellerShare]));
  for (const member of foreign) {
    const share = shareByListing.get(member.listingId);
    if (share !== undefined) shares.set(member.cosmeticId, share);
  }
  return shares;
};

export const purchaseCosmeticPack = async ({
  userId,
  idempotencyKey,
  start,
  expectedAmount,
  shopItem,
  members,
  payWith = 'default',
  buzzType = 'yellow',
  stickersEnabled,
}: {
  userId: number;
  /** The buyer's purchase intent. A retry under the same key is answered from its claim (shop-purchase-charge.ts). */
  idempotencyKey?: string;
  /** The claim the caller already read under this key, so it is read once per purchase. */
  start?: ShopPurchaseStart;
  /** The amount due the buyer was shown. A different one is refused before anything is claimed. */
  expectedAmount?: number;
  shopItem: {
    id: number;
    title: string;
    unitAmount: number;
    addedById: number | null;
    meta: CosmeticShopItemMeta;
    memberCount: number | undefined;
  };
  members: PackMemberListing[];
  payWith?: 'default' | 'blue' | 'blue-first';
  buzzType?: BuzzSpendType;
  stickersEnabled?: boolean;
}) => {
  // The buyer's key when they sent one, so a retry of the same intent is
  // recognised; otherwise random rather than a timestamp: a pack is repeatable (a
  // consumable member tops up), so two calls in the same millisecond would share
  // an external id — and a duplicate reads as "the money already moved". The
  // claim is read before the checks below, unless the caller already read it.
  const { transactionId, existingClaim, pendingClaim, chargedBefore } =
    start ??
    (await beginShopPurchase({
      kind: 'pack',
      userId,
      shopItemId: shopItem.id,
      idempotencyKey,
      amount: shopItem.unitAmount,
    }));
  const claimContext = (amount: number) => ({
    shopItemId: shopItem.id,
    userId,
    transactionId,
    amount,
  });

  // What the buyer is charged for, which bounds what they receive without
  // equalling it — an already-owned durable is in here and is still skipped. A
  // member they authored was subtracted from the price, so granting it would
  // hand over a consumable balance nobody paid for, repeatable forever since an
  // uncapped listing never sells out.
  const paidFor = members.filter((m) => !isSelfAuthoredPackMember(m, userId, shopItem.addedById));

  // The discount is part of the price, not a label. Computed here, on the
  // writer, rather than trusted from the client — and from the same helper the
  // detail view renders, so the button and the charge cannot disagree.
  const owned = await dbWrite.userCosmetic.findMany({
    where: { userId, cosmeticId: { in: members.map((m) => m.cosmeticId) } },
    select: { cosmeticId: true },
  });
  const { amountDue } = computePackAmountDue({
    packPrice: shopItem.unitAmount,
    members: members.map((m) => ({
      cosmeticId: m.cosmeticId,
      type: m.type,
      listPrice: m.floorAmount,
      isOwn: m.createdById === shopItem.addedById,
      createdById: m.createdById,
    })),
    ownedCosmeticIds: [...new Set(owned.map((o) => o.cosmeticId))],
    buyerId: userId,
    packCreatorId: shopItem.addedById,
  });

  // Whether this pack may be sold to this buyer, and whether they still need
  // anything in it. Asked again on a retry, as state unknown: a kill switch or a
  // block still wins, and if a different purchase granted the rest meanwhile,
  // resuming could charge again for what they already hold, so that claim is
  // settled by hand instead.
  await runPurchaseChecks(pendingClaim, async () => {
    await assertPackSellableTo({
      userId,
      members,
      memberCount: shopItem.memberCount,
      packCreatorId: shopItem.addedById,
      stickersEnabled,
    });

    // AND across members, not the pack's own flag: the pack listing's
    // acceptsBlueBuzz is a request, and one member's opt-out vetoes it.
    if (payWith !== 'default') {
      if (!shopItem.meta.acceptsBlueBuzz || packBlueBuzzVeto(members).length)
        throw throwBadRequestError('This pack does not accept Blue Buzz');
    }

    // Ahead of both pricing guards, because an empty pack reaches them with an
    // empty `paidFor` and would be told the pack is the buyer's own work. Only a
    // pack recorded as built with zero members gets past assertPackSellableTo to
    // here.
    if (!members.length) throw throwBadRequestError('This pack has nothing left in it');

    // Both fire on an all-own pack priced at the floor, so this one goes first: an
    // empty `paidFor` names the input, while a zero price is an outcome several
    // different inputs reach. The buyer may hold none of these members — telling
    // them they already own it all is false in the case it is most likely to hit.
    if (!paidFor.length)
      throw throwBadRequestError(
        "Everything in this pack is your own work, so there's nothing here for you to buy"
      );

    if (amountDue <= 0) throw throwBadRequestError('You already own everything in this pack');
  });

  const fromAccountTypes: BuzzSpendType[] =
    payWith === 'blue-first' ? ['blue', buzzType] : [buzzType];

  // Today's member stock and sale windows, and today's amount due. A claim that
  // was charged passed them when it was made and is charged at its own amount;
  // any other request is held to them, a retry of an uncharged claim included
  // (as state unknown, so it must also still be at today's amount).
  await runPurchaseChecks(pendingClaim, async () => {
    if (chargedBefore) return;
    assertPackMembersOnSale(members);

    // The buyer confirmed a number on a button, and the amount due moves with
    // the pack's price and with what they own. Refused here, before the claim
    // is written, so a stale price leaves nothing behind for a retry to resume.
    assertConfirmedPrice({ existingClaim, expectedAmount, amountDue });
  });

  // A resumed claim charges what it claimed; its expected amount is checked
  // against that.
  const claim: ShopPurchaseClaim = existingClaim
    ? await resumeShopPurchase(claimContext(existingClaim.amount), existingClaim, expectedAmount)
    : await claimShopPurchase(claimContext(amountDue), expectedAmount);
  const amountCharged = claim.amount;
  const chargeContext = { shopItemId: shopItem.id, userId, transactionId, amount: amountCharged };
  const transaction = await chargeForShopPurchase(
    () =>
      createMultiAccountBuzzTransaction(
        {
          fromAccountId: userId,
          fromAccountTypes,
          toAccountId: 0,
          amount: amountCharged,
          type: TransactionType.Purchase,
          description: `Cosmetic pack purchase - ${shopItem.title}`,
          externalTransactionIdPrefix: transactionId,
        },
        chargeRetryOptions
      ),
    chargeContext,
    claim
  );
  // 🔴 NOT a 400, and that changed meaning recently. The Buzz service answered
  // and created nothing, which is AMBIGUOUS — the charge may have happened. The
  // sticker purchase flow now reads a 4xx as "nothing was charged, retry as a
  // new intent", so raising a refusal here would release an idempotency key on a
  // failure that may already have taken the money. The shop path's identical
  // case is a 500 for the same reason.
  if (!transaction.transactionCount) throw new Error('There was an error creating the transaction');
  const bluePaid = transaction.transactionIds
    .filter((t) => t.accountType === 'blue')
    .reduce((sum, t) => sum + t.amount, 0);

  // Loaded once, before the write, and reused by both payout computations so the
  // attribution written in the transaction and the payout after it agree.
  const resaleShareByCosmeticId = await packOwnerResaleShares(shopItem.addedById, members);

  try {
    await dbWrite.$transaction(async (tx) => {
      await markClaimPaid(tx, transactionId);
      await lockItemHolder(tx, userId);

      await tx.userCosmeticShopPurchases.create({
        data: {
          userId,
          cosmeticId: null,
          shopItemId: shopItem.id,
          unitAmount: amountCharged,
          buzzTransactionId: transactionId,
          refunded: false,
        },
      });

      const { attributed } = computePackPayouts({
        packPrice: amountCharged,
        packCreatorId: shopItem.addedById,
        members,
        buyerId: userId,
        resaleShareByCosmeticId,
      });

      // A row is what getPackMembers counts into a member's `soldCount`, which
      // its own listing's `availableQuantity` then refuses against. A withheld
      // member was neither charged for nor delivered, so recording one spent an
      // edition of the buyer's own work on a sale that did not happen.
      await tx.userCosmeticShopPurchaseCosmetic.createMany({
        data: paidFor.map((m) => ({
          buzzTransactionId: transactionId,
          cosmeticId: m.cosmeticId,
          // Never the snapshot: on a scaled sale that over-credits the member's
          // creator, and the rows then sum past what the buyer paid.
          unitAmount: attributed.get(m.cosmeticId) ?? 0,
        })),
      });

      await grantPackMembers({ tx, userId, members: paidFor, claimKey: transactionId });
    });
  } catch (error) {
    // With a client key, a unique violation here means a request with the same
    // key recorded this purchase first; the prefix is shared with it, so it is
    // not refunded from here.
    if (idempotencyKey && isPrismaUniqueViolation(error))
      throw purchaseStateUnknown({ ...chargeContext, error }, 'same key already recorded');

    // Charged and not fully refunded is "state unknown", logged for
    // reconciliation; only a refund known to cover the charge reaches the
    // refusal below.
    await refundClaimedCharge(
      () =>
        refundMultiAccountTransaction(
          {
            externalTransactionIdPrefix: transactionId,
            description: `Failed to purchase cosmetic pack - ${shopItem.title}`,
            // So the refund can be traced to its claim.
            details: { claim: transactionId },
          },
          refundCallOptions
        ),
      { ...chargeContext, error }
    );
    logToAxiom({
      level: 'error',
      message: 'Failed to grant a pack purchase',
      data: { shopItemId: shopItem.id, userId, transactionId, error },
    });
    throw throwBadRequestError('Failed to purchase pack');
  }

  // Outside the try: the money moved and the grant committed, so a cache refresh
  // failing here is not grounds for refunding someone who kept their cosmetics.
  await refreshOwnedStickerCache([userId]);

  try {
    await withRetries(async () => {
      const price = amountCharged;
      const { components, packCreatorAmount, scaled } = computePackPayouts({
        packPrice: price,
        packCreatorId: shopItem.addedById,
        members,
        buyerId: userId,
        resaleShareByCosmeticId,
      });
      // Reaching this means a pack sold for less than its members' snapshots,
      // which the floor and the re-snapshot both exist to prevent. Everyone is
      // paid proportionally less, so the shortfall is real money and silence
      // makes it invisible until a creator counts it themselves. Logged here
      // rather than inside computePackPayouts, which is also called inside the
      // write transaction and would emit twice.
      if (scaled)
        void logToAxiom({
          level: 'error',
          message: 'Pack payouts scaled down to fit the collected amount',
          data: { shopItemId: shopItem.id, userId, transactionId, price },
          // `.catch`, not `await`: a degraded Axiom returns a rejecting promise,
          // and unattached that is an unhandled rejection.
        });
      const recipients = [
        ...components.map((c) => ({
          userId: c.userId,
          amount: c.amount,
          cosmeticId: c.cosmeticId,
        })),
        ...(shopItem.addedById && packCreatorAmount > 0
          ? [{ userId: shopItem.addedById, amount: packCreatorAmount, cosmeticId: null }]
          : []),
      ];

      // Paid in the colors the buyer paid with, pro-rated and floored per
      // recipient, exactly as a single purchase does.
      const payouts = recipients.flatMap((r) => {
        const blueAmount = price > 0 ? Math.floor((r.amount * bluePaid) / price) : 0;
        return [
          { ...r, amount: blueAmount, color: 'blue' as BuzzSpendType },
          { ...r, amount: r.amount - blueAmount, color: buzzType },
        ].filter((p) => p.amount > 0);
      });

      const paid = await Promise.all(
        payouts.map(async (p) => {
          const { transactionId: payoutTransactionId } = await createBuzzTransaction({
            fromAccountId: 0,
            toAccountId: p.userId,
            toAccountType: p.color,
            amount: p.amount,
            type: TransactionType.Sell,
            description: `A user has purchased your cosmetic - ${shopItem.title}`,
            // Unique per recipient, color AND member: one user can be paid for
            // several members of the same pack.
            externalTransactionId: `${transactionId}:sell:${p.userId}:${p.color}:${
              p.cosmeticId ?? 'pack'
            }`,
            details: { purchasedBy: userId, originalAmount: price },
          });
          return {
            userId: p.userId,
            amount: p.amount,
            color: p.color,
            transactionId: payoutTransactionId ?? undefined,
          };
        })
      );

      await dbWrite.userCosmeticShopPurchases.update({
        where: { buzzTransactionId: transactionId },
        data: {
          meta: {
            payouts: paid,
            platformCut: price - paid.reduce((sum, p) => sum + p.amount, 0),
          } satisfies CosmeticPurchaseMeta as Prisma.InputJsonValue,
        },
      });
    }, 3);
  } catch (e) {
    logToAxiom({
      level: 'error',
      message: 'Failed to distribute pack funds',
      data: { shopItemId: shopItem.id, userId, transactionId, error: e },
    });
  }

  // After the payouts: a wait on the listing row must not delay paying the creators.
  await countShopItemSaleAfterGrant(shopItem.id);

  return {
    transactionId,
    // Names, not ids: the completion modal tells the buyer what they just got.
    // The paid-for set, not the delivered one — a durable they already owned is
    // still listed here, as it was before packs withheld anything.
    granted: paidFor.map((m) => ({ cosmeticId: m.cosmeticId, name: m.name, type: m.type })),
  };
};
