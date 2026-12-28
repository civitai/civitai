import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import {
  MAX_FINDINGS_PER_REPORT,
  MAX_REASON_LENGTH,
  abuseReportInput,
  type AbuseReportInput,
} from '@civitai/moderation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshDb, pgliteKysely } from './abuse-detection-pglite.harness';

/**
 * A full abuse report has to get through the moderator app's body limit and into the database.
 * The limit is adapter-node's BODY_SIZE_LIMIT, set in the app's Dockerfile; a body over it is
 * refused before any handler runs.
 */

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../moderator-db', () => ({
  getModeratorDb: () => {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return Object.assign(dbHandle.current as object, { withTables: () => dbHandle.current });
  },
}));

const service = await import('../abuse-detection.service');

const DOCKERFILE = join(dirname(fileURLToPath(import.meta.url)), '../../../../Dockerfile');

/** The limit the built image runs with, read the way adapter-node reads it (default 512K). */
function bodySizeLimitBytes(): number {
  const match = readFileSync(DOCKERFILE, 'utf8').match(/^ENV BODY_SIZE_LIMIT=(\S+)$/m);
  const value = match?.[1] ?? '512K';
  const multiplier = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[value.slice(-1).toUpperCase()];
  return multiplier ? Number(value.slice(0, -1)) * multiplier : Number(value);
}

/** A report at every length bound the schema sets, built from `char`. */
function maximalReport(char: string): AbuseReportInput {
  return {
    detector: char.repeat(64),
    startedAt: '2026-12-14T07:30:00Z',
    finishedAt: '2026-12-14T07:31:00Z',
    summary: char.repeat(2_000),
    counters: { buyers_filed: MAX_FINDINGS_PER_REPORT },
    findings: Array.from({ length: MAX_FINDINGS_PER_REPORT }, (_, i) => ({
      userId: 2_000_000_000 + i,
      confidence: 0.123456789,
      reason: char.repeat(MAX_REASON_LENGTH),
      actioned: true,
      action: char.repeat(64),
      groupKey: char.repeat(200),
    })),
  };
}

describe('the moderator app body limit', () => {
  // A control character is the costliest thing JSON can carry: six bytes (`\u0001`) per character.
  it('fits a 1,000-finding report at every schema bound, at the worst JSON escaping', () => {
    const report = maximalReport('\u0001');
    expect(abuseReportInput.safeParse(report).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(bodySizeLimitBytes());
  });
});

describe('recordAbuseRun with a full report', () => {
  let db: PGlite;

  beforeEach(async () => {
    db = await freshDb();
    dbHandle.current = pgliteKysely(db);
  });

  afterEach(async () => {
    dbHandle.current = null;
    await db.close();
  });

  it('stores all 1,000 findings', async () => {
    await service.recordAbuseRun(abuseReportInput.parse(maximalReport('x')));
    const { rows } = await db.query<{ n: number; longest: number }>(
      'SELECT count(*)::int AS n, max(length(reason))::int AS longest FROM abuse_detection_finding'
    );
    expect(rows[0]).toEqual({ n: MAX_FINDINGS_PER_REPORT, longest: MAX_REASON_LENGTH });
  });
});
