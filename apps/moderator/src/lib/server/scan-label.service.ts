import { sql, type ExpressionBuilder, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { moderatorWithheldSql } from '@civitai/shared/retracted-media-tier';
import { PRE_CUTOFF_VOID_REASON } from '@civitai/shared/scan-label-void';
import { dbRead, dbWrite } from './db';
import { listWithheldIds, restrictedImageIds } from './retracted-media';
import { logToAxiom } from './axiom';
import { createCache } from './cache';
import { imageIsBlocked } from './scan-label-void';
import {
  BLOCK_MAJORITY,
  CSAM_HOLD_REASON,
  CSAM_HOLD_VOID_REASON,
  BLOCKED_ELSEWHERE_VOID_REASON,
  dayBounds,
  effectiveQuota,
  LEASE_MS,
  QUEUE_MIX,
  utcDayStart,
  type QueueSource,
  type BlockReason,
  VOTES_PER_ITEM,
  type ScanLabelCard,
  type ScanLabelFilters,
  type ReleaseReason,
  type SkipReason,
} from '$lib/scan-labels';

export type VoteResult =
  | {
      ok: true;
      votes: number;
      blockVotes: number;
      /** This vote is the one that made a block the majority. Exactly one vote per item can be. */
      reachedBlockMajority: boolean;
      decided: boolean;
    }
  | {
      ok: false;
      reason:
        | 'not-open'
        | 'already-voted'
        | 'full'
        | 'released'
        | 'blocked-elsewhere'
        | 'dismissed';
    };

type Db = Kysely<DB> | Transaction<DB>;

/**
 * Void reasons a CSAM-realistic vote still gets through, from a moderator the item was served to, so a
 * CSAM call is never lost to a void; each maps to the refusal any other vote on such an item gets.
 */
const LATE_HOLD_VOIDS: Readonly<Record<string, 'blocked-elsewhere' | 'dismissed'>> = {
  [BLOCKED_ELSEWHERE_VOID_REASON]: 'blocked-elsewhere',
  [PRE_CUTOFF_VOID_REASON]: 'dismissed',
};

/** Control items are a blind calibration sample: their flag version must never be a way to pick them. */
const CONTROL_SOURCE = 'control-sample';

type ItemQuery = ReturnType<typeof queueItems>;

/** Open items in these filters, whatever their image. */
function queueItems(db: Db, filters: ScanLabelFilters) {
  let q = db.selectFrom('ScanLabelItem as i').where('i.status', '=', 'open');
  if (filters.day) {
    const { start, end } = dayBounds(filters.day);
    q = q.where('i.firstFlaggedAt', '>=', start).where('i.firstFlaggedAt', '<', end);
  }
  if (filters.flaggerVersion) {
    const version = filters.flaggerVersion;
    q = q.where(({ exists, selectFrom }) =>
      exists(
        selectFrom('ScanLabelFlag as f')
          .select(sql`1`.as('one'))
          .whereRef('f.itemId', '=', 'i.id')
          .where('f.flaggerVersion', '=', version)
          .where('f.source', '<>', CONTROL_SOURCE)
      )
    );
  }
  return q;
}

/**
 * An item that cannot be claimed because its image is blocked. An image the queue's own majority
 * blocked never meets it: the sweep decides its item (`decideBlockedMajorities`).
 */
const blockedImage = (q: ItemQuery, blocked: boolean) =>
  q.where((eb) => (blocked ? imageIsBlocked(eb) : eb.not(imageIsBlocked(eb))));

/** Open items that can be claimed: the claim's candidates. */
const openItems = (db: Db, filters: ScanLabelFilters) =>
  blockedImage(queueItems(db, filters), false);

const otherLiveLeases = (db: Db, itemId: number, userId: number, now: Date) =>
  db
    .selectFrom('ScanLabelClaim')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('itemId', '=', itemId)
    .where('userId', '!=', userId)
    .where('expiresAt', '>', now)
    .executeTakeFirstOrThrow()
    .then((r) => Number(r.n));

const hasClaim = async (db: Db, itemId: number, userId: number) =>
  !!(await db
    .selectFrom('ScanLabelClaim')
    .select('itemId')
    .where('itemId', '=', itemId)
    .where('userId', '=', userId)
    .executeTakeFirst());

const hasVoted = (db: Db, itemId: number, userId: number) =>
  db
    .selectFrom('ScanLabelVote')
    .select('itemId')
    .where('itemId', '=', itemId)
    .where('userId', '=', userId)
    .executeTakeFirst()
    .then((r) => !!r);

async function toCard(
  db: Db,
  itemId: number,
  userId: number,
  leaseExpiresAt: Date
): Promise<ScanLabelCard | null> {
  const row = await db
    .selectFrom('ScanLabelItem as i')
    .innerJoin('Image as img', 'img.id', 'i.imageId')
    .innerJoin('ScanLabelClaim as c', (j) =>
      j.onRef('c.itemId', '=', 'i.id').on('c.userId', '=', userId)
    )
    .select([
      'i.id as itemId',
      'i.imageId',
      'c.token',
      'img.url',
      'img.type',
      'img.name',
      'img.width',
      'img.height',
    ])
    .where('i.id', '=', itemId)
    .executeTakeFirst();
  // Every claim has a token (column default, backfilled); a row without one has no card to vote on.
  if (!row?.token) return null;
  return { ...row, token: row.token, type: String(row.type), leaseExpiresAt };
}

/**
 * The item a card's token stands for, for the moderator it was minted for: through their claim, or
 * once the claim is gone, through the vote they cast with it, so a repeat is told it already landed.
 * Null for anyone else's token. The one owner check: the vote and the card's media both resolve
 * through it.
 */
export async function itemForToken(token: string, userId: number): Promise<number | null> {
  const claim = await dbWrite
    .selectFrom('ScanLabelClaim')
    .select('itemId')
    .where('token', '=', token)
    .where('userId', '=', userId)
    .executeTakeFirst();
  if (claim) return claim.itemId;
  const vote = await dbWrite
    .selectFrom('ScanLabelVote')
    .select('itemId')
    .where('claimToken', '=', token)
    .where('userId', '=', userId)
    .executeTakeFirst();
  return vote?.itemId ?? null;
}

type VoteRefusal = Extract<VoteResult, { ok: false }>['reason'];

/**
 * Why `userId` cannot vote on the item now, or null when their vote would land. The rule castVote
 * applies, and the card's media is served exactly while it holds.
 */
async function voteRefusal(
  db: Db,
  item: { votes: number; status: string; voidReason: string | null } | undefined,
  itemId: number,
  userId: number,
  now: Date
): Promise<VoteRefusal | null> {
  if (!item) return 'not-open';
  // Before the other refusals, so a repeat vote from a second tab is told it already landed.
  if (await hasVoted(db, itemId, userId)) return 'already-voted';
  const lateHoldVoid =
    item.status === 'void' &&
    item.voidReason !== null &&
    Object.hasOwn(LATE_HOLD_VOIDS, item.voidReason)
      ? LATE_HOLD_VOIDS[item.voidReason]
      : undefined;
  if (!lateHoldVoid && (item.status !== 'open' || item.votes >= VOTES_PER_ITEM)) return 'not-open';

  const mine = await db
    .selectFrom('ScanLabelClaim')
    .select(['expiresAt', 'releasedAt'])
    .where('itemId', '=', itemId)
    .where('userId', '=', userId)
    .executeTakeFirst();
  // Skipped or dropped: another tab still showing the card can neither vote nor load it.
  if (mine?.releasedAt) return 'released';
  // After `released`: castVote lets a CSAM hold through these refusals (`LATE_HOLD_VOIDS`), and only these.
  if (lateHoldVoid) return lateHoldVoid;
  const holdsLiveLease = !!mine && mine.expiresAt > now;
  if (!holdsLiveLease) {
    const leases = await otherLiveLeases(db, itemId, userId, now);
    if (item.votes + leases >= VOTES_PER_ITEM) return 'full';
  }
  return null;
}

export type CardMedia = { url: string; type: string; name: string | null };

/** Who claims or views a card, and whether they hold the CSAM review grant. */
export type Claimer = { userId: number; csamReview: boolean };

/** Items whose image is not withheld from this claimer (`moderatorWithheldSql`). */
const notWithheld = (csamReview: boolean) =>
  sql<boolean>`NOT EXISTS (
    SELECT 1 FROM "Image" wi WHERE wi.id = i."imageId" AND ${sql.raw(
      moderatorWithheldSql('wi', { csamReview })
    )}
  )`;

/** Whether the item's image is withheld from this claimer, so their vote on it is refused: a tab
 *  that claimed it before it became withheld still holds its token. A failed read counts as withheld. */
export async function itemWithheld(itemId: number, csamReview: boolean): Promise<boolean> {
  const row = await dbWrite
    .selectFrom('ScanLabelItem')
    .select('imageId')
    .where('id', '=', itemId)
    .executeTakeFirst();
  if (!row) return false;
  return (await listWithheldIds([row.imageId], { csamReview }, 'scan-label-vote')).has(row.imageId);
}

/**
 * Releases this moderator's claim on an item they have not voted on: the slot frees at once, and
 * `releasedAt` keeps the item out of their own queue for good. Other moderators are unaffected, and
 * nothing is recorded against the item. A claim already released keeps its first reason and time.
 * True when a claim was released.
 */
async function releaseClaim(
  itemId: number,
  userId: number,
  reason: ReleaseReason,
  now: Date
): Promise<boolean> {
  const released = await dbWrite
    .updateTable('ScanLabelClaim')
    .set({ expiresAt: now, releasedAt: now, releaseReason: reason })
    .where('itemId', '=', itemId)
    .where('userId', '=', userId)
    .where('releasedAt', 'is', null)
    .executeTakeFirst();
  return released.numUpdatedRows > 0n;
}

/** Skip: release the claim the card's token holds, so the next load serves another card. A token
 *  with no claim of this moderator's (another's, or voted with) releases nothing. A claim the server
 *  already dropped counts as skipped, and its drop stays recorded as the server's. */
export async function skipCard(
  token: string,
  userId: number,
  reason: SkipReason = 'skip',
  now = new Date()
): Promise<boolean> {
  const claim = await dbWrite
    .selectFrom('ScanLabelClaim')
    .select(['itemId', 'releasedAt'])
    .where('token', '=', token)
    .where('userId', '=', userId)
    .executeTakeFirst();
  if (!claim) return false;
  if (claim.releasedAt) return true;
  return releaseClaim(claim.itemId, userId, reason, now);
}

type MediaRefusal =
  | VoteRefusal
  | 'not-yours'
  | 'image-missing'
  | 'withheld'
  | 'withheld-read-failed';

/** Refusals that drop the card from this moderator's queue for good rather than serve it again on
 *  the next load. A failed read is likely transient, so it only refuses. */
const DROPPED = new Set(['image-missing', 'withheld'] as const);
const isDropped = (r: MediaRefusal): r is 'image-missing' | 'withheld' =>
  (DROPPED as ReadonlySet<MediaRefusal>).has(r);

async function cardMedia(
  token: string,
  { userId, csamReview }: Claimer,
  now: Date
): Promise<
  { itemId: number | null; media: CardMedia } | { itemId: number | null; refused: MediaRefusal }
> {
  const itemId = await itemForToken(token, userId);
  if (itemId === null) return { itemId, refused: 'not-yours' };
  const item = await dbWrite
    .selectFrom('ScanLabelItem')
    .select(['votes', 'status', 'voidReason'])
    .where('id', '=', itemId)
    .executeTakeFirst();
  const refusal = await voteRefusal(dbWrite, item, itemId, userId, now);
  if (refusal) return { itemId, refused: refusal };
  const row = await dbWrite
    .selectFrom('ScanLabelItem as i')
    .innerJoin('Image as img', 'img.id', 'i.imageId')
    .select(['img.id', 'img.url', 'img.type', 'img.name'])
    .where('i.id', '=', itemId)
    .executeTakeFirst();
  if (!row) return { itemId, refused: 'image-missing' };
  const withheld = await restrictedImageIds([row.id], { csamReview }).catch((e) => {
    void logToAxiom({
      name: 'image-queue-withheld-read-failed',
      type: 'error',
      payload: {
        list: 'scan-label-media',
        count: 1,
        error: e instanceof Error ? e.name : typeof e,
      },
    });
    return null;
  });
  if (!withheld) return { itemId, refused: 'withheld-read-failed' };
  if (withheld.has(row.id)) return { itemId, refused: 'withheld' };
  return { itemId, media: { url: row.url, type: String(row.type), name: row.name } };
}

/** The media of a card, served exactly while the moderator's vote on it would still land, and
 *  never when its image is withheld from them. A card whose image is gone or withheld is dropped
 *  from their queue. Each refusal is logged by reason, with ids only. */
export async function mediaForToken(
  token: string,
  claimer: Claimer,
  now = new Date()
): Promise<CardMedia | null> {
  const result = await cardMedia(token, claimer, now);
  if ('media' in result) return result.media;
  const { itemId, refused } = result;
  // A token that is not theirs names no item: nothing to drop or log.
  if (itemId === null) return null;
  const dropped = isDropped(refused) && (await releaseClaim(itemId, claimer.userId, refused, now));
  void logToAxiom({
    name: 'scan-label-media-refused',
    type: 'info',
    payload: { reason: refused, itemId, userId: claimer.userId, dropped },
  });
  return null;
}

const MAX_CLAIM_ATTEMPTS = 20;

/** Open items flagged only by 'xguard-prompt' are in neither source: the mix never serves them. */
function inSource(source: QueueSource) {
  return (eb: ExpressionBuilder<DB & { i: DB['ScanLabelItem'] }, 'i'>) => {
    // A literal, so the planner can use the control lane's partial index.
    if (source === 'control') return sql<boolean>`i.lane = 'control'`;
    return eb.and([
      sql<boolean>`i.lane <> 'control'`,
      eb.exists(
        eb
          .selectFrom('ScanLabelFlag as f')
          .select(sql`1`.as('one'))
          .whereRef('f.itemId', '=', 'i.id')
          .where('f.source', '=', 'orchestrator-scan')
      ),
    ]);
  };
}

/** Not an item this moderator skipped or had dropped: `releasedAt` on their claim. */
function notReleasedBy(userId: number) {
  return (eb: ExpressionBuilder<DB & { i: DB['ScanLabelItem'] }, 'i'>) =>
    eb.not(
      eb.exists(
        eb
          .selectFrom('ScanLabelClaim as rc')
          .select(sql`1`.as('one'))
          .whereRef('rc.itemId', '=', 'i.id')
          .where('rc.userId', '=', userId)
          .where('rc.releasedAt', 'is not', null)
      )
    );
}

function notVotedBy(userId: number) {
  return (eb: ExpressionBuilder<DB & { i: DB['ScanLabelItem'] }, 'i'>) =>
    eb.not(
      eb.exists(
        eb
          .selectFrom('ScanLabelVote as v')
          .select(sql`1`.as('one'))
          .whereRef('v.itemId', '=', 'i.id')
          .where('v.userId', '=', userId)
      )
    );
}

/** One source drawn by weight, then the others by descending weight to fall back on. */
export function sourceOrder(rng: () => number): QueueSource[] {
  const sources = Object.keys(QUEUE_MIX) as QueueSource[];
  const total = sources.reduce((sum, s) => sum + QUEUE_MIX[s], 0);
  let r = rng() * total;
  const drawn = sources.find((s) => (r -= QUEUE_MIX[s]) < 0) ?? sources[sources.length - 1];
  const rest = sources.filter((s) => s !== drawn).sort((a, b) => QUEUE_MIX[b] - QUEUE_MIX[a]);
  return [drawn, ...rest];
}

/**
 * A live lease on an open item the moderator has not voted on is returned as-is, so a reload cannot
 * pile up leases. A held card is kept across a filter change; the filter applies from the next claim.
 * A new claim draws its source by `QUEUE_MIX`. A filtered claim skips the mix: a filter can empty a
 * source, and each empty source would walk the whole queue.
 */
export async function claimNext(
  { userId, csamReview }: Claimer,
  filters: ScanLabelFilters,
  now: Date = new Date(),
  rng: () => number = Math.random
): Promise<ScanLabelCard | null> {
  return dbWrite.transaction().execute(async (trx) => {
    const held = await trx
      .selectFrom('ScanLabelClaim as c')
      .select(['c.itemId', 'c.expiresAt'])
      .where('c.userId', '=', userId)
      .where('c.expiresAt', '>', now)
      .where('c.releasedAt', 'is', null)
      .orderBy('c.expiresAt', 'desc')
      .execute();
    // 🔴 Unlocked: it only hands back a lease the moderator already holds. Renewing or rewriting
    // the lease here would need the row lock the claim path below takes.
    for (const lease of held) {
      const open = await openItems(trx, {})
        .select('i.id')
        .where('i.id', '=', lease.itemId)
        .where(notVotedBy(userId))
        .where(notWithheld(csamReview))
        .executeTakeFirst();
      if (open) return toCard(trx, lease.itemId, userId, lease.expiresAt);
    }

    const tried: number[] = [];
    let attempts = 0;
    const filtered = !!(filters.day || filters.flaggerVersion);
    for (const source of filtered ? [null] : sourceOrder(rng)) {
      while (attempts < MAX_CLAIM_ATTEMPTS) {
        attempts++;
        let q = openItems(trx, filters)
          .select(['i.id', 'i.votes'])
          .where(notVotedBy(userId))
          .where(notReleasedBy(userId))
          .where(notWithheld(csamReview))
          .where(
            (eb) =>
              eb(
                'i.votes',
                '+',
                eb
                  .selectFrom('ScanLabelClaim as c')
                  .select((e) => e.fn.countAll<number>().as('n'))
                  .whereRef('c.itemId', '=', 'i.id')
                  .where('c.userId', '!=', userId)
                  .where('c.expiresAt', '>', now)
              ),
            '<',
            VOTES_PER_ITEM
          );
        if (source) q = q.where(inSource(source));
        if (tried.length) q = q.where('i.id', 'not in', tried);
        const candidate = await q
          .orderBy('i.votes', 'desc')
          .orderBy('i.firstFlaggedAt', 'desc')
          .orderBy('i.id', 'asc')
          .limit(1)
          .forUpdate('i')
          .skipLocked()
          .executeTakeFirst();
        if (!candidate) break;

        // 🔴 Re-count, and re-check this moderator's own vote, AFTER taking the row lock, in new
        // statements. The candidate query came from a snapshot that can predate a rival claimer's or
        // another tab's commit; every claimer and voter takes this lock first, so only a read under it
        // is current.
        const fresh = await trx
          .selectFrom('ScanLabelItem')
          .select(['votes', 'status'])
          .where('id', '=', candidate.id)
          .executeTakeFirstOrThrow();
        const leases = await otherLiveLeases(trx, candidate.id, userId, now);
        if (
          fresh.status !== 'open' ||
          fresh.votes + leases >= VOTES_PER_ITEM ||
          (await hasVoted(trx, candidate.id, userId))
        ) {
          tried.push(candidate.id);
          continue;
        }

        const expiresAt = new Date(now.getTime() + LEASE_MS);
        await trx
          .insertInto('ScanLabelClaim')
          .values({ itemId: candidate.id, userId, expiresAt })
          .onConflict((oc) => oc.columns(['itemId', 'userId']).doUpdateSet({ expiresAt }))
          .execute();
        const card = await toCard(trx, candidate.id, userId, expiresAt);
        if (card) return card;
        tried.push(candidate.id);
      }
    }
    return null;
  });
}

export type VoteChoice =
  | { block: false }
  | { block: true; reason: BlockReason; reasonComment: string | null };

export async function castVote(
  {
    itemId,
    userId,
    choice,
    msOnItem,
    claimToken = null,
  }: {
    itemId: number;
    userId: number;
    choice: VoteChoice;
    msOnItem: number | null;
    /** The card's token, kept on the vote so a repeat from another tab still finds the card. */
    claimToken?: string | null;
  },
  now: Date = new Date()
): Promise<VoteResult> {
  const { block } = choice;
  return dbWrite.transaction().execute(async (trx): Promise<VoteResult> => {
    const item = await trx
      .selectFrom('ScanLabelItem')
      .select(['votes', 'blockVotes', 'status', 'voidReason'])
      .where('id', '=', itemId)
      .forUpdate()
      .executeTakeFirst();
    const csamHold = choice.block && choice.reason === CSAM_HOLD_REASON;
    const refusal = await voteRefusal(trx, item, itemId, userId, now);
    // A CSAM call on an item a void closed (`LATE_HOLD_VOIDS`) still reaches the hold sweep: the image
    // may still need its CSAM report. Only from a moderator the item was served to: a claim row, its
    // lease expired or not.
    const lateHold =
      csamHold &&
      (refusal === 'blocked-elsewhere' || refusal === 'dismissed') &&
      (await hasClaim(trx, itemId, userId));
    if ((refusal && !lateHold) || !item) return { ok: false, reason: refusal ?? 'not-open' };

    const inserted = await trx
      .insertInto('ScanLabelVote')
      .values({
        itemId,
        userId,
        block,
        reason: choice.block ? choice.reason : null,
        reasonComment: choice.block ? choice.reasonComment : null,
        msOnItem,
        claimToken,
        createdAt: now,
      })
      .onConflict((oc) => oc.columns(['itemId', 'userId']).doNothing())
      .executeTakeFirst();
    // Backstop only: the row lock and `hasVoted` above already refuse a repeat.
    if (!inserted.numInsertedOrUpdatedRows) return { ok: false, reason: 'already-voted' };

    const votes = item.votes + 1;
    const blockVotes = item.blockVotes + (block ? 1 : 0);
    const decided = !csamHold && votes === VOTES_PER_ITEM;
    const updated = await trx
      .updateTable('ScanLabelItem')
      .set({
        votes,
        blockVotes,
        // Void, never decided: it leaves the queue, the block sweep and the decided-item export at once.
        // The action fields are cleared so the hold sweep can claim an item a block already acted on.
        ...(csamHold && {
          status: 'void',
          voidReason: CSAM_HOLD_VOID_REASON,
          actionStartedAt: null,
          actionedAt: null,
          actionError: null,
        }),
        ...(decided && {
          status: 'decided',
          outcome: blockVotes >= BLOCK_MAJORITY ? 'block' : 'clear',
          unanimous: blockVotes === 0 || blockVotes === VOTES_PER_ITEM,
          decidedAt: now,
        }),
      })
      .where('id', '=', itemId)
      .executeTakeFirst();
    if (!updated.numUpdatedRows) throw new Error(`scan label item ${itemId} vanished mid-vote`);

    // A held item is shown to nobody else: every live lease on it goes, not only the voter's. Other
    // moderators' released claims hold no lease and stay, so their skips are still counted.
    let releaseClaims = trx.deleteFrom('ScanLabelClaim').where('itemId', '=', itemId);
    releaseClaims = csamHold
      ? releaseClaims.where((eb) =>
          eb.or([eb('userId', '=', userId), eb('releasedAt', 'is', null)])
        )
      : releaseClaims.where('userId', '=', userId);
    await releaseClaims.execute();

    return {
      ok: true,
      votes,
      blockVotes,
      reachedBlockMajority: !csamHold && block && blockVotes === BLOCK_MAJORITY,
      decided,
    };
  });
}

export type VotedItemOwner = { imageId: number; ownerId: number; ownerUsername: string | null };

/**
 * Votes are cast blind, so the vote row is the gate: the owner is never part of the card a moderator is
 * still deciding on. Reads the primary because it runs straight after the vote it depends on.
 */
export async function getVotedItemOwner(
  itemId: number,
  userId: number
): Promise<VotedItemOwner | null> {
  const row = await dbWrite
    .selectFrom('ScanLabelVote as v')
    .innerJoin('ScanLabelItem as i', 'i.id', 'v.itemId')
    .innerJoin('Image as img', 'img.id', 'i.imageId')
    .leftJoin('User as u', 'u.id', 'img.userId')
    .select(['i.imageId', 'img.userId as ownerId', 'u.username as ownerUsername'])
    .where('v.itemId', '=', itemId)
    .where('v.userId', '=', userId)
    .executeTakeFirst();
  return row ?? null;
}

export type ScanLabelCounters = {
  openInFilter: number;
  myVotesToday: number;
  myQuota: number;
  decidedToday: number;
};

const countOf = async (q: ItemQuery) =>
  Number((await q.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow()).n);

type CountArgs = { day: string; flaggerVersion: string };
const filtersOf = ({ day, flaggerVersion }: CountArgs): ScanLabelFilters => ({
  day: day || undefined,
  flaggerVersion: flaggerVersion || undefined,
});

/** Open items in these filters whose image is blocked: what the open count subtracts. Exported for
 *  its test; pages read it through `getCounters`. */
export const countBlockedOpen = (filters: ScanLabelFilters, db: Db = dbRead) =>
  countOf(blockedImage(queueItems(db, filters), true));

// Display only. The plain count is an index scan; the blocked one probes "Image" for every open item,
// far too slow for a page load, and that set changes slowly, so it is cached long and read without
// waiting (`withoutWaiting`). The shown count can lag by up to each TTL.
const queueCount = createCache({
  name: 'scan-label-open-count:v2',
  fetch: async (args: CountArgs) => ({ n: await countOf(queueItems(dbRead, filtersOf(args))) }),
  ttlSeconds: 60,
});
const BLOCKED_COUNT_TTL_S = 15 * 60;
/** When this instance last started the slow count, per filter: a rate limit, not a cached value. */
const blockedFillStartedAt = new Map<string, number>();
const blockedCount = createCache({
  name: 'scan-label-blocked-open-count:v1',
  fetch: async (args: CountArgs) => {
    // With redis down nothing is stored, so every load would start another scan: at most one per
    // instance per TTL, failed fills included. The null is stored but reads as a miss.
    const key = `${args.day}|${args.flaggerVersion}`;
    const last = blockedFillStartedAt.get(key) ?? 0;
    if (Date.now() - last < BLOCKED_COUNT_TTL_S * 1000) return null;
    blockedFillStartedAt.set(key, Date.now());
    return { n: await countBlockedOpen(filtersOf(args)) };
  },
  ttlSeconds: BLOCKED_COUNT_TTL_S,
});

/** How long a page load waits for a cached value. A miss starts the fill and returns null; the fill
 *  runs on, so the next load reads it. */
const CACHE_READ_WAIT_MS = 50;

function withoutWaiting<T>(value: Promise<T>, waitMs: number): Promise<T | null> {
  const settled = value.catch((e) => {
    console.error('scan label count fill failed', e);
    return null;
  });
  return Promise.race([
    settled,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs)),
  ]);
}

