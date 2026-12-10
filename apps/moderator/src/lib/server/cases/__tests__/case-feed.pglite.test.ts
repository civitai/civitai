import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { executableSchemaSql } from '../../__tests__/abuse-detection-pglite.harness';
import type { CasesDb } from '../cases.db';
import { caseFeed, serveCaseFeed, type FeedInput } from '../case-feed';
import { createIntakeRateLimit } from '../intake-rate-limit';
import { casesPglite } from './cases-pglite.harness';

const DDL = executableSchemaSql(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../../../cases/schema.sql'),
    'utf8'
  )
);

const REOPEN_REASON = 'canary-reopen-reason-7f2c';
const CLAIMANT_EMAIL = 'canary-claimant@example.com';
const SHARED_US = '2026-11-20T10:00:00.123456Z';

let pg: PGlite;
let db: CasesDb;

beforeEach(async () => {
  ({ pg, db } = await casesPglite());
  // The PII lockdown passes only once the read-only role exists and the schema has shut it out.
  await pg.exec('CREATE ROLE internal_tools_ro');
  await pg.exec(DDL);
});

const ref = (i: number) => `TD-26-${String(i).padStart(6, '0')}`;

async function insertCase(i: number, updatedAt: string, extra: Record<string, unknown> = {}) {
  const cols = {
    public_ref: ref(i),
    process_key: 'dmca-notice',
    state: 'received',
    source: 'form',
    received_at: '2026-11-19T00:00:00Z',
    updated_at: updatedAt,
    submitter: JSON.stringify({ email: CLAIMANT_EMAIL }),
    ...extra,
  };
  const names = Object.keys(cols);
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO case_record (${names.join(', ')}) VALUES (${names.map((_, n) => `$${n + 1}`)})
     RETURNING id`,
    Object.values(cols)
  );
  return Number(rows[0].id);
}

const serve = (input: Partial<FeedInput>) =>
  serveCaseFeed({ limit: 100, ...input }, { db, rateLimit: () => undefined, log: () => undefined });
const refs = async (input: Partial<FeedInput>) =>
  (await (await serve(input)).json()).items.map((r: { public_ref: string }) => r.public_ref);

describe('the case feed', () => {
  it("returns the view's columns without ids, plus decision, and nothing else", async () => {
    const id = await insertCase(1, '2026-11-20T10:00:00Z', {
      decision: 'removed',
      decided_at: '2026-11-20T09:00:00Z',
      details: JSON.stringify({ note: 'internal' }),
    });
    await pg.query(
      `INSERT INTO case_target (case_id, url, entity_type, entity_id, uploader_user_id, p_hash)
       VALUES ($1, 'https://civitai.com/images/7', 'Image', 7, 990000001, 'phash')`,
      [id]
    );
    await pg.query(
      `INSERT INTO case_party (case_id, role, address_hash) VALUES ($1, 'claimant', 'h')`,
      [id]
    );
    // What a moderator reopen leaves: the reason lives only in the event.
    await pg.query(
      `INSERT INTO case_event (case_id, actor_id, type, data) VALUES ($1, 7, 'undecided', $2)`,
      [id, JSON.stringify({ reason: REOPEN_REASON })]
    );

    const feed = await (await serve({})).json();
    const one = await (await serve({ ref: ref(1) })).json();

    const caseKeys = [
      'public_ref',
      'process_key',
      'state',
      'is_test',
      'source',
      'imported',
      'minor_flag',
      'received_at',
      'warn_at',
      'due_at',
      'decided_at',
      'restore_earliest_at',
      'restore_latest_at',
      'updated_at',
      'decision',
    ].sort();
    expect(Object.keys(feed.items[0]).sort()).toEqual(caseKeys);
    expect(feed.items[0]).toMatchObject({ decision: 'removed' });
    expect(Object.keys(one).sort()).toEqual([...caseKeys, 'targets'].sort());
    expect(one.targets).toEqual([
      {
        entity_type: 'Image',
        entity_id: 7,
        state: 'Pending',
        acted_at: null,
      },
    ]);

    for (const body of [JSON.stringify(feed), JSON.stringify(one)]) {
      expect(body).not.toContain(REOPEN_REASON);
      expect(body).not.toContain(CLAIMANT_EMAIL);
      expect(body).not.toContain('990000001');
      expect(body).not.toContain('internal');
    }
  });

  it('pages 250 cases that share one microsecond, each exactly once', async () => {
    for (let i = 1; i <= 250; i++) await insertCase(i, SHARED_US);
    const page = async (cursor?: { since: string; after: string }) =>
      caseFeed(
        { since: cursor?.since ?? '2026-11-20T00:00:00Z', after: cursor?.after, limit: 100 },
        db
      );

    const seen: string[] = [];
    let cursor: { since: string; after: string } | undefined;
    // Capped, so a cursor that never advances fails here instead of hanging.
    for (let pages = 0; pages < 5; pages++) {
      const p = await page(cursor);
      seen.push(...p.items.map((r) => r.public_ref));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
    expect(seen[0]).toBe(ref(1));

    // Control: the same cursor cut to milliseconds repeats the first page forever.
    const first = await page();
    const msCursor = { ...first.nextCursor!, since: first.nextCursor!.since.slice(0, 23) + 'Z' };
    expect(first.nextCursor!.since).toBe(SHARED_US);
    expect((await page(msCursor)).items[0].public_ref).toBe(ref(1));
  });

  it("shows an imported case's free text and target links to no one", async () => {
    const CANARY = 'canary-7f3a';
    const id = await insertCase(1, '2026-11-20T10:00:00Z', {
      source: 'import',
      import_batch_id: 'batch-1',
      process_key: `${CANARY}-process`,
      state: `Awaiting proof from ${CANARY}`,
    });
    await pg.query(
      `INSERT INTO case_target (case_id, url, entity_type, entity_id) VALUES
         ($1, $2, '${CANARY}-type', 9), ($1, 'https://civitai.com/images/8', 'image', 8)`,
      [id, `https://portfolio.example/${CANARY}`]
    );
    const feed = await (await serve({})).json();
    const one = await (await serve({ ref: ref(1) })).json();
    expect(feed.items[0]).toMatchObject({ process_key: 'import', state: 'Imported' });
    expect(one.targets).toMatchObject([
      { entity_type: null, entity_id: null },
      { entity_type: 'Image', entity_id: 8 },
    ]);
    expect(await refs({ state: `Awaiting proof from ${CANARY}` })).toEqual([]);
    for (const body of [JSON.stringify(feed), JSON.stringify(one)])
      expect(body).not.toContain(CANARY);
  });

  it('filters to undecided cases and to a state', async () => {
    await insertCase(1, '2026-11-20T10:00:00Z', { decided_at: '2026-11-20T09:00:00Z' });
    await insertCase(2, '2026-11-20T10:00:01Z');
    await insertCase(3, '2026-11-20T10:00:02Z', { state: 'withdrawn' });
    expect(await refs({ undecided: true })).toEqual([ref(2), ref(3)]);
    expect(await refs({ state: 'withdrawn' })).toEqual([ref(3)]);
  });

  it('answers 404 for an unknown ref, and every answer is no-store', async () => {
    const res = await serve({ ref: ref(9) });
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 503 while the PII lockdown is open', async () => {
    ({ pg, db } = await casesPglite());
    await insertCase(1, '2026-11-20T10:00:00Z');
    const res = await serve({});
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain(ref(1));
  });

  it('answers 429 past the per-credential limit', async () => {
    const rateLimit = createIntakeRateLimit({ limit: 2, windowMs: 60_000 });
    const call = () => serveCaseFeed({ limit: 1 }, { db, rateLimit, log: () => undefined });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    const res = await call();
    expect(res.status).toBe(429);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
