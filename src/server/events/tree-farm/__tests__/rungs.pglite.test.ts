import { TREE_FARM_CLAIM_END } from '~/shared/constants/treefarm2026.constants';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import {
  getMyTreeFarmMilestones,
  getOpenedTreeFarmRungs,
  getTreeFarmGoal,
  MILESTONE_TARGETS_KEY,
  openReachedRungs,
  openRungsIfReached,
  legacyParticipationAvailableQuery,
  participationAvailableQuery,
  setTreeFarmMilestoneTarget,
  TREE_FARM_MILESTONES,
  validTargets,
} from '~/server/events/tree-farm/boards.service';
import { DEFAULT_PACE_KNOBS } from '~/server/events/tree-farm/milestone-pace';
import {
  __clearTuningMemosForTests,
  PACE_KNOBS_KEY,
  setTreeFarmTuning,
} from '~/server/events/tree-farm/tuning';
import {
  cosmeticQueryPasses,
  isCosmeticAvailable,
  isCosmeticWindowOpen,
} from '~/server/services/cosmetic.service';
import {
  TREE_FARM_2026_ENDS_AT as ENDS_AT,
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_MILESTONE_KEY,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';

/**
 * Opening milestone cosmetics for claiming, and the event page's answer to "can I claim", against
 * real rows. A grant is permanent, so a rung that opens early or reopens is the costly failure. Ids
 * are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "User" (
    id int PRIMARY KEY, "createdAt" timestamp(3) NOT NULL DEFAULT '2020-01-01', "bannedAt" timestamp(3),
    "deletedAt" timestamp(3), flags int NOT NULL DEFAULT 0, meta jsonb NOT NULL DEFAULT '{}',
    muted boolean NOT NULL DEFAULT false
  );
  CREATE TABLE "EventTree" (
    id int PRIMARY KEY, event text NOT NULL, status text NOT NULL, "imageId" int, "shippedAt" timestamp(3)
  );
  CREATE TABLE "Placement" (
    id serial PRIMARY KEY, surface text NOT NULL, "targetType" text NOT NULL, "targetId" int NOT NULL,
    "placerId" int NOT NULL, status text NOT NULL, data jsonb NOT NULL, "createdAt" timestamp(3) NOT NULL
  );
  CREATE TABLE "Cosmetic" (
    id int PRIMARY KEY, name text NOT NULL, type text NOT NULL DEFAULT 'Badge',
    source text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
    "availableStart" timestamp(3), "availableEnd" timestamp(3), "availableQuery" text
  );
  CREATE TABLE "UserCosmetic" (
    "userId" int NOT NULL, "cosmeticId" int NOT NULL, "claimKey" text NOT NULL DEFAULT 'claimed',
    "obtainedAt" timestamp(3) NOT NULL DEFAULT now(), PRIMARY KEY ("userId", "cosmeticId", "claimKey")
  );
  CREATE TABLE "KeyValue" (key text PRIMARY KEY, value jsonb NOT NULL);
`;

const AFTER_START = new Date(START.getTime() + 60 * 60 * 1000);
// A read after the job's run: a window opened at AFTER_START is not open at that instant.
const READ_AFTER_RUN = new Date(AFTER_START.getTime() + 60_000);
const PARTICIPANT = 1;
const BYSTANDER = 2;
const [FIRST, SECOND, THIRD] = TREE_FARM_MILESTONES;
const idOf = (index: number) => 1000 + index;
// Distinctive numbers, so a leaked one is found by searching the serialized payload.
const AT = [50, 177, 433, 1999, 2777, 5333, 7919, 9431];
const TARGETS = Object.fromEntries(TREE_FARM_MILESTONES.map((rung, i) => [rung.id, AT[i]]));
const setTargets = (value: Record<string, unknown>) =>
  h.pg.query(
    `INSERT INTO "KeyValue" (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [MILESTONE_TARGETS_KEY, JSON.stringify(value)]
  );
const storedTargets = async () =>
  (
    await h.pg.query<{ value: Record<string, number> }>(
      `SELECT value FROM "KeyValue" WHERE key = $1`,
      [MILESTONE_TARGETS_KEY]
    )
  ).rows[0]?.value ?? null;
const shipped = (treesShipped: number | null) =>
  redisMock.redis.get.mockResolvedValue(
    treesShipped === null ? null : JSON.stringify({ treesShipped, updatedAt: new Date() })
  );

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

const cosmetic = (row: {
  id: number;
  name: string;
  source?: string;
  milestone?: string;
  start?: Date | null;
  end?: Date | null;
}) =>
  h.pg.query(
    `INSERT INTO "Cosmetic" (id, name, source, data, "availableStart", "availableEnd")
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      row.id,
      row.name,
      row.source ?? 'Claim',
      JSON.stringify({ [TREE_FARM_2026_MILESTONE_KEY]: row.milestone ?? EVENT }),
      row.start ?? null,
      row.end ?? null,
    ]
  );
const rungRow = async (id: number) =>
  (
    await h.pg.query<{
      availableStart: Date | null;
      availableEnd: Date | null;
      availableQuery: string | null;
    }>(`SELECT "availableStart", "availableEnd", "availableQuery" FROM "Cosmetic" WHERE id = $1`, [
      id,
    ])
  ).rows[0];

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  // The job runs at AFTER_START and stamps rungs with Postgres now(), which follows the faked
  // Date: frozen there, the two clocks agree whatever the real time is.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AFTER_START);
  // fetchThroughCache (the rung cache): its refill lock and its entries, empty per test.
  const packed = new Map<string, unknown>();
  redisMock.redis.setNxKeepTtlWithEx.mockImplementation(async () => true as never);
  redisMock.redis.packed.get.mockImplementation(async (key: string) => packed.get(key) ?? null);
  redisMock.redis.packed.set.mockImplementation(async (key: string, value: unknown) => {
    packed.set(key, value);
    return 'OK' as never;
  });
  for (const root of [dbMock.dbRead, dbMock.dbWrite]) {
    root.$queryRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$executeRaw.mockImplementation(((...args: never[]) =>
      (h.prisma.$executeRaw as (...a: never[]) => unknown)(...args)) as never);
    root.$queryRawUnsafe.mockImplementation(((...args: never[]) =>
      (h.prisma.$queryRawUnsafe as (...a: never[]) => unknown)(...args)) as never);
  }
  for (const root of [dbMock.dbRead, dbMock.dbWrite])
    root.userCosmetic.findMany.mockImplementation(((args: never) =>
      h.prisma.userCosmetic.findMany(args)) as never);
  dbMock.dbRead.cosmetic.findUnique.mockImplementation(((args: never) =>
    h.prisma.cosmetic.findUnique(args)) as never);
  dbMock.dbWrite.keyValue.findUnique.mockImplementation(((args: never) =>
    h.prisma.keyValue.findUnique(args)) as never);
  dbMock.dbWrite.$executeRawUnsafe.mockImplementation(((...args: never[]) =>
    (h.prisma.$executeRawUnsafe as (...a: never[]) => unknown)(...args)) as never);

  await h.pg.exec(
    `TRUNCATE "User", "EventTree", "Placement", "Cosmetic", "UserCosmetic", "KeyValue"`
  );
  // The tuning rows are memoized per process: a knob one case stores must not outlive its row.
  __clearTuningMemosForTests();
  await h.pg.exec(`INSERT INTO "User" (id) VALUES (${PARTICIPANT}), (${BYSTANDER})`);
  await h.pg.query(
    `INSERT INTO "EventTree" (id, event, status, "imageId", "shippedAt") VALUES (1, $1, 'shipped', 501, $2)`,
    [EVENT, AFTER_START]
  );
  await h.pg.query(
    `INSERT INTO "Placement" (surface, "targetType", "targetId", "placerId", status, data, "createdAt")
     VALUES ('sticker', 'image', 501, $1, 'approved', $2, $3)`,
    [PARTICIPANT, JSON.stringify({ event: EVENT, treeId: 1 }), AFTER_START]
  );
  for (const [index, rung] of TREE_FARM_MILESTONES.entries())
    await cosmetic({ id: idOf(index), name: rung.cosmeticName });
});

describe('validTargets', () => {
  it('drops a target not above the one before, and every target after an unset one', () => {
    expect(validTargets([50, 150, 400])).toEqual([50, 150, 400]);
    expect(validTargets([50, 40, 400])).toEqual([50, null, null]);
    expect(validTargets([50, undefined, 400])).toEqual([50, null, null]);
    expect(validTargets([50, 150.5, '400'])).toEqual([50, null, null]);
  });
  it('skips, rather than stops at, an opened rung with no valid target', () => {
    expect(validTargets([50, undefined, 400], [true, true, false])).toEqual([50, null, 400]);
    expect(validTargets([50, undefined, 400], [true, false, false])).toEqual([50, null, null]);
  });
});

describe('openReachedRungs', () => {
  it('opens nothing below the first target, which defaults to 50 with no row', async () => {
    expect(await openReachedRungs(49, AFTER_START)).toEqual([]);
    expect((await rungRow(idOf(0))).availableStart).toBeNull();
    expect(await openReachedRungs(50, AFTER_START)).toEqual([idOf(0)]);
  });

  it('opens exactly the rungs reached, claimable until the claim end, with the participation check', async () => {
    await setTargets(TARGETS);
    expect(await openReachedRungs(AT[1], AFTER_START)).toEqual([idOf(0), idOf(1)]);
    vi.setSystemTime(READ_AFTER_RUN);
    const opened = await rungRow(idOf(0));
    expect(opened.availableStart).not.toBeNull();
    expect(opened.availableEnd).toEqual(TREE_FARM_CLAIM_END);
    expect(opened.availableQuery).toBe(participationAvailableQuery());
    expect(isCosmeticWindowOpen(opened)).toBe(true);
    expect((await rungRow(idOf(2))).availableStart).toBeNull();
  });

  // An open rung keeps the text it opened with, but claim notices read today's rule; the rule change
  // (only a mute blocks) must reach a rung opened before it, and no hand edit may be undone.
  it('brings a rung opened under the legacy claimant rule up to date, once, never a hand edit', async () => {
    expect(await openReachedRungs(50, AFTER_START)).toEqual([idOf(0)]);
    const legacy = legacyParticipationAvailableQuery();
    expect(legacy).not.toBe(participationAvailableQuery());
    await h.pg.query(`UPDATE "Cosmetic" SET "availableQuery" = $2 WHERE id = $1`, [
      idOf(0),
      legacy,
    ]);
    expect(await openReachedRungs(50, AFTER_START)).toEqual([]);
    expect((await rungRow(idOf(0))).availableQuery).toBe(participationAvailableQuery());

    // A moderator's narrowing keeps the generated prefix; it must survive the next tick.
    const narrowed = legacy.replace(/\) AS available$/, ' AND false) AS available');
    expect(narrowed).not.toBe(legacy);
    await h.pg.query(`UPDATE "Cosmetic" SET "availableQuery" = $2 WHERE id = $1`, [
      idOf(0),
      narrowed,
    ]);
    await openReachedRungs(50, AFTER_START);
    expect((await rungRow(idOf(0))).availableQuery).toBe(narrowed);
  });

  // The brake: a rung closed by hand (availableEnd moved to the past) must stay closed.
  it('never reopens a rung closed by hand', async () => {
    await setTargets(TARGETS);
    await openReachedRungs(AT[0], AFTER_START);
    const closedAt = new Date(Date.now() - 60_000);
    await h.pg.query(`UPDATE "Cosmetic" SET "availableEnd" = $2 WHERE id = $1`, [
      idOf(0),
      closedAt,
    ]);

    expect(await openReachedRungs(AT[2], AFTER_START)).toEqual([idOf(1), idOf(2)]);
    expect((await rungRow(idOf(0))).availableEnd).toEqual(closedAt);
  });

  // The end-of-event job removes an eventOnly cosmetic at ENDS_AT, so a claim after that must be impossible.
  it('closes an eventOnly rung at the event end and every other rung at the claim end', async () => {
    await setTargets(TARGETS);
    await h.pg.query(
      `UPDATE "Cosmetic" SET data = data || '{"eventOnly": true}' WHERE id = ANY($1::int[])`,
      [[idOf(0), idOf(2)]]
    );
    await openReachedRungs(AT[1], AFTER_START);
    expect((await rungRow(idOf(0))).availableEnd).toEqual(ENDS_AT);
    expect((await rungRow(idOf(1))).availableEnd).toEqual(TREE_FARM_CLAIM_END);

    // The page shows each card's own date, including the date the next rung will close at, which
    // is the one opening stamps, not whatever the unopened row holds.
    await h.pg.query(`UPDATE "Cosmetic" SET "availableEnd" = $2 WHERE id = $1`, [
      idOf(2),
      TREE_FARM_CLAIM_END,
    ]);
    const goal = await getTreeFarmGoal();
    expect(goal.milestones.map((m) => m.claimsCloseAt)).toEqual([
      ENDS_AT,
      TREE_FARM_CLAIM_END,
      ENDS_AT,
    ]);
  });

  // Rungs open in order: a rung whose target is unset, or not above the one before, stops the ladder.
  it('stops at a rung with no target, and at a target not above the previous one', async () => {
    await setTargets({ [FIRST.id]: 50, [THIRD.id]: 433 });
    expect(await openReachedRungs(10_000, AFTER_START)).toEqual([idOf(0)]);
    await setTargets({ [FIRST.id]: 50, [SECOND.id]: 40, [THIRD.id]: 433 });
    expect(await openReachedRungs(10_000, AFTER_START)).toEqual([]);
    expect((await rungRow(idOf(2))).availableStart).toBeNull();
  });

  it('opens nothing past a rung whose name matches two cosmetics, and ignores other sources and events', async () => {
    await setTargets(TARGETS);
    await cosmetic({ id: 2000, name: FIRST.cosmeticName });
    await cosmetic({ id: 2001, name: SECOND.cosmeticName, source: 'Purchase' });
    await cosmetic({ id: 2002, name: SECOND.cosmeticName, milestone: 'some-other-event' });

    expect(await openReachedRungs(AT[1], AFTER_START)).toEqual([]);
    for (const id of [idOf(0), idOf(1), 2000, 2001, 2002])
      expect((await rungRow(id)).availableStart).toBeNull();
  });
});

// Ships go out between boards runs: a count past the target with the rung still locked reads as
// "51/50" on the page until the next run.
describe('openRungsIfReached, after a ship', () => {
  const launched = async () => true;

  it('opens the rung the count reaches and pushes the unlock, with no boards run', async () => {
    const send = vi.fn();
    expect(await openRungsIfReached(49, AFTER_START, { launched, send })).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(await openRungsIfReached(50, AFTER_START, { launched, send })).toEqual([idOf(0)]);
    expect((await rungRow(idOf(0))).availableEnd).toEqual(TREE_FARM_CLAIM_END);
    expect(send.mock.calls).toEqual([[50, true, []]]);
  });

  it('opens nothing before launch or on a preview count', async () => {
    const send = vi.fn();
    expect(
      await openRungsIfReached(50, AFTER_START, { launched: async () => false, send })
    ).toEqual([]);
    expect(await openRungsIfReached(50, new Date(START.getTime() - 1), { launched, send })).toEqual(
      []
    );
    expect((await rungRow(idOf(0))).availableStart).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});

// Decision (2026-12-01, civitai/civitai#11208; widened 2026-12-04, docs/features/holiday-tree-farm.md
// "Community goal milestones"): players see the next milestone in full, and later rungs by id, name
// and cosmetic type only. A later rung's target or cosmetic id (which its claim link carries) in a
// response is the failure, not a cosmetic one; do not widen these reads further.
describe('only the next milestone leaves the server in full', () => {
  const hidden = TREE_FARM_MILESTONES.slice(2);
  const hiddenTargets = AT.slice(2, TREE_FARM_MILESTONES.length);

  it('getGoal and getMyMilestones carry the opened rung and the next one; later rungs by name only', async () => {
    await setTargets(TARGETS);
    const [third, fourth, retyped, missing] = hidden;
    await h.pg.query(`UPDATE "Cosmetic" SET type = 'ProfileBackground' WHERE name = $1`, [
      retyped.cosmeticName,
    ]);
    // A rung whose cosmetic row is missing still shows by name, with no type.
    await h.pg.query(`DELETE FROM "Cosmetic" WHERE name = $1`, [missing.cosmeticName]);
    shipped(60);
    await openReachedRungs(60, AFTER_START);

    const goal = await getTreeFarmGoal();
    expect(goal.milestones.map((m) => [m.id, m.at, m.reached])).toEqual([
      [FIRST.id, AT[0], true],
      [SECOND.id, AT[1], false],
    ]);
    expect(goal.lockedMilestones).toEqual([
      { id: third.id, name: third.cosmeticName, type: 'Badge' },
      { id: fourth.id, name: fourth.cosmeticName, type: 'Badge' },
      { id: retyped.id, name: retyped.cosmeticName, type: 'ProfileBackground' },
      { id: missing.id, name: missing.cosmeticName, type: null },
    ]);
    const mine = await getMyTreeFarmMilestones(PARTICIPANT);
    expect(mine.map((m) => m.id)).toEqual([FIRST.id, SECOND.id]);

    const full = JSON.stringify({ milestones: goal.milestones, mine });
    for (const rung of hidden) {
      expect(full).not.toContain(`"${rung.id}"`);
      expect(full).not.toContain(rung.cosmeticName);
    }
    const payload = JSON.stringify({ goal, mine });
    for (const at of hiddenTargets) expect(payload).not.toContain(String(at));
    for (const index of hidden.keys()) expect(payload).not.toContain(String(idOf(index + 2)));
  });

  // A start set by hand for later is not an unlock: the rung after it stays hidden.
  it('treats a rung scheduled for later as not yet open', async () => {
    await setTargets(TARGETS);
    await h.pg.query(`UPDATE "Cosmetic" SET "availableStart" = $2 WHERE id = $1`, [
      idOf(0),
      // Later than both clocks: the job's `now` (AFTER_START) and the reads' real one.
      new Date(Math.max(Date.now(), AFTER_START.getTime()) + 86_400_000),
    ]);
    const goal = await getTreeFarmGoal();
    expect(goal.milestones.map((m) => [m.id, m.reached])).toEqual([[FIRST.id, false]]);
    expect(await openReachedRungs(10_000, AFTER_START)).toEqual([]);
  });

  it('shows the next rung with no target until one is set', async () => {
    shipped(60);
    // Opened by hand, so the job has not paced the next rung yet.
    await h.pg.query(`UPDATE "Cosmetic" SET "availableStart" = now() WHERE id = $1`, [idOf(0)]);
    const goal = await getTreeFarmGoal();
    expect(goal.milestones.map((m) => [m.id, m.at])).toEqual([
      [FIRST.id, 50],
      [SECOND.id, null],
    ]);
  });
});

describe('getOpenedTreeFarmRungs', () => {
  // The claim notices go out for these rungs: a start set by hand for later is not an unlock yet.
  it('counts a rung only once its start has arrived', async () => {
    const start = new Date(AFTER_START.getTime() + 86_400_000);
    await h.pg.query(`UPDATE "Cosmetic" SET "availableStart" = $2 WHERE id = $1`, [idOf(0), start]);
    const opened = async (now: Date) => (await getOpenedTreeFarmRungs(now)).map((r) => r.rung);
    expect(await opened(new Date(start.getTime() - 60_000))).toEqual([]);
    expect(await opened(new Date(start.getTime() + 60_000))).toEqual([FIRST.id]);
  });
});

describe('setTreeFarmMilestoneTarget', () => {
  const send = vi.fn();
  const set = (
    rung: (typeof TREE_FARM_MILESTONES)[number]['id'],
    at: number,
    allowImmediateOpen?: boolean
  ) => setTreeFarmMilestoneTarget({ rung, at, allowImmediateOpen, moderatorId: 9 }, send);

  // 60 trees shipped in Postgres; the board's Redis copy is set per test.
  beforeEach(async () => {
    await h.pg.query(
      `INSERT INTO "EventTree" (id, event, status, "imageId", "shippedAt")
       SELECT g, $1, 'shipped', NULL, $2 FROM generate_series(2, 60) g`,
      [EVENT, AFTER_START]
    );
    shipped(60);
    await openReachedRungs(60, AFTER_START);
    // Opening paced the next rung; these start from a rung nobody has set.
    await h.pg.query(`DELETE FROM "KeyValue"`);
  });

  it('sets the next rung, keeps the others, and answers with the revealed rungs only', async () => {
    send.mockClear();
    const goal = await set(SECOND.id, 180);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 180 });
    // Live viewers stopped polling the goal: the push is what shows them the new target.
    expect(send.mock.calls).toEqual([[null, true, []]]);
    expect(goal.milestones.map((m) => [m.id, m.at])).toEqual([
      [FIRST.id, 50],
      [SECOND.id, 180],
    ]);
    // The first answer cached the rungs: the second must not come back with 180.
    const again = await set(SECOND.id, 200);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 200 });
    expect(again.milestones.find((m) => m.id === SECOND.id)?.at).toBe(200);
  });

  // A rung opened by hand with no target must not jam the ladder: the next rung can still be set.
  it('sets the rung after one opened by hand without a target', async () => {
    await h.pg.query(`UPDATE "Cosmetic" SET "availableStart" = now() WHERE id = $1`, [idOf(1)]);
    await set(THIRD.id, 433);
    expect(await openReachedRungs(433, AFTER_START)).toEqual([idOf(2)]);
  });

  // A row written by hand as something other than an object would swallow every later set.
  it('replaces a targets row that is not an object', async () => {
    await setTargets([FIRST.id, 50] as never);
    await set(SECOND.id, 180);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 180 });
  });

  it('refuses an opened rung, a rung past the next one, and a target not above the previous', async () => {
    await expect(set(FIRST.id, 70)).rejects.toThrow(/Only the next milestone/);
    await expect(set(THIRD.id, 500)).rejects.toThrow(/Only the next milestone/);
    await expect(set(SECOND.id, 50)).rejects.toThrow(/above the previous/);
    expect(await storedTargets()).toBeNull();
  });

  it('refuses a target already reached unless told to open it, judged on the live count', async () => {
    await expect(set(SECOND.id, 60)).rejects.toThrow(/allowImmediateOpen/);
    // The board's copy lags (10 trees); the job opens on the live count (60), so the guard must too.
    shipped(10);
    await expect(set(SECOND.id, 55)).rejects.toThrow(/allowImmediateOpen/);
    expect(await storedTargets()).toBeNull();

    await set(SECOND.id, 60, true);
    expect(await openReachedRungs(60, AFTER_START)).toEqual([idOf(1)]);
  });
});

// Pins docs/features/holiday-tree-farm.md "Community goal milestones": pacing the next target.
describe('pacing the next target when a rung opens', () => {
  const hoursIn = (hours: number) => new Date(START.getTime() + hours * 60 * 60 * 1000);
  const NOW = hoursIn(72);
  // 70 shipped, 60 of them inside the 48 h window. The window decides: pace since the start would
  // give a lower target.
  beforeEach(async () => {
    await h.pg.query(`DELETE FROM "EventTree"`);
    await h.pg.query(
      `INSERT INTO "EventTree" (id, event, status, "imageId", "shippedAt")
       SELECT g, $1, 'shipped', NULL, CASE WHEN g <= 10 THEN $2 ELSE $3 END::timestamp
       FROM generate_series(1, 70) g`,
      [EVENT, hoursIn(2).toISOString(), hoursIn(30).toISOString()]
    );
  });

  it('writes the next target from the pace, and never replaces one already stored', async () => {
    expect(await openReachedRungs(70, NOW)).toEqual([idOf(0)]);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 175 });
    expect((await getTreeFarmGoal()).milestones.map((m) => [m.id, m.at])).toEqual([
      [FIRST.id, 50],
      [SECOND.id, 175],
    ]);

    await setTreeFarmMilestoneTarget({ rung: SECOND.id, at: 400, moderatorId: 9 }, vi.fn());
    expect(await openReachedRungs(70, NOW)).toEqual([]);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 400 });
  });

  it('keeps a target a moderator set before the rung before it opened', async () => {
    await setTargets({ [SECOND.id]: 333 });
    await openReachedRungs(70, NOW);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 333 });
  });

  it('paces only the rung after the last one opened, and nothing after the last rung', async () => {
    await setTargets({ [FIRST.id]: 50, [SECOND.id]: 60 });
    expect(await openReachedRungs(70, NOW)).toEqual([idOf(0), idOf(1)]);
    // Capped at 60 + 4 * (60 - 50).
    expect(await storedTargets()).toEqual({ [FIRST.id]: 50, [SECOND.id]: 60, [THIRD.id]: 100 });

    await setTargets(TARGETS);
    await openReachedRungs(10_000, NOW);
    // Every rung open: with no targets stored, nothing is left to pace.
    await setTargets({});
    await openReachedRungs(10_000, NOW);
    expect(await storedTargets()).toEqual({});
  });

  it('paces the rung after one opened by hand, but not once the event has ended', async () => {
    // Before both clocks: the job's `now` and the real one the guards read.
    await h.pg.query(`UPDATE "Cosmetic" SET "availableStart" = $2 WHERE id = $1`, [
      idOf(0),
      new Date('2026-12-01T00:00:00.000Z'),
    ]);
    await openReachedRungs(70, ENDS_AT);
    expect(await storedTargets()).toBeNull();
    await openReachedRungs(70, NOW);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 175 });
  });

  it('paces with the knobs stored in the tuning row', async () => {
    // 70 trees over 72 h instead of 60 over 48 h.
    await setTreeFarmTuning({ pace: { windowHours: 72 }, moderatorId: 9 });
    await openReachedRungs(70, NOW);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 150 });
  });

  it('stores only the knobs set, keeping earlier ones, and answers with all four', async () => {
    await setTreeFarmTuning({ pace: { windowHours: 72 }, moderatorId: 9 });
    const { pace } = await setTreeFarmTuning({ pace: { floorMargin: 5 }, moderatorId: 9 });
    expect(pace).toEqual({ ...DEFAULT_PACE_KNOBS, windowHours: 72, floorMargin: 5 });
    const { rows } = await h.pg.query<{ value: unknown }>(
      `SELECT value FROM "KeyValue" WHERE key = $1`,
      [PACE_KNOBS_KEY]
    );
    expect(rows[0]?.value).toEqual({ windowHours: 72, floorMargin: 5 });
  });

  it('keeps a target a moderator stores between the pace read and the write', async () => {
    dbMock.dbWrite.$queryRaw.mockImplementation((async (...args: never[]) => {
      const query = args[0] as { sql?: string };
      if (query.sql?.includes('FILTER')) await setTargets({ [SECOND.id]: 400 });
      return (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args);
    }) as never);
    await expect(openReachedRungs(70, NOW)).resolves.toEqual([idOf(0)]);
    expect(await storedTargets()).toEqual({ [SECOND.id]: 400 });
  });
});

describe('getMyTreeFarmMilestones', () => {
  it('reads ownership from the primary: a claim the replica has not seen still says claimed', async () => {
    await openReachedRungs(50, AFTER_START);
    await h.pg.query(`INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES ($1, $2)`, [
      PARTICIPANT,
      idOf(0),
    ]);
    dbMock.dbRead.userCosmetic.findMany.mockResolvedValue([] as never);

    const mine = await getMyTreeFarmMilestones(PARTICIPANT);
    expect(mine[0].reason).toBe('claimed');
  });

  it('says claimable only for an open rung and a participant, and claimed once owned', async () => {
    await openReachedRungs(50, AFTER_START);
    vi.setSystemTime(READ_AFTER_RUN);
    await h.pg.query(`INSERT INTO "UserCosmetic" ("userId", "cosmeticId") VALUES ($1, $2)`, [
      BYSTANDER,
      idOf(0),
    ]);

    const mine = await getMyTreeFarmMilestones(PARTICIPANT);
    expect(mine[0]).toEqual({
      id: FIRST.id,
      cosmeticId: idOf(0),
      claimed: false,
      claimable: true,
      reason: 'claimable',
    });
    expect(mine[1]).toEqual({
      id: SECOND.id,
      cosmeticId: idOf(1),
      claimed: false,
      claimable: false,
      reason: 'locked',
    });

    const theirs = await getMyTreeFarmMilestones(BYSTANDER);
    expect(theirs[0]).toEqual({
      id: FIRST.id,
      cosmeticId: idOf(0),
      claimed: true,
      claimable: false,
      reason: 'claimed',
    });
  });

  it('says locked for every rung while none has opened', async () => {
    await openReachedRungs(0, AFTER_START);
    const mine = await getMyTreeFarmMilestones(PARTICIPANT);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.map((m) => m.reason)).toEqual(mine.map(() => 'locked'));
  });

  it('says closed once the claim window has passed', async () => {
    await openReachedRungs(50, AFTER_START);
    await h.pg.query(
      `UPDATE "Cosmetic" SET "availableEnd" = now() - interval '1 minute' WHERE id = $1`,
      [idOf(0)]
    );
    expect((await getMyTreeFarmMilestones(PARTICIPANT))[0].reason).toBe('closed');
  });

  // The claim runs the text stored on the cosmetic, not today's code: the page must answer the same.
  it("answers from the rung's stored query", async () => {
    await openReachedRungs(50, AFTER_START);
    vi.setSystemTime(READ_AFTER_RUN);
    await h.pg.query(
      `UPDATE "Cosmetic" SET "availableQuery" = 'SELECT false AS available' WHERE id = $1`,
      [idOf(0)]
    );
    const [rung] = await getMyTreeFarmMilestones(PARTICIPANT);
    expect(rung.claimable).toBe(false);
    expect(rung.reason).toBe('not-eligible');
  });
});

// The claim itself (user.claimCosmetic's check) on an opened rung, and the page agreeing with it.
describe('isCosmeticAvailable on an opened rung', () => {
  it('lets a participant claim and refuses a bystander', async () => {
    await openReachedRungs(50, AFTER_START);
    vi.setSystemTime(READ_AFTER_RUN);
    expect(await isCosmeticAvailable(idOf(0), PARTICIPANT)).toBe(true);
    expect(await isCosmeticAvailable(idOf(0), BYSTANDER)).toBe(false);
    const [page] = await getMyTreeFarmMilestones(PARTICIPANT);
    expect(page.claimable).toBe(true);
  });

  // Every cosmetic's availableQuery goes through here: no row means not available, never a throw.
  it('refuses when the stored query returns no row', async () => {
    await expect(
      cosmeticQueryPasses('SELECT true AS available WHERE ${userId} < 0', PARTICIPANT)
    ).resolves.toBe(false);
  });
});