// Per-moderator and decided counts read the primary: this runs straight after a vote, and a lagging
// replica shows it one behind. The open count is cached from the replica; before the blocked
// count's first fill, it includes blocked items.
export async function getCounters(
  userId: number,
  filters: ScanLabelFilters,
  now: Date = new Date(),
  db: Kysely<DB> = dbWrite,
  countWaitMs = CACHE_READ_WAIT_MS
): Promise<ScanLabelCounters> {
  const today = utcDayStart(now);
  const countArgs = { day: filters.day ?? '', flaggerVersion: filters.flaggerVersion ?? '' };
  const [open, blocked, mine, quota, decided] = await Promise.all([
    queueCount.get(countArgs),
    withoutWaiting(blockedCount.get(countArgs), countWaitMs),
    db
      .selectFrom('ScanLabelVote')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('userId', '=', userId)
      .where('createdAt', '>=', today)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('ScanLabelQuota')
      .select('dailyVotes')
      .where('userId', '=', userId)
      .executeTakeFirst(),
    db
      .selectFrom('ScanLabelItem')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('decidedAt', '>=', today)
      .executeTakeFirstOrThrow(),
  ]);
  return {
    openInFilter: Math.max(0, open.n - (blocked?.n ?? 0)),
    myVotesToday: Number(mine.n),
    myQuota: effectiveQuota(quota),
    decidedToday: Number(decided.n),
  };
}

