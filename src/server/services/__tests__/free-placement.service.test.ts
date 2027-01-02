import fs from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as HotReads5 from '@civitai/db-queries/hot-reads-5';
import type * as PlacementModeration from '~/server/services/placement-moderation.service';
import type * as PlacementSpaceService from '~/server/services/placement-space.service';
import type { ResolvedPlacementSpace } from '~/server/services/placement-space.service';
import {
  FREE_PLACEMENTS_PER_DAY,
  PLACEMENT_SURFACES,
  freePlacementDayStart,
} from '~/shared/utils/placement';

const resolveSpace = vi.fn();
const assertCanPlace = vi.fn();

// The display-only allowance count (`getFreePlacementAllowance`), a Kysely read off the claim's
// transaction. Its rows, against a real database, are pinned in
// placement-reads.kysely-parity.test.ts.
const { displayCount } = vi.hoisted(() => ({ displayCount: vi.fn() }));
vi.mock('@civitai/db-queries/placement', () => ({ countPlacements: displayCount }));
// `getPlacementConfig`'s KeyValue read, through Kysely: no stored row, so the compiled defaults
// apply.
const { placementConfigRow } = vi.hoisted(() => ({
  placementConfigRow: vi.fn(async () => undefined),
}));
vi.mock('@civitai/db-queries/hot-reads-5', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads5>()),
  getKeyValue: placementConfigRow,
}));
// `reservedFreeSlots` is deliberately NOT stubbed: it is the predicate the claim
// decides on, and a double would let the count-under-lock be tested against a
// shape the real query does not have.
vi.mock('~/server/services/placement-space.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PlacementSpaceService>()),
  resolvePlacementSpaceFor: resolveSpace,
}));
vi.mock('~/server/services/placement-moderation.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PlacementModeration>()),
  assertCanPlace,
}));

const { createFreePlacement, getFreePlacementAllowance } = await import(
  '~/server/services/free-placement.service'
);

const OWNER = 10;
const PLACER = 20;
const TARGET = 77;

const placementCount = dbMock.dbWrite.placement.count;
const placementCreate = dbMock.dbWrite.placement.create;
const executeRaw = dbMock.dbWrite.$executeRaw;

/**
 * The four counts the claim runs, told apart by their `where` rather than by the
 * order they happen to be called in.
 *
 * Ordering the answers with `mockResolvedValueOnce` would pass just as well if
 * the service asked the same question four times — which is the mistake worth
 * catching, since these differ only in their predicates.
 */
const givenCounts = ({
  usedToday = 0,
  pending = 0,
  alreadyHere = 0,
  reserved = 0,
  waivedToday = 0,
  waivedReserved = 0,
} = {}) =>
  placementCount.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    // The team-waived share of a free-tier count; waived rows are a subset of the free ones.
    if (where.data) return where.createdAt ? waivedToday : where.status ? waivedReserved : 0;
    if (where.createdAt) return usedToday;
    if (where.ownerId !== undefined) return pending;
    if (where.status) return reserved;
    if (where.targetId !== undefined) return alreadyHere;
    throw new Error(`unrecognised count: ${JSON.stringify(where)}`);
  });

const givenSpace = (overrides: Partial<ResolvedPlacementSpace> = {}) =>
  resolveSpace.mockResolvedValue({
    ownerId: OWNER,
    ownerUsername: 'creator',
    mode: 'review',
    setPrice: 100,
    price: 100,
    cap: 500,
    ownerShare: 1,
    setFreeSlots: 4,
    freeSlots: 4,
    freeSlotCap: 4,
    // Deliberately generous, and deliberately ignored: this is what a surface
    // SHOWS, computed before the caller's other checks ran. Every refusal below
    // has to come from the counts re-read under the lock instead.
    freeSlotsRemaining: 99,
    settings: {},
    ...overrides,
  } satisfies ResolvedPlacementSpace);

const claim = () =>
  createFreePlacement({
    surface: 'sticker',
    targetType: 'image',
    targetId: TARGET,
    placerId: PLACER,
    data: { cosmeticId: 5 },
  });

const whereOf = (predicate: (where: Record<string, unknown>) => boolean) =>
  placementCount.mock.calls
    .map(([args]: [{ where: Record<string, unknown> }]) => args.where)
    .find(predicate);

beforeEach(() => {
  vi.clearAllMocks();
  displayCount.mockResolvedValue(0);
  givenCounts();
  givenSpace();
  assertCanPlace.mockResolvedValue(undefined);
  placementCreate.mockResolvedValue({ id: 1 });
});

