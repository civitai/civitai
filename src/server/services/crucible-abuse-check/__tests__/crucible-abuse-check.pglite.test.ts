import type { AbuseReportInput } from '@civitai/moderation';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { createCrucibleAbuseReader } from '~/server/services/crucible-abuse-check/read';
import {
  SETTLE_MS,
  runCrucibleAbuseCheck,
  type CrucibleAbuseCheckDeps,
} from '~/server/services/crucible-abuse-check/run';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE "User" (id int PRIMARY KEY, "createdAt" timestamp(3) NOT NULL, email text,
    "bannedAt" timestamp(3), meta jsonb);
  CREATE TABLE "UserReport" ("userId" int NOT NULL, "reportId" int NOT NULL);
  CREATE TABLE "Crucible" (id int PRIMARY KEY, "userId" int NOT NULL, status text NOT NULL,
    "startAt" timestamp(3), "endAt" timestamp(3), "entryCutoffPercent" int NOT NULL DEFAULT 0,
    "prizePositions" jsonb NOT NULL DEFAULT '{}');
  CREATE TABLE "CrucibleEntry" (id int PRIMARY KEY, "crucibleId" int NOT NULL, "userId" int NOT NULL,
    "imageId" int, score int NOT NULL, position int, "voteCount" int NOT NULL DEFAULT 0,
    "createdAt" timestamp(3) NOT NULL);