/** A version from the URL that control flags carry. The page treats it as no version filter. */
export async function isControlFlaggerVersion(
  version: string,
  db: Kysely<DB> = dbRead
): Promise<boolean> {
  // From the control lane's partial index: a real version has no control flags, so looking it up
  // by version alone reads every flag of that version to prove it.
  const row = await db
    .selectFrom('ScanLabelItem as i')
    .innerJoin('ScanLabelFlag as f', 'f.itemId', 'i.id')
    .select(sql`1`.as('one'))
    .where(sql<boolean>`i.lane = 'control'`)
    .where('f.flaggerVersion', '=', version)
    .where('f.source', '=', CONTROL_SOURCE)
    .limit(1)
    .executeTakeFirst();
  return !!row;
}

/** Flagger versions that have at least one open item, newest flag first, for the filter. */
export async function getOpenFlaggerVersions(db: Kysely<DB> = dbRead): Promise<string[]> {
  const rows = await db
    .selectFrom('ScanLabelFlag as f')
    .innerJoin('ScanLabelItem as i', 'i.id', 'f.itemId')
    .select('f.flaggerVersion')
    .select((eb) => eb.fn.max('f.flaggedAt').as('latest'))
    .where('i.status', '=', 'open')
    .where('f.source', '<>', CONTROL_SOURCE)
    .groupBy('f.flaggerVersion')
    .orderBy('latest', 'desc')
    .execute();
  return rows.map((r) => r.flaggerVersion);
}