describe('createFreePlacement', () => {
  it('writes a free row worth nothing, with a deadline on it', async () => {
    await claim();

    const written = placementCreate.mock.calls[0][0].data;
    expect(written).toMatchObject({ free: true, amount: 0, status: 'pending', ownerId: OWNER });
    // The deadline is what releases the slot when the creator never acts. A free
    // row without one holds a slot forever and no sweep will reach it: the expiry
    // query is `expiresAt <= now()`, which NULL never satisfies.
    expect(written.expiresAt).toBeInstanceOf(Date);
    expect(written.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(written).not.toHaveProperty('track');
  });

  it('stores a moving sticker’s track beside its data', async () => {
    const track = { v: 1, ms: 100, x: [[0, 0.2]], y: [[0, 0.5]], s: [[0, 0.1]], r: [[0, 0]] };
    await createFreePlacement({
      surface: 'sticker',
      targetType: 'image',
      targetId: TARGET,
      placerId: PLACER,
      data: { cosmeticId: 5 },
      track,
    });

    expect(placementCreate.mock.calls[0][0].data.track).toEqual(track);
  });

  // The owner is taken from the space this function resolved, from the target it
  // was given. Passing a pre-resolved space alongside a separate target let the
  // two disagree: a caller resolving once and looping would write a placement
  // onto image B carrying image A's owner, sending the review and every payout
  // attribution to the wrong creator with nothing raising.
  it('resolves the space from the target it is about, not from an argument', async () => {
    await claim();

    expect(resolveSpace).toHaveBeenCalledWith({
      surface: 'sticker',
      targetType: 'image',
      targetId: TARGET,
    });
    expect(placementCreate.mock.calls[0][0].data.targetId).toBe(TARGET);
  });
});

/**
 * Free is placement that costs no Buzz, not a lighter kind of placement. Every
 * rule about who may place on whom is untouched by the price being zero, and the
 * function's own docstring promises they are all here — a promise PR 2's author
 * will read and rely on.
 */
describe('createFreePlacement — the refusals the paid path makes', () => {
  it('refuses a space its owner has closed', async () => {
    givenSpace({ mode: 'off' });

    await expect(claim()).rejects.toThrow(/not accepting placements/);
    expect(placementCreate).not.toHaveBeenCalled();
  });

  // A gallery row saying `auto` predates the rule that galleries always review.
  // Refused where it is acted on, not only where it is written: a listing that
  // filters is not a mutation that refuses.
  it('refuses a mode the surface no longer allows, however the row got that way', async () => {
    givenSpace({ mode: 'auto' });

    await expect(
      createFreePlacement({
        surface: 'remixGallery',
        targetType: 'image',
        targetId: TARGET,
        placerId: PLACER,
        data: {},
      })
    ).rejects.toThrow(/not accepting placements/);
    expect(placementCreate).not.toHaveBeenCalled();
  });

  it('still allows auto on a surface that permits it', async () => {
    givenSpace({ mode: 'auto' });

    await expect(claim()).resolves.toBeDefined();
  });

  // Free self-placement is not "harmless because no money moves" — it is the
  // creator filling their own slots so nobody else can have them, which defeats
  // the scarcity the feature is built on.
  it('refuses placing on your own content', async () => {
    givenSpace({ ownerId: PLACER });

    await expect(claim()).rejects.toThrow(/your own content/);
    expect(placementCreate).not.toHaveBeenCalled();
  });

  // The half the free path could not do without: a block declines the rows
  // pending when it lands, but a moderator suspension is the only thing that
  // stops tomorrow's placement. Without this a suspended placer keeps placing
  // free ones forever.
  it('refuses a suspended or blocked placer, before any lock is taken', async () => {
    assertCanPlace.mockRejectedValue(
      new Error('placement: your placement privileges are suspended')
    );

    await expect(claim()).rejects.toThrow(/suspended/);
    expect(placementCreate).not.toHaveBeenCalled();
    // Outside the transaction, because it is I/O and `no-io-in-transaction`
    // guards that — and because a refusal should not first queue on a lock.
    expect(executeRaw).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('checks the placer against the owner it resolved, not against the target', async () => {
    await claim();

    expect(assertCanPlace).toHaveBeenCalledWith({ ownerId: OWNER, placerId: PLACER });
  });

  it('refuses once the placer holds the maximum pending with this creator', async () => {
    givenCounts({ pending: PLACEMENT_SURFACES.sticker.maxPendingPerOwner });

    await expect(claim()).rejects.toThrow(/maximum pending/);
    expect(placementCreate).not.toHaveBeenCalled();
  });

  it('counts that cap per surface and per owner, over pending rows only', async () => {
    givenCounts({ pending: PLACEMENT_SURFACES.sticker.maxPendingPerOwner });
    await expect(claim()).rejects.toThrow(/maximum pending/);

    expect(whereOf((where) => where.ownerId !== undefined)).toMatchObject({
      surface: 'sticker',
      ownerId: OWNER,
      placerId: PLACER,
      status: 'pending',
    });
  });
});

describe('createFreePlacement — a surface with no free tier', () => {
  // A `free` row on a zero-priceable surface would spend the daily allowance shared with stickers
  // and remix galleries.
  it('refuses a storyline before resolving anything', async () => {
    await expect(
      createFreePlacement({
        surface: 'storyline',
        targetType: 'image',
        targetId: TARGET,
        placerId: PLACER,
        data: {},
      })
    ).rejects.toThrow(/storylines have no free tier/);

    expect(resolveSpace).not.toHaveBeenCalled();
    expect(placementCreate).not.toHaveBeenCalled();
  });
});

describe('createFreePlacement — the free-tier refusals', () => {
  it('refuses once the slots on this image are taken', async () => {
    givenCounts({ reserved: 4 });

    await expect(claim()).rejects.toThrow(/free slots/);
    expect(placementCreate).not.toHaveBeenCalled();
  });

  it('counts a pending placement as holding its slot', async () => {
    // The distinction the whole feature rests on. If the count asked only for
    // `approved`, fifty people would submit into four slots and the creator
    // would get a fifty-item review queue.
    givenCounts({ reserved: 4 });
    await expect(claim()).rejects.toThrow(/free slots/);

    const where = whereOf(
      (candidate) => !!candidate.status && typeof candidate.status === 'object'
    );
    expect((where?.status as { in: string[] }).in.slice().sort()).toEqual(['approved', 'pending']);
    expect(where).toMatchObject({ free: true, surface: 'sticker', targetId: TARGET });
  });

  it('refuses a space whose owner takes no free placements', async () => {
    givenSpace({ freeSlots: 0 });

    await expect(claim()).rejects.toThrow(/not taking free/);
    expect(placementCreate).not.toHaveBeenCalled();
  });

  it('refuses a second free placement in the same UTC day', async () => {
    givenCounts({ usedToday: FREE_PLACEMENTS_PER_DAY });

    await expect(claim()).rejects.toThrow(/today/);
    expect(placementCreate).not.toHaveBeenCalled();
  });

  it('asks about free rows only, in this UTC day, whatever became of them', async () => {
    givenCounts({ usedToday: FREE_PLACEMENTS_PER_DAY });
    await expect(claim()).rejects.toThrow(/today/);

    const daily = whereOf((where) => !!where.createdAt);
    // `free: true` asserted, not assumed. Without it a PAID placement spends the
    // free day, and every other test in this file stays green.
    expect(daily).toMatchObject({ placerId: PLACER, free: true });
    // No status predicate, asymmetrically with the slot count above: a decline or
    // an expiry gives the IMAGE's slot back but not the placer's day. Refunding
    // the day turns the free tier into an unlimited retry loop against whoever
    // declines fastest.
    expect(daily).not.toHaveProperty('status');
    // No surface predicate: the allowance is one placement a day across the
    // site, not one per surface.
    expect(daily).not.toHaveProperty('surface');

    // The window itself. `gte: new Date(0)` makes the allowance once-ever and
    // `gte: Date.now()` makes it never spend; both leave every assertion above
    // untouched.
    const since = (daily?.createdAt as { gte: Date }).gte;
    expect(since.toISOString()).toMatch(/T00:00:00\.000Z$/);
    expect(since.getTime()).toBeLessThanOrEqual(Date.now());
    expect(Date.now() - since.getTime()).toBeLessThan(24 * 3_600_000);
  });

  it('refuses a second free placement on the same image, ever', async () => {
    givenCounts({ alreadyHere: 1 });

    await expect(claim()).rejects.toThrow(/already used a free placement here/);
    expect(placementCreate).not.toHaveBeenCalled();
  });

  it('asks about this image without a date or a status, so it means "ever"', async () => {
    givenCounts({ alreadyHere: 1 });
    await expect(claim()).rejects.toThrow(/already used/);

    // An image posted and deleted daily is otherwise a farm for one account's
    // alts: a day-scoped or status-scoped version would let the same placer back
    // onto the same image tomorrow, or after a decline.
    const everHere = whereOf(
      (where) => where.targetId !== undefined && !where.createdAt && !where.status
    );
    expect(everHere).toMatchObject({ placerId: PLACER, free: true, surface: 'sticker' });
  });
});

describe('createFreePlacement — a team-waived row', () => {
  const PER_DAY = 10;
  const claimWaived = () =>
    createFreePlacement({
      surface: 'remixGallery',
      targetType: 'image',
      targetId: TARGET,
      placerId: PLACER,
      data: { imageId: 5 },
      teamWaiver: { perDay: PER_DAY },
    });

  it('is a free row worth nothing, marked as waived, with a deadline', async () => {
    await claimWaived();

    const written = placementCreate.mock.calls[0][0].data;
    expect(written).toMatchObject({ free: true, amount: 0, status: 'pending', ownerId: OWNER });
    expect(written.data).toEqual({ imageId: 5, waiver: 'team' });
    expect(written.expiresAt).toBeInstanceOf(Date);
  });

  it('needs none of the free tier: no slots offered, the day spent, the slots taken', async () => {
    givenSpace({ freeSlots: 0, setFreeSlots: 0 });
    givenCounts({ usedToday: FREE_PLACEMENTS_PER_DAY, reserved: 4, alreadyHere: 1 });

    await expect(claimWaived()).resolves.toEqual({ id: 1 });
  });

  it('still takes the target lock, after the placer lock, so a free claim never counts mid-insert', async () => {
    await claimWaived();

    // The free claim reads reserved slots net of waived rows in two statements; a waived insert
    // between them would undercount by one if it did not wait on the same target lock.
    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(String(executeRaw.mock.calls[0][0])).toContain('pg_advisory_xact_lock');
    expect(String(executeRaw.mock.calls[1][0])).toContain('hashtext');
  });

  it("refuses once the placer has made the day's waived submissions, counted under the lock", async () => {
    givenCounts({ waivedToday: PER_DAY });

    await expect(claimWaived()).rejects.toThrow(/free team remixes for today/);
    expect(placementCreate).not.toHaveBeenCalled();
    expect(whereOf((where) => !!where.data && !!where.createdAt)).toEqual({
      placerId: PLACER,
      free: true,
      createdAt: { gte: freePlacementDayStart() },
      data: { path: ['waiver'], equals: 'team' },
    });
  });

  it('allows the last one of the day', async () => {
    givenCounts({ waivedToday: PER_DAY - 1 });
    await expect(claimWaived()).resolves.toEqual({ id: 1 });
  });

  it('keeps every refusal the paid path makes', async () => {
    givenCounts({ pending: PLACEMENT_SURFACES.remixGallery.maxPendingPerOwner });
    await expect(claimWaived()).rejects.toThrow(/maximum pending/);

    givenCounts();
    assertCanPlace.mockRejectedValueOnce(new Error('blocked'));
    await expect(claimWaived()).rejects.toThrow(/blocked/);

    givenSpace({ ownerId: PLACER });
    await expect(claimWaived()).rejects.toThrow(/your own content/);

    givenSpace({ mode: 'off' });
    await expect(claimWaived()).rejects.toThrow(/not accepting/);
    expect(placementCreate).not.toHaveBeenCalled();
  });
});

describe('createFreePlacement — the free tier is counted net of waived rows', () => {
  it("a waived submission today does not spend the placer's free placement", async () => {
    givenCounts({ usedToday: FREE_PLACEMENTS_PER_DAY, waivedToday: FREE_PLACEMENTS_PER_DAY });
    await expect(claim()).resolves.toEqual({ id: 1 });
  });

  it("a waived submission holds none of the creator's free slots", async () => {
    givenCounts({ reserved: 4, waivedReserved: 1 });
    await expect(claim()).resolves.toEqual({ id: 1 });
  });

  it('a free placement still counts in full', async () => {
    givenCounts({ usedToday: FREE_PLACEMENTS_PER_DAY, waivedToday: FREE_PLACEMENTS_PER_DAY - 1 });
    await expect(claim()).rejects.toThrow(/used your free placement for today/);
  });
});

describe('createFreePlacement — the lock', () => {
  /**
   * The lock statements, reassembled from the tagged template.
   *
   * `join('?')` marks where a bound parameter goes, so this reads as SQL rather
   * than as a mock's argument shape — which matters for exactly one statement
   * below, where a parameter is the bug.
   */
  const lockStatements = () =>
    executeRaw.mock.calls.map(([strings]: [string[]]) => strings.join('?'));

  it('bounds how long a claim waits, so a wedged holder cannot pile up backends', async () => {
    await claim();

    // `pg_advisory_xact_lock` waits forever by default, and Prisma's client-side
    // timeout does not cancel a backend already blocked inside the statement.
    //
    // 🔴 Asserted on `$executeRawUnsafe`, and on the LITERAL. Postgres has no
    // parameter form for `SET`, so the tagged-template version sends
    // `SET LOCAL lock_timeout = $1` and raises `syntax error at or near "$1"` —
    // and because this is the first statement in the transaction, that does not
    // merely make the timeout inert, it kills every claim. The previous version
    // of this test rebuilt the template with a placeholder and asserted the
    // prefix, which passes on precisely the broken form.
    expect(dbMock.dbWrite.$executeRawUnsafe).toHaveBeenCalledTimes(1);
    const [statement] = dbMock.dbWrite.$executeRawUnsafe.mock.calls[0];
    // WHAT the statement is, kept alongside the two checks on how it is sent.
    // Without it `SET LOCAL statement_timeout = '3s'` passes, and so does
    // `SET lock_timeout = '3s'` — which on a pooled connection leaks a 3s lock
    // timeout onto every later statement borrowing that backend, well outside
    // this feature. The `$1` fix replaced this assertion instead of joining it;
    // when tightening a test, add and keep.
    expect(statement).toContain('SET LOCAL lock_timeout');
    expect(statement).toContain(`'3s'`);
    expect(statement).not.toContain('$1');
  });

  // The `SET` is on `$executeRawUnsafe` and the locks are on `$executeRaw`, so
  // no per-mock call count can see their relative order. Move the `SET` below
  // both acquisitions and every other assertion in this file stays green while
  // the timeout is inert for the first and most contended wait — which is the
  // entire reason the statement exists.
  it('sets the timeout before it waits on anything', async () => {
    await claim();

    expect(dbMock.dbWrite.$executeRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(
      executeRaw.mock.invocationCallOrder[0]
    );
  });

  it('takes the placer lock first and the target lock second', async () => {
    await claim();

    const [placerLock, targetLock] = lockStatements();
    expect(placerLock).toContain('pg_advisory_xact_lock');
    expect(targetLock).toContain('hashtext');
    // The locks bind their arguments, unlike the `SET` above — advisory-lock
    // functions are ordinary functions and take parameters.
    expect(placerLock).toContain('?');
    expect(executeRaw).toHaveBeenCalledTimes(2);
  });

  // Asserted on the calls because a unit test cannot observe Postgres
  // serialising. What it CAN pin is that both locks are held before the reads
  // that depend on them, in one fixed order — a second call site acquiring them
  // the other way round is the deadlock this ordering exists to prevent.
  it('holds the target lock before it counts what is reserved on the target', async () => {
    givenCounts({ reserved: 4 });
    await expect(claim()).rejects.toThrow(/free slots/);

    const targetLockAt = executeRaw.mock.invocationCallOrder[1];
    const reservedCountAt =
      placementCount.mock.invocationCallOrder[placementCount.mock.calls.length - 1];
    expect(targetLockAt).toBeLessThan(reservedCountAt);
  });

  // Everyone who has already spent their day would otherwise queue on a shared,
  // contended lock to learn a fact about nobody but themselves.
  it('answers the placer-only question before taking the shared target lock', async () => {
    givenCounts({ usedToday: FREE_PLACEMENTS_PER_DAY });
    await expect(claim()).rejects.toThrow(/today/);

    // One lock, not two: it refused before the target lock existed.
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it('claims inside one transaction, so the count and the insert cannot be split', async () => {
    await claim();

    expect(dbMock.dbWrite.$transaction).toHaveBeenCalledTimes(1);
  });
});

/**
 * The lock ordering is load-bearing and cannot be enforced by a type.
 *
 * PRs 2 and 4 are written by people who have not read the file that explains it,
 * so "take them placer-first" must not be a rule anyone has to know. The keys are
 * module-private and there is one acquisition site; this is what makes that a
 * fact rather than an intention, and it fails on the commit that adds a second
 * site rather than under load six months later.
 */
describe('the advisory locks have exactly one call site', () => {
  /**
   * Any advisory lock, of any arity.
   *
   * Deliberately not scoped to the two-argument form. Disjoint key spaces mean a
   * one-argument lock can never *be* one of these — but a deadlock needs a cycle
   * in the waits-for graph, not a shared key space, so a one-argument lock taken
   * inside this transaction deadlocks against a caller taking them the other way
   * round exactly as one in the same space would. An arity-scoped pattern is also
   * brittle in both directions: `pg_advisory_xact_lock(hashtext(key), id)` is a
   * two-argument call it would miss, and `pg_advisory_xact_lock(hashtext(a, b))`
   * a one-argument call it would flag.
   *
   * An explicit expected list rather than a "no new matches" count: a count
   * passes when one caller is added and another removed, and says nothing about
   * which files it was happy with.
   */
  const ADVISORY_LOCK = /pg_advisory/;
  // content-images takes one per content image url (classed two-arg form, 71003), all in sorted
  // order inside the linking transaction before its Image lookup: Image.url is not unique, so this is
  // what stops a save and a backfill making two rows for one url.
  // creator-announcement takes one to serialise a creator's announcement-allowance spend:
  // the cap is a count-then-insert, so without it two concurrent saves both see the same
  // free slot. Classed two-arg form (0x414e0001), so it cannot collide with the bare
  // article ids article.service.ts locks on.
  // creator-gallery-hidden-users takes one for the same count-then-insert reason, on a creator's
  // gallery hidden-users cap. Classed two-arg form (0x47480001), never nested inside another lock.
  // game-frame-report takes two classed locks (0x47460001 per gfReportId, then 0x47460002 per game
  // slug), always in that order, so a resent report cannot be filed twice and mirror writes serialise.
  // support-membership-code takes one per moderator (0x4d430001) for the daily mint cap's
  // count-then-insert, never nested inside another lock.
  // membership-gift-comp takes one per moderator (0x4d470001) for the daily comp cap's
  // count-then-insert, never nested inside another lock.
  // creator-score-grant takes one per moderator (0x43530001) for the daily grant cap's
  // count-then-insert, then the target's User row lock; never nested inside another advisory lock.
  // platform-feedback takes one per report fingerprint so two first reports cannot both insert.
  // One-arg form on hashtextextended of a prefixed sha256, never nested inside another lock.
  // text-scan/prompt takes one per prompt key (single-arg hashtext form) so two saves from the same
  // base version cannot both insert as newest; never nested inside another lock.
  // storyline-placement takes one per placer (0x74ee0003) for the pending cap's
  // count-then-insert, since a zero-priced continuation costs nothing to race. It is
  // the only lock in its transaction and is never taken alongside the free path's.
  // scan-label-flag takes one per post (0x5c1a0001) for the scan label queue's per-post cap
  // count-then-insert; the only lock in its transaction.
  // item-holder-lock takes one per user (0x49480001) in the shop and pack grant transactions, after
  // markClaimPaid's claim row lock, so a mystery box open's ownership read sees any shop grant;
  // never nested inside another advisory lock.
  // creator-mystery-pack takes one per creator (0x434d0001) around the live-pack count and the pack
  // writes in submit, revise, withdraw and the price cut; the only lock in those transactions, except
  // a keyed submit, where it is taken inside buzz-charge-lock's lock (always that one first).
  // buzz-charge-lock takes one per keyed charge (one-arg hashtextextended of the charge's external
  // id or prefix: creator-shop-submit-…, donation-k-…, appeal-k-…, crucible-entry-k-…,
  // creator-cash-withdrawal-…, bounty-k-…; or of a key naming a charge's legs together:
  // crucible-create-k-…) around the record of a charge and any refund after a failed record;
  // the Buzz charge itself runs outside. Taken first in its transaction; the only other advisory
  // locks ever taken under it are the creator lock above and the Tree Farm private-plant lock
  // (0x74ee0012), neither of whose holders then takes a charge-key lock, so there is no cycle. Row locks taken under
  // it (the appealed Image, the entered Crucible, a new crucible's own unpaid row, a new bounty's
  // rows and the Tag rows it connects or creates) cannot close one either: only a charge-key
  // transaction waits on this lock, and it takes it before any row. A keyed cash withdrawal only
  // inserts its CashWithdrawal row under it. Its callers are pinned in CHARGE_KEY_LOCK_CALLERS below.
  // creator-mystery-pack-approve takes the same lock through its `lockCreator` for a moderator's
  // verdict, then the box row FOR NO KEY UPDATE; never nested inside another advisory lock.
  // text-scan/csam-hold-decision takes the bare article id on purpose: it is article.service.ts's
  // ingestion lock, so an article removal serialises with a recompute. The only lock in its transaction.
  // text-scan/actions/csam-hold takes one per held entity (two-arg hashtext('csam-hold:<type>') form)
  // around the ruled-text check and the hold write; csam-hold-decision takes the same one, in its own
  // transaction, for a decision's final update. The only lock in either transaction.
  // post-text-moderation takes that same csam-hold lock (csamHoldLockKey('PostText')) around a
  // moderator's hold: the pending-hold check, the hold insert and csamHeld. The only lock in its
  // transaction.
  // text-scan/actions/model-rules-hold takes one per model (two-arg hashtext('model-rules-hold:Model')
  // form) around the open-hold check and the hold write. The only lock in its transaction.
  // access-token takes one per resource (classed two-arg form, 0x41544b) around the active-token
  // count-then-insert, article saves' shared-text reads and every go-live revoke. Always before the
  // Article row lock; the ingestion recompute takes article.service.ts's bare id lock first, then it.
  // apps/storage-migration-run takes one per app block (0x41534d01, hashtext of the id) around the
  // approve gate's open-run check and the plan reservation. The only lock in its transaction.
  // blocks/review-autodeploy takes one platform-wide (0x72657631, 0) around the review build-slot
  // count and claim. The only lock in its transaction.
  // app-hibernation/hibernation.repo takes one per user (0x48424e54) as the first statement of its
  // commit transaction, around the record, usage and User FOR SHARE reads, the decision and the upsert.
  // The only advisory lock in its transaction, never nested inside another lock.
  // collection-submission-limit hashes a namespaced collection/user key around the active-entry
  // count and membership write. Multiple collection locks are acquired by ascending collection id;
  // there are no other advisory locks in those transactions.
  // storyline takes one per (user, spark image) (0x53544c31, hashtext of both) as the first
  // statement of createStoryline's spark start, around the unwritten-storyline lookup and the reuse
  // or insert. The only advisory lock in its transaction.
  // blocks/first-party-autoship takes one platform-wide (one-arg bigint key) as the first statement
  // of the auto-approve claim, around the hourly count and the claim row insert. The only advisory
  // lock in its transaction.
  // blocks/publish-request-holds takes one per app (0x41525648, hashtext of the slug) around hold
  // placement and each approve's hold check. Hold placement takes no other lock; an off-site approve
  // takes it after its own listing row lock, which no holder of it takes; lock_timeout is 5 s.
  // metrics/model-image-count takes one platform-wide (one-arg hashtext('model-image-count')) as the
  // first statement of every transaction that reads or writes its watermark or backfill progress:
  // the hourly count, recount, pause and each backfill step. The only advisory lock in those
  // transactions; it then takes ModelVersionMetric row locks in ascending id order.
  // image-owner-minor takes one per owner (0x4f4d0001) as the first statement of an owner's minor
  // flag write, around the daily budget read and the Image update; the only advisory lock in its
  // transaction.
  // image-search-upload takes one per upload workflow (one-arg hashtextextended of a prefixed workflow
  // id) as the first statement of its alert row write, around the row lookup and the insert. The only
  // advisory lock in its transaction.
  const ALLOWED = [
    // Tree Farm: its own lock classes (0x74ee0010/11), each taken first in its transaction.
    'events/tree-farm/line.service.ts',
    // Tree Farm private plant (0x74ee0012, per sponsor): first in a free plant's transaction; in a paid
    // plant, taken under buzz-charge-lock's key lock. No holder of it then takes that key lock.
    'events/tree-farm/private-tree.service.ts',
    'events/tree-farm/tree-farm.service.ts',
    'metrics/model-image-count.ts',
    'services/access-token.service.ts',
    'services/app-hibernation/hibernation.repo.ts',
    'services/apps/storage-migration-run.service.ts',
    'services/article.service.ts',
    'services/blocks/first-party-autoship.service.ts',
    'services/blocks/publish-request-holds.service.ts',
    'services/blocks/review-autodeploy.service.ts',
    'services/buzz-charge-lock.ts',
    'services/collection-submission-limit.ts',
    'services/content-images.service.ts',
    'services/creator-announcement.service.ts',
    'services/creator-gallery-hidden-users.service.ts',
    'services/creator-mystery-pack.service.ts',
    'services/creator-score-grant.service.ts',
    'services/creator-service-deal-review-publish.ts',
    'services/free-placement.service.ts',
    'services/game-frame-report.service.ts',
    'services/image-owner-minor.service.ts',
    'services/image-search-upload.service.ts',
    'services/item-holder-lock.ts',
    'services/membership-gift-comp.service.ts',
    'services/model-version-gift.service.ts',
    'services/platform-feedback.service.ts',
    'services/post-text-moderation.service.ts',
    'services/scan-label-flag.service.ts',
    'services/storyline-placement.service.ts',
    'services/storyline.service.ts',
    'services/support-membership-code.service.ts',
    'services/text-scan/actions/csam-hold.ts',
    'services/text-scan/actions/model-rules-hold.ts',
    'services/text-scan/csam-hold-decision.ts',
    'services/text-scan/prompt.ts',
  ];

  it('is taken only inside createFreePlacement', () => {
    const root = path.resolve(__dirname, '../..');
    const callers = fs
      .readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((name) => name.split(path.sep).join('/'))
      // Excluded explicitly rather than left to luck: this file names the
      // function it is guarding, so without this it matches itself.
      .filter((name) => name.endsWith('.ts') && !name.includes('__tests__/'))
      // Comments stripped first. `webhook-debounce.ts` explains the article
      // service's lock in prose, and an allowlist entry for a file that takes no
      // lock is an entry nobody can later tell from a real one.
      .filter((name) =>
        ADVISORY_LOCK.test(
          fs
            .readFileSync(path.join(root, name), 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/[^\n]*/g, '')
        )
      );

    expect(callers.sort()).toEqual(ALLOWED);
  });

  // Who takes buzz-charge-lock's lock (through withChargeKeyLock, recordKeyedCharge or
  // refundUnlessRecorded) and on which charge: a new caller is a new transaction shape under that
  // lock, so it has to be read against the ordering note above before it joins this list.
  // creator-shop-fees: creator-shop-submit-… (item, pack and mystery pack submission fees).
  // donation-goal: donation-k-…. report: appeal-k-… (the appeal fee). crucible: crucible-entry-k-…,
  // and crucible-create-k-… (a keyed creation's setup fee and seed, recorded or refunded together).
  // creator-program: creator-cash-withdrawal-… (a keyed Creator Program cash withdrawal's row).
  // bounty: bounty-k-… (a keyed bounty's creation charge; the bounty's rows are written under it).
  // private-tree: treeFarmPlant:… (a Tree Farm plant; under the lock it claims a tree with SKIP
  // LOCKED, so it never waits on a row lock, and writes only that tree and its member row).
  // subscriptions: the Buzz membership purchase's row. Under the lock it takes the buyer's User row, as
  // every membership grant does first; nothing holding that row waits on this key's lock.
  // A call with or without type arguments: `recordKeyedCharge(` and `recordKeyedCharge<T>(`.
  const CHARGE_KEY_LOCK = /\b(withChargeKeyLock|recordKeyedCharge|refundUnlessRecorded)\s*[<(]/;
  const CHARGE_KEY_LOCK_CALLERS = [
    'events/tree-farm/private-tree.service.ts',
    'services/bounty.service.ts',
    'services/buzz-charge-lock.ts',
    'services/creator-program.service.ts',
    'services/creator-shop-fees.service.ts',
    'services/crucible.service.ts',
    'services/donation-goal.service.ts',
    'services/report.service.ts',
    'services/subscriptions.service.ts',
  ];

  it('the charge-key lock is taken only by the keyed charges it was reviewed for', () => {
    const root = path.resolve(__dirname, '../..');
    const callers = fs
      .readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((name) => name.split(path.sep).join('/'))
      .filter((name) => name.endsWith('.ts') && !name.includes('__tests__/'))
      .filter((name) =>
        CHARGE_KEY_LOCK.test(
          fs
            .readFileSync(path.join(root, name), 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/[^\n]*/g, '')
        )
      );

    expect(callers.sort()).toEqual(CHARGE_KEY_LOCK_CALLERS);
  });

  it('exports nothing but the three functions, so there is no lock to take', async () => {
    const exported = await import('~/server/services/free-placement.service');

    // Surface-shaped, not name-shaped: a pattern like /LOCK/ passes for a new
    // export under any other name, which is most of them.
    expect(Object.keys(exported).sort()).toEqual([
      'createFreePlacement',
      'getFreePlacementAllowance',
      'hasUsedFreePlacementOn',
    ]);
  });
});

describe('getFreePlacementAllowance', () => {
  it('reports the day as spent and says when it comes back', async () => {
    displayCount.mockImplementation(async (_db, where) =>
      'data' in where ? 0 : FREE_PLACEMENTS_PER_DAY
    );

    const allowance = await getFreePlacementAllowance({ placerId: PLACER });

    expect(allowance).toMatchObject({ used: FREE_PLACEMENTS_PER_DAY, remaining: 0 });
    expect(allowance.resetsAt.getTime()).toBeGreaterThan(Date.now());
    // Midnight UTC, not the placer's midnight: a local day would refresh twice
    // for anyone willing to change timezone, and two servers would disagree about
    // which day a placement fell in.
    expect(allowance.resetsAt.toISOString()).toMatch(/T00:00:00\.000Z$/);
  });

  it('never reports a negative remainder', async () => {
    displayCount.mockImplementation(async (_db, where) =>
      'data' in where ? 0 : FREE_PLACEMENTS_PER_DAY + 5
    );

    expect((await getFreePlacementAllowance({ placerId: PLACER })).remaining).toBe(0);
  });

  // The predicate is shared with the claim rather than written twice. Scope it by
  // status in one copy and the surface offers a placement the mutation refuses.
  it('asks the same question the claim decides on', async () => {
    displayCount.mockResolvedValue(0);
    await getFreePlacementAllowance({ placerId: PLACER });
    const displayed = displayCount.mock.calls[0][1];

    givenCounts();
    await claim();
    const decided = whereOf((where) => !!where.createdAt);

    expect(displayed).toEqual(decided);
  });
});