`;

// Test thresholds only; the real ones live in the flag's attachment.
const CONFIG = {
  youngAccountHours: 48,
  topN: 8,
  minYoungInTopN: 4,
  burstWindowHours: 6,
  minBurst: 6,
  minYoungAccounts: 5,
  minEntriesPerYoung: 2,
  minIpCluster: 5,
  minDomainCluster: 5,
};

const HOUR = 60 * 60 * 1000;
const CRUCIBLE = 700;
const START = new Date('2026-12-01T00:00:00Z');
const END = new Date('2026-12-08T00:00:00Z');
// A 10% cutoff closes entries 16.8 h before the end.
const CLOSE = new Date(END.getTime() - 0.1 * (END.getTime() - START.getTime()));
const NOW = new Date(CLOSE.getTime() + SETTLE_MS + 60_000);
const FIRST_ENTRY = new Date('2026-12-05T10:00:00Z');
const RING = Array.from({ length: 8 }, (_, i) => 5000 + i);
const REGULARS = Array.from({ length: 12 }, (_, i) => 100 + i);

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

/**
 * A ring of new accounts, each entering three times, holding most of the top places over
 * established entrants. `ringAgeHours` is how old each ring account was at its first entry.
 */
async function seed(ringAgeHours: number) {
  await h.pg.exec(`TRUNCATE "User", "UserReport", "Crucible", "CrucibleEntry"`);
  await h.pg.query(
    `INSERT INTO "Crucible" VALUES ($1, 1, 'Active', $2, $3, 10, '{"1":50,"2":30,"3":20}')`,
    [CRUCIBLE, START, END]
  );
  const users: [number, Date, string][] = [];
  RING.forEach((id, i) =>
    users.push([
      id,
      new Date(FIRST_ENTRY.getTime() - ringAgeHours * HOUR - i * 10 * 60_000),
      `r${i}@ring-mail.test`,
    ])
  );
  REGULARS.forEach((id, i) =>
    users.push([id, new Date(Date.UTC(2024, 0, 1 + i * 20)), `u${i}@gmail.com`])
  );
  for (const [id, createdAt, email] of users)
    await h.pg.query(`INSERT INTO "User" VALUES ($1, $2, $3, NULL, NULL)`, [id, createdAt, email]);
  await h.pg.query(`INSERT INTO "UserReport" VALUES ($1, 1)`, [RING[0]]);

  let entryId = 1;
  const entry = (userId: number, score: number, at: Date) =>
    h.pg.query(`INSERT INTO "CrucibleEntry" VALUES ($1, $2, $3, $1, $4, NULL, 10, $5)`, [
      entryId++,
      CRUCIBLE,
      userId,
      score,
      at,
    ]);
  // Six of the top eight entries are the ring's.
  for (const [i, id] of RING.entries())
    for (let k = 0; k < 3; k++)
      await entry(
        id,
        (i < 6 && k === 0 ? 1900 : 1400) - i,
        new Date(FIRST_ENTRY.getTime() + k * HOUR)
      );
  for (const [i, id] of REGULARS.entries())
    await entry(id, i < 2 ? 1800 - i : 1500 - i, new Date('2026-12-02T00:00:00Z'));
}

/** ClickHouse: the ring registered from one IP; one ring account cast votes in this crucible. */
const fakeCh = (opts: { failIps?: boolean } = {}) => ({
  $query: async <T extends object>(sql: string): Promise<T[]> => {
    if (sql.includes('crucible_votes'))
      return (sql.includes(`crucibleId = ${CRUCIBLE}`) && sql.includes(String(RING[1]))
        ? [{ userId: String(RING[1]), votes: '7' }]
        : []) as unknown as T[];
    if (opts.failIps) throw new Error('ClickHouse timed out');
    return RING.map((userId) => ({ targetUserId: userId, ip: '203.0.113.7' })) as unknown as T[];
  },
});

function deps(over: Partial<CrucibleAbuseCheckDeps> & { failIps?: boolean } = {}) {
  let cursor: Date | null = null;
  const reports: AbuseReportInput[] = [];
  const logs: { level: string; name: string; data: Record<string, unknown> }[] = [];
  const d: CrucibleAbuseCheckDeps = {
    readGate: async () => ({ on: true, attachment: JSON.stringify(CONFIG) }),
    reader: createCrucibleAbuseReader({
      db: h.prisma,
      ch: fakeCh({ failIps: over.failIps }),
    }),
    cursor: { get: async () => cursor, set: async (until) => void (cursor = until) },
    sendReport: async (r) => void reports.push(r),
    moderatorAppUrl: 'https://moderator.example.test',
    now: () => NOW,
    log: (level, name, data) => void logs.push({ level, name, data }),
    ...over,
  };
  return { d, reports, logs };
}

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});

describe('crucible abuse check', () => {
  beforeEach(async () => seed(5));

  it('files the ring once its entries close: one group, its members, a member-ids-only ban link', async () => {
    const { d, reports } = deps();
    const result = await runCrucibleAbuseCheck(d);
    expect(result).toMatchObject({ status: 'ran', checked: 1, degraded: 0 });
    expect(reports).toHaveLength(1);
    const [report] = reports;
    expect(report.requireGroupKey).toBe(true);
    expect(report.findings.map((f) => f.userId).sort()).toEqual([...RING].sort());
    expect(new Set(report.findings.map((f) => f.groupKey))).toEqual(
      new Set([`crucible:${CRUCIBLE}:entry-close`])
    );
    expect(report.findings.every((f) => !f.actioned)).toBe(true);

    const link = new URL(report.findings[0].reason.match(/https:\/\/\S+/)![0]);
    expect(link.pathname).toBe('/retool/bulk-ban');
    expect([...link.searchParams.keys()]).toEqual(['ids']);
    expect(link.searchParams.get('ids')!.split(',').map(Number).sort()).toEqual([...RING].sort());

    const top = report.findings.find((f) => f.userId === RING[0])!.reason;
    expect(top).toContain(`Crucible #${CRUCIBLE}, owner #1, Active, ends 2026-12-08T00:00Z`);
    expect(top).toMatch(/3 entries \(\d+, \d+, \d+\), best rank #1 \(in a prize position\)/);
    expect(top).toContain('votes received 30, votes cast 0');
    expect(report.findings.find((f) => f.userId === RING[1])!.reason).toContain('votes cast 7');
    expect(top).toContain(`shares a registration IP with ${RING.length - 1} other entrants`);
    expect(top).toContain('email domain ring-mail.test');
    expect(top).toContain('1 prior reports');
    expect(top).not.toContain('203.0.113.7');
    expect(report.counters).toMatchObject({
      'wouldFile.youngTopN': 1,
      'wouldFile.burst': 1,
      'wouldFile.entriesPerYoung': 1,
      'wouldFile.cluster': 1,
    });
  });

  it('files nothing for the same ring when its accounts were just past the young window', async () => {
    await seed(CONFIG.youngAccountHours + 1);
    const { d, reports } = deps();
    expect(await runCrucibleAbuseCheck(d)).toMatchObject({
      status: 'ran',
      checked: 1,
      findings: 0,
    });
    expect(reports[0].findings).toEqual([]);
    // The shadow signals that do not read account age still record what they would have filed.
    expect(reports[0].counters).toMatchObject({
      'wouldFile.youngTopN': 0,
      'wouldFile.entriesPerYoung': 0,
      'wouldFile.burst': 1,
      'wouldFile.cluster': 1,
    });
  });

  it('files a crucible again on the next run when the board did not take its report', async () => {
    const { d, reports } = deps();
    const sink = d.sendReport;
    d.sendReport = async () => {
      throw new Error('moderator app unavailable');
    };
    await expect(runCrucibleAbuseCheck(d)).rejects.toThrow('moderator app unavailable');
    d.sendReport = sink;
    d.now = () => new Date(NOW.getTime() + 10 * 60_000);
    expect(await runCrucibleAbuseCheck(d)).toMatchObject({ checked: 1, findings: RING.length });
    expect(reports).toHaveLength(1);
  });

  it('sends one report per crucible, and a retry files only the crucible the board refused', async () => {
    const laterEnd = new Date(END.getTime() + 2 * HOUR);
    await h.pg.query(`INSERT INTO "Crucible" VALUES (702, 2, 'Active', $1, $2, 10, '{"1":100}')`, [
      START,
      laterEnd,
    ]);
    await h.pg.query(
      `INSERT INTO "CrucibleEntry" VALUES (902, 702, $1, 902, 1500, NULL, 5, '2026-12-02T00:00:00Z')`,
      [REGULARS[0]]
    );
    const { d, reports } = deps({ now: () => new Date(laterEnd.getTime()) });
    const sink = d.sendReport;
    d.sendReport = async (r) => {
      if (r.summary?.includes('#702')) throw new Error('moderator app unavailable');
      return sink(r);
    };
    await expect(runCrucibleAbuseCheck(d)).rejects.toThrow('moderator app unavailable');
    d.sendReport = sink;
    await runCrucibleAbuseCheck(d);
    expect(reports.map((r) => r.summary?.match(/#(\d+)/)?.[1])).toEqual([String(CRUCIBLE), '702']);
    expect(new Set(reports[0].findings.map((f) => f.groupKey))).toEqual(
      new Set([`crucible:${CRUCIBLE}:entry-close`])
    );
    expect(reports[1].findings).toEqual([]);
  });

  it('retries a crucible that closed at the same instant as one already sent', async () => {
    await h.pg.query(`INSERT INTO "Crucible" VALUES (701, 2, 'Active', $1, $2, 10, '{"1":100}')`, [
      START,
      END,
    ]);
    await h.pg.query(
      `INSERT INTO "CrucibleEntry" VALUES (900, 701, $1, 900, 1500, NULL, 5, '2026-12-02T00:00:00Z')`,
      [REGULARS[0]]
    );
    const { d, reports } = deps();
    const sink = d.sendReport;
    d.sendReport = async (r) => {
      if (r.summary?.includes('#701')) throw new Error('moderator app unavailable');
      return sink(r);
    };
    await expect(runCrucibleAbuseCheck(d)).rejects.toThrow('moderator app unavailable');
    d.sendReport = sink;
    d.now = () => new Date(NOW.getTime() + 10 * 60_000);
    await runCrucibleAbuseCheck(d);
    expect(reports.some((r) => r.summary?.includes('#701'))).toBe(true);
  });

  it('checks a crucible once: the next run does not file it again', async () => {
    const { d, reports } = deps();
    await runCrucibleAbuseCheck(d);
    d.now = () => new Date(NOW.getTime() + 10 * 60_000);
    expect(await runCrucibleAbuseCheck(d)).toMatchObject({ status: 'ran', checked: 0 });
    expect(reports).toHaveLength(1);
  });

  it('leaves a crucible whose entries have not closed yet', async () => {
    const { d, reports } = deps({ now: () => new Date(CLOSE.getTime() - HOUR) });
    expect(await runCrucibleAbuseCheck(d)).toMatchObject({ status: 'ran', checked: 0 });
    expect(reports).toEqual([]);
  });

  it('alerts when the IP source fails, and still files saying the IP half is missing', async () => {
    const { d, reports, logs } = deps({ failIps: true });
    expect(await runCrucibleAbuseCheck(d)).toMatchObject({ degraded: 1 });
    expect(logs).toContainEqual(
      expect.objectContaining({ level: 'error', name: 'crucible-abuse-check-degraded' })
    );
    expect(reports[0].findings).toHaveLength(RING.length);
    expect(reports[0].findings[0].reason).toContain('unknown (IP source missing)');
  });

  it('does nothing while the flag is off, and nothing on an attachment that does not parse', async () => {
    const off = deps({ readGate: async () => ({ on: false, attachment: JSON.stringify(CONFIG) }) });
    expect(await runCrucibleAbuseCheck(off.d)).toEqual({ status: 'off' });
    const bad = deps({ readGate: async () => ({ on: true, attachment: '{"topN": 8}' }) });
    expect(await runCrucibleAbuseCheck(bad.d)).toMatchObject({ status: 'not-configured' });
    expect(bad.logs[0]).toMatchObject({
      level: 'error',
      name: 'crucible-abuse-check-not-configured',
    });
    expect([...off.reports, ...bad.reports]).toEqual([]);
  });
});