export type SweepResult = {
  blocked: number[];
  skipped: { itemId: number; result: 'already-blocked' | 'image-missing' }[];
  failed: { itemId: number; error: string }[];
};

/** A claim older than this is presumed dead (a crash mid-block) and may be taken again. */
export const ACTION_CLAIM_MS = 5 * 60_000;

export type BlockDeps = {
  block: (args: BlockImageArgs) => Promise<void>;
  isModerationBlocked: (imageId: number) => Promise<boolean>;
};

const claimableAt = (now: Date) => (eb: ExpressionBuilder<DB, 'ScanLabelItem'>) =>
  eb.or([
    eb('actionStartedAt', 'is', null),
    eb('actionStartedAt', '<', new Date(now.getTime() - ACTION_CLAIM_MS)),
  ]);

/**
 * Decides, as a block, every open item whose image the sweep itself blocked. That image is blocked
 * now, so a further vote could not change the outcome, and it can no longer be shown to cast one.
 * Also picks up items blocked before this rule, on the next sweep. An 'already-blocked' item, its
 * image blocked outside the queue, stays open: closing those is separate work.
 */
async function decideBlockedMajorities() {
  await dbWrite
    .updateTable('ScanLabelItem')
    .set({
      status: 'decided',
      outcome: 'block',
      // Unanimous means all VOTES_PER_ITEM agreed; a decision on fewer votes is not.
      unanimous: false,
      // When the block landed, so an item acted on before this rule keeps its own day.
      decidedAt: sql<Date>`"actionedAt"`,
    })
    .where('status', '=', 'open')
    // `votes` first, so the queue index serves it: a block majority needs that many votes.
    .where('votes', '>=', BLOCK_MAJORITY)
    .where('blockVotes', '>=', BLOCK_MAJORITY)
    .where('actionedAt', 'is not', null)
    .where('actionResult', '=', 'blocked')
    .execute();
}

/** Reads stored state, not the triggering vote, so a failed or interrupted block is retried by the
 *  next sweep. */
export async function applyMajorityBlocks(
  {
    requester,
    ip,
    userAgent,
    limit = 10,
  }: { requester?: number; ip?: string; userAgent?: string; limit?: number },
  { block, isModerationBlocked }: BlockDeps,
  clock: () => Date = () => new Date()
): Promise<SweepResult> {
  const pending = await dbWrite
    .selectFrom('ScanLabelItem')
    .select(['id', 'imageId', 'actionResult'])
    .where('blockVotes', '>=', BLOCK_MAJORITY)
    .where('status', '!=', 'void')
    .where('actionedAt', 'is', null)
    .where(claimableAt(clock()))
    // Items that keep failing go last, so they cannot starve newer majorities.
    .orderBy(sql`"actionError" IS NOT NULL`)
    .orderBy('id')
    .limit(limit)
    .execute();

  const result: SweepResult = { blocked: [], skipped: [], failed: [] };
  for (const item of pending) {
    const claimedAt = clock();
    // Claim first: concurrent sweeps must not double-block.
    const claimed = await dbWrite
      .updateTable('ScanLabelItem')
      .set({ actionStartedAt: claimedAt })
      .where('id', '=', item.id)
      .where('actionedAt', 'is', null)
      // Re-checked here: a hold vote may have voided the item since it was read above.
      .where('status', '!=', 'void')
      .where(claimableAt(claimedAt))
      .executeTakeFirst();
    if (!claimed.numUpdatedRows) continue;

    try {
      // 'blocked' with no `actionedAt` means an earlier attempt reached `block`: retry it in full
      // rather than take its own half-finished block for someone else's, or its side effects are lost.
      const attempted = item.actionResult === 'blocked';
      const exists = await dbWrite
        .selectFrom('Image')
        .select('id')
        .where('id', '=', item.imageId)
        .executeTakeFirst();
      let outcome: 'blocked' | 'already-blocked' | 'image-missing';
      if (!exists) outcome = 'image-missing';
      // Blocking an image moderation already blocked would notify its owner a second time.
      else if (!attempted && (await isModerationBlocked(item.imageId))) outcome = 'already-blocked';
      else outcome = 'blocked';

      if (outcome === 'blocked') {
        const actor = await dbWrite
          .selectFrom('ScanLabelVote')
          .select('userId')
          .where('itemId', '=', item.id)
          .where('block', '=', true)
          .orderBy('createdAt')
          .orderBy('userId')
          .offset(BLOCK_MAJORITY - 1)
          .limit(1)
          .executeTakeFirstOrThrow();
        // A hold vote may have voided the item since the claim: then it is the hold's, never blocked.
        const marked = await dbWrite
          .updateTable('ScanLabelItem')
          .set({ actionResult: 'blocked' })
          .where('id', '=', item.id)
          .where('status', '!=', 'void')
          .executeTakeFirst();
        if (!marked.numUpdatedRows) continue;
        await block({
          imageId: item.imageId,
          userId: actor.userId,
          ...(actor.userId === requester && { ip, userAgent }),
          violationDetails: 'Scan label majority',
        });
      }
      await dbWrite
        .updateTable('ScanLabelItem')
        // The claim is released so a hold voted while this block ran can claim the item at once.
        .set({
          actionedAt: clock(),
          actionStartedAt: null,
          actionResult: outcome,
          actionError: null,
        })
        .where('id', '=', item.id)
        // Leaves a hold's 'csam-held' in place if one landed while the block ran.
        .where('status', '!=', 'void')
        .execute();
      if (outcome === 'blocked') result.blocked.push(item.id);
      else result.skipped.push({ itemId: item.id, result: outcome });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error('scan label block failed', { itemId: item.id, error: message });
      result.failed.push({ itemId: item.id, error: message });
      await dbWrite
        .updateTable('ScanLabelItem')
        .set({ actionStartedAt: null, actionError: message.slice(0, 500) })
        .where('id', '=', item.id)
        // A held item's claim and error belong to the hold sweep.
        .where('status', '!=', 'void')
        .execute()
        .catch(() => undefined);
    }
  }
  await decideBlockedMajorities();
  return result;
}

export type HoldSweepResult = { held: number[]; failed: { itemId: number; error: string }[] };

/**
 * Puts each image a `CSAM_HOLD_REASON` vote voided in the CSAM review queue. `hold` is the main app's
 * report-CSAM action, which flags the image and files nothing; it is safe to repeat, so an item whose
 * outcome a racing block sweep overwrote is simply held again.
 */
export async function applyCsamHolds(
  { limit = 10 }: { limit?: number },
  { hold }: { hold: (imageId: number, voterId: number | undefined) => Promise<void> },
  clock: () => Date = () => new Date()
): Promise<HoldSweepResult> {
  const pending = await dbWrite
    .selectFrom('ScanLabelItem')
    .select(['id', 'imageId'])
    .select((eb) =>
      eb
        .selectFrom('ScanLabelVote as v')
        .select('v.userId')
        .whereRef('v.itemId', '=', 'ScanLabelItem.id')
        .where('v.reason', '=', CSAM_HOLD_REASON)
        .orderBy('v.createdAt')
        .limit(1)
        .as('voterId')
    )
    .where('status', '=', 'void')
    .where('voidReason', '=', CSAM_HOLD_VOID_REASON)
    .where('actionResult', 'is distinct from', 'csam-held')
    .where(claimableAt(clock()))
    .orderBy(sql`"actionError" IS NOT NULL`)
    .orderBy('id')
    .limit(limit)
    .execute();

  const result: HoldSweepResult = { held: [], failed: [] };
  for (const item of pending) {
    const claimedAt = clock();
    const claimed = await dbWrite
      .updateTable('ScanLabelItem')
      .set({ actionStartedAt: claimedAt })
      .where('id', '=', item.id)
      .where(claimableAt(claimedAt))
      .executeTakeFirst();
    if (!claimed.numUpdatedRows) continue;

    // No missing-image case: the item is deleted with its image (FK cascade).
    try {
      // The voter is audit detail only: a hold never waits on it.
      await hold(item.imageId, item.voterId ?? undefined);
      await dbWrite
        .updateTable('ScanLabelItem')
        .set({
          actionedAt: clock(),
          actionStartedAt: null,
          actionResult: 'csam-held',
          actionError: null,
        })
        .where('id', '=', item.id)
        .execute();
      result.held.push(item.id);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error('scan label csam hold failed', { itemId: item.id, error: message });
      result.failed.push({ itemId: item.id, error: message });
      await dbWrite
        .updateTable('ScanLabelItem')
        .set({ actionStartedAt: null, actionError: message.slice(0, 500) })
        .where('id', '=', item.id)
        .execute()
        .catch(() => undefined);
    }
  }
  return result;
}

export type BlockImageArgs = {
  imageId: number;
  userId: number;
  ip?: string;
  userAgent?: string;
  violationDetails?: string;
};
