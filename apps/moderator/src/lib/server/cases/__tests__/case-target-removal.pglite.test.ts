import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Kysely } from 'kysely';
import type { PGlite } from '@electric-sql/pglite';
import type { DB } from '@civitai/db-schema/kysely';
import type { CasesDb } from '../cases.db';
import { casesPglite } from './cases-pglite.harness';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';

const { mainHandle } = vi.hoisted(() => ({ mainHandle: { current: null as unknown } }));
vi.mock('../../db', () => ({
  get dbRead() {
    return mainHandle.current;
  },
  get dbWrite() {
    return mainHandle.current;
  },
}));
vi.mock('../../clickhouse', () => ({ getClickhouse: () => ({}) }));

const { recordTargetRemoval, clearTargetRemoval } = await import('../case-target-removal');
const { readTargetLive, peekPendingTargets } = await import('../case-target-live');
const { recordVerdict, loadTargetVerdicts } = await import('../case-verdict');
const { verdictTargetViews } = await import('../case-verdict-view');
const { caseFeed } = await import('../case-feed');
const { loadCaseDetail } = await import('../case-detail');
const { recordValidity, clearValidity } = await import('../case-decide');

const MOD = 42;
const RECEIVED = '2026-12-01T00:00:00Z';

let pg: PGlite;
let db: CasesDb;
let main: PGlite;

beforeEach(async () => {
  ({ pg, db } = await casesPglite());
  main = await freshPglite();
  await main.exec(`
    CREATE TABLE "Model" (id integer PRIMARY KEY, name text NOT NULL DEFAULT 'm', status text NOT NULL,
      mode text, minor boolean NOT NULL DEFAULT false, "sfwOnly" boolean NOT NULL DEFAULT false,
      poi boolean NOT NULL DEFAULT false, nsfw boolean NOT NULL DEFAULT false, "deletedAt" timestamptz,
      meta jsonb);
    CREATE TABLE "ModelVersion" (id integer PRIMARY KEY, "modelId" integer NOT NULL, index integer,
      name text NOT NULL DEFAULT 'v', "baseModel" text NOT NULL DEFAULT 'SDXL', "baseModelType" text,
      status text NOT NULL, availability text NOT NULL DEFAULT 'Public', "nsfwLevel" integer NOT NULL DEFAULT 0,
      "createdAt" timestamptz NOT NULL DEFAULT now(), "publishedAt" timestamptz, "trainingStatus" text,
      "usageControl" text NOT NULL DEFAULT 'Download', "earlyAccessTimeFrame" integer NOT NULL DEFAULT 0,
      "requireAuth" boolean NOT NULL DEFAULT false, "generatorLoaded" boolean NOT NULL DEFAULT false,
      flags integer NOT NULL DEFAULT 0, "uploadType" text NOT NULL DEFAULT 'Created', meta jsonb);
    CREATE TABLE "ModelFile" ("modelVersionId" integer, "replacedAt" timestamptz,
      type text NOT NULL DEFAULT 'Model', "pickleScanResult" text, "virusScanResult" text);
    CREATE TABLE "Post" (id integer PRIMARY KEY, "modelVersionId" integer);
    CREATE TABLE "ImageResourceNew" ("imageId" integer, "modelVersionId" integer);
    CREATE TABLE "Image" (id integer PRIMARY KEY, url text NOT NULL DEFAULT 'x', "postId" integer,
      ingestion text NOT NULL DEFAULT 'Scanned', type text NOT NULL DEFAULT 'image', "blockedFor" text);
    INSERT INTO "Model" (id, status, meta) VALUES
      (10, 'Published', '{}'),
      (11, 'UnpublishedViolation', '{"unpublishedAt":"2026-12-05T10:00:00.000Z"}'),
      (12, 'Published', '{}'),
      (13, 'Published', '{"takenDownAt":"2026-12-07T09:00:00.000Z","unpublishedAt":"2026-12-05T10:00:00.000Z"}'),
      (14, 'Unpublished', '{"unpublishedAt":"2026-12-05T10:00:00.000Z"}'),
      (15, 'Draft', '{}'),
      (16, 'Scheduled', '{}'),
      (17, 'Published', '{}');
    UPDATE "Model" SET mode = 'TakenDown' WHERE id = 13;
    UPDATE "Model" SET "deletedAt" = now() WHERE id = 17;
    INSERT INTO "ModelVersion" (id, "modelId", status, meta) VALUES
      (120, 12, 'UnpublishedViolation', '{"unpublishedAt":"2026-12-06T11:22:33.000Z"}'),
      (121, 12, 'Published', '{}'),
      (122, 12, 'Unpublished', '{"unpublishedAt":"2026-12-06T11:22:33.000Z"}');
    INSERT INTO "Image" (id, ingestion, "blockedFor")
      VALUES (7, 'Scanned', NULL), (8, 'Blocked', 'Moderated'), (9, 'Blocked', 'AiNotVerified');
  `);
  mainHandle.current = new Kysely<DB>({ dialect: pgliteDialect(main) });
});

async function seedCase(
  targets: { type: string | null; id: number | null; url?: string }[],
  { processKey = 'dmca-notice', validAt = null as string | null } = {}
) {
  const ref = `TD-26-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const c = await pg.query<{ id: number }>(
    `INSERT INTO case_record (public_ref, process_key, state, source, received_at, valid_at, updated_at)
     VALUES ($1, $2, 'received', 'form', $3, $4, '2026-12-01T00:00:00Z') RETURNING id`,
    [ref, processKey, RECEIVED, validAt]
  );
  const ids: number[] = [];
  for (const t of targets) {
    const r = await pg.query<{ id: number }>(
      `INSERT INTO case_target (case_id, url, entity_type, entity_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [c.rows[0].id, t.url ?? `https://civitai.com/x/${t.id}`, t.type, t.id]
    );
    ids.push(Number(r.rows[0].id));
  }
  return { ref, ids };
}

const AT = '2026-12-10T15:32:00Z';
const removal = (
  over: Partial<{ seen: string; actedAt: string; note: string; beforeValidReason: string }> = {}
) => ({
  seen: 'Pending',
  actedAt: AT,
  note: 'Unpublished in the mod tools.',
  ...over,
});
const deps = {
  actorId: MOD,
  readLive: (t: Parameters<typeof readTargetLive>[0]) => readTargetLive(t),
  get db() {
    return db;
  },
};
const target = async (id: number) =>
  (
    await pg.query<{ state: string; acted_at: Date | null; acted_by_id: number | null }>(
      'SELECT state, acted_at, acted_by_id FROM case_target WHERE id = $1',
      [id]
    )
  ).rows[0];
const eventsOf = async (id: number) =>
  (
    await pg.query<{ type: string; data: Record<string, unknown> }>(
      'SELECT type, data FROM case_event WHERE case_target_id = $1 ORDER BY id',
      [id]
    )
  ).rows;
const refused = (p: Promise<unknown>, status: number, text?: RegExp) =>
  expect(p).rejects.toMatchObject({
    status,
    ...(text ? { message: expect.stringMatching(text) } : {}),
  });

describe('recording a removal', () => {
  it('moves Pending to Removed, records who and when, and puts the case back on the feed', async () => {
    const { ref, ids } = await seedCase([{ type: 'Model', id: 11 }]);
    const before = await caseFeed({ since: '2026-12-02T00:00:00Z', limit: 10 }, db);
    expect(before.items.map((r) => r.public_ref)).not.toContain(ref);

    const out = await recordTargetRemoval(ref, ids[0], removal(), deps);

    expect(out.confirmedBy).toBe('live-read');
    const t = await target(ids[0]);
    expect(t.state).toBe('Removed');
    expect(new Date(t.acted_at!).toISOString()).toBe('2026-12-10T15:32:00.000Z');
    expect(t.acted_by_id).toBe(MOD);
    const after = await caseFeed({ since: '2026-12-02T00:00:00Z', limit: 10 }, db);
    expect(after.items.map((r) => r.public_ref)).toContain(ref);
    expect(await eventsOf(ids[0])).toEqual([
      {
        type: 'target_removed',
        data: {
          actedAt: '2026-12-10T15:32:00.000Z',
          confirmedBy: 'live-read',
          note: 'Unpublished in the mod tools.',
          beforeValidReason: null,
        },
      },
    ]);
  });

  it('accepts the minute form and an explicit offset as the same instant', async () => {
    const { ref, ids } = await seedCase([
      { type: 'Model', id: 11 },
      { type: 'Model', id: 11 },
    ]);
    await recordTargetRemoval(ref, ids[0], removal({ actedAt: '2026-12-10T15:32Z' }), deps);
    await recordTargetRemoval(ref, ids[1], removal({ actedAt: '2026-12-10T08:32:00-07:00' }), deps);
    for (const id of ids)
      expect(new Date((await target(id)).acted_at!).toISOString()).toBe('2026-12-10T15:32:00.000Z');
  });

  it('refuses a naive time, a future time and one before the case was received', async () => {
    const { ref, ids } = await seedCase([{ type: 'Model', id: 11 }]);
    await refused(
      recordTargetRemoval(ref, ids[0], removal({ actedAt: '2026-12-10T15:32:00' }), deps),
      400,
      /UTC/
    );
    const future = new Date(Date.now() + 10 * 60_000).toISOString();
    await refused(
      recordTargetRemoval(ref, ids[0], removal({ actedAt: future }), deps),
      400,
      /future/
    );
    await refused(
      recordTargetRemoval(ref, ids[0], removal({ actedAt: '2026-11-30T23:59:00Z' }), deps),
      400,
      /before the case was received/
    );
    expect((await target(ids[0])).state).toBe('Pending');
  });

  it('refuses a second record, a stale page and a note left empty', async () => {
    const { ref, ids } = await seedCase([{ type: 'Model', id: 11 }]);
    await refused(recordTargetRemoval(ref, ids[0], removal({ note: '  ' }), deps), 400);
    await recordTargetRemoval(ref, ids[0], removal(), deps);
    await refused(recordTargetRemoval(ref, ids[0], removal(), deps), 409, /Removed now/);
    await refused(
      recordTargetRemoval(ref, ids[0], removal({ seen: 'Removed' }), deps),
      409,
      /only Pending/
    );
  });

  it('refuses a time before the validity ruling unless a reason is given', async () => {
    const { ref, ids } = await seedCase([{ type: 'Model', id: 11 }], {
      validAt: '2026-12-11T00:00:00Z',
    });
    await refused(recordTargetRemoval(ref, ids[0], removal(), deps), 400, /validity ruling/);
    await recordTargetRemoval(
      ref,
      ids[0],
      removal({ beforeValidReason: 'Removed on sight.' }),
      deps
    );
    expect((await eventsOf(ids[0]))[0].data.beforeValidReason).toBe('Removed on sight.');
  });

  it('refuses a live model, a pinned version still published, and a live image', async () => {
    const { ref, ids } = await seedCase([
      { type: 'Model', id: 10 },
      { type: 'Model', id: 12, url: 'https://civitai.com/models/12?modelVersionId=121' },
      // A pin naming another model's version says nothing about this model.
      { type: 'Model', id: 10, url: 'https://civitai.com/models/10?modelVersionId=120' },
      { type: 'Image', id: 7 },
    ]);
    for (const id of ids)
      await refused(recordTargetRemoval(ref, id, removal(), deps), 409, /still live/);
  });

  // An owner can undo their own unpublish, draft or schedule, so those don't count as down (#12839).
  it("refuses an owner's own unpublish, a draft, a scheduled model and an owner-unpublished pinned version", async () => {
    const { ref, ids } = await seedCase([
      { type: 'Model', id: 14 },
      { type: 'Model', id: 12, url: 'https://civitai.com/models/12?modelVersionId=122' },
      { type: 'Model', id: 15 },
      { type: 'Model', id: 16 },
    ]);
    await refused(
      recordTargetRemoval(ref, ids[0], removal(), deps),
      409,
      /without a violation reason/
    );
    await refused(
      recordTargetRemoval(ref, ids[1], removal(), deps),
      409,
      /without a violation reason/
    );
    await refused(recordTargetRemoval(ref, ids[2], removal(), deps), 409, /Draft, so its owner/);
    await refused(
      recordTargetRemoval(ref, ids[3], removal(), deps),
      409,
      /Scheduled, so its owner/
    );
    for (const id of ids) expect((await target(id)).state).toBe('Pending');
  });

  it('passes a published model whose pinned version a moderator unpublished, offering the version time', async () => {
    const { ref, ids } = await seedCase([
      { type: 'Model', id: 12, url: 'https://civitai.com/models/12/name?modelVersionId=120' },
    ]);
    expect(await peekPendingTargets(ref, { db })).toEqual({
      [ids[0]]: {
        kind: 'down',
        removedAt: '2026-12-06T11:22:33.000Z',
        source: 'version unpublish',
      },
    });
    await recordTargetRemoval(ref, ids[0], removal(), deps);
    expect((await target(ids[0])).state).toBe('Removed');
  });

  it('offers the model unpublish time, and reads a Blocked or missing image as down', async () => {
    expect(
      await readTargetLive({
        url: 'https://civitai.com/models/11',
        entity_type: 'Model',
        entity_id: 11,
      })
    ).toEqual({
      kind: 'down',
      removedAt: '2026-12-05T10:00:00.000Z',
      source: 'model unpublish',
    });
    expect(await readTargetLive({ url: 'u', entity_type: 'Model', entity_id: 13 })).toEqual({
      kind: 'down',
      removedAt: '2026-12-07T09:00:00.000Z',
      source: 'model takedown',
    });
    expect((await readTargetLive({ url: 'u', entity_type: 'Model', entity_id: 17 })).kind).toBe(
      'down'
    );
    expect((await readTargetLive({ url: 'u', entity_type: 'Image', entity_id: 8 })).kind).toBe(
      'down'
    );
    expect((await readTargetLive({ url: 'u', entity_type: 'image', entity_id: 99 })).kind).toBe(
      'down'
    );
    expect(await readTargetLive({ url: 'u', entity_type: 'Image', entity_id: 9 })).toEqual({
      kind: 'up',
      ownerStatus: 'AiNotVerified',
    });
  });

  it('fails closed with 503 when the site cannot be read', async () => {
    const { ref, ids } = await seedCase([{ type: 'Model', id: 11 }]);
    await refused(
      recordTargetRemoval(ref, ids[0], removal(), {
        ...deps,
        readLive: () => Promise.reject(new Error('replica down')),
      }),
      503
    );
    expect((await target(ids[0])).state).toBe('Pending');
  });

  it('takes a Post or a bare url on the note alone, and says so', async () => {
    const { ref, ids } = await seedCase([
      { type: 'Post', id: 5 },
      { type: null, id: null, url: 'https://elsewhere.example/a' },
    ]);
    for (const id of ids) {
      expect((await recordTargetRemoval(ref, id, removal(), deps)).confirmedBy).toBe('note');
      expect((await eventsOf(id))[0].data.confirmedBy).toBe('note');
    }
  });

  it('refuses a case that is not a takedown', async () => {
    const { ref, ids } = await seedCase([{ type: 'Model', id: 11 }], {
      processKey: 'dmca-counter-notice',
    });
    await refused(recordTargetRemoval(ref, ids[0], removal(), deps), 409);
  });

  it('shows every reader the entered time and that it was backdated, but the note only with pii', async () => {
    const { ref, ids } = await seedCase([{ type: 'Model', id: 11 }]);
    await recordTargetRemoval(ref, ids[0], removal(), deps);
    const detail = await loadCaseDetail(ref, { pii: false, actorId: MOD, via: 'page', db });
    const row = detail!.timeline.find((e) => e.type === 'target_removed')!;
    expect(row).toMatchObject({ enteredAt: '2026-12-10T15:32:00.000Z', backdated: true });
    expect(row).not.toHaveProperty('data');
  });
});

describe('clearing a removal', () => {
  it('puts the target back to Pending, keeps what was cleared, and reopens it to a verdict', async () => {
    const { ref, ids } = await seedCase([{ type: 'Image', id: 8 }]);
    await recordTargetRemoval(ref, ids[0], removal(), deps);
    const verdict = () =>
      recordVerdict(
        ref,
        ids[0],
        { verdict: 'style_only', reason: 'style-only', note: null },
        { actorId: MOD, origin: 'o', db, mainDb: mainHandle.current as Kysely<DB> }
      );
    await refused(verdict(), 409, /Removed; a verdict no longer applies/);
    await pg.query(`UPDATE case_record SET updated_at = '2026-12-01T00:00:00Z'`);

    await refused(clearTargetRemoval(ref, ids[0], { reason: ' ' }, deps), 400);
    await clearTargetRemoval(ref, ids[0], { reason: 'Wrong target.' }, deps);

    expect(await target(ids[0])).toEqual({ state: 'Pending', acted_at: null, acted_by_id: null });
    const feed = await caseFeed({ since: '2026-12-02T00:00:00Z', limit: 10 }, db);
    expect(feed.items.map((r) => r.public_ref)).toContain(ref);
    expect((await eventsOf(ids[0])).at(-1)).toEqual({
      type: 'target_removal_cleared',
      data: { reason: 'Wrong target.', was: { actedAt: '2026-12-10T15:32:00.000Z', actedBy: MOD } },
    });
    const detail = await loadCaseDetail(ref, { pii: false, actorId: MOD, via: 'page', db });
    expect(detail!.timeline.find((e) => e.type === 'target_removal_cleared')).toMatchObject({
      clearedAt: '2026-12-10T15:32:00.000Z',
    });
    await refused(clearTargetRemoval(ref, ids[0], { reason: 'again' }, deps), 409);
    await expect(verdict()).resolves.toMatchObject({ eventId: expect.any(Number) });
  });
});

describe('recording and clearing Valid', () => {
  const RULING = 'Legal ruling mail 2026-12-09-101500-0a1b2c3d.';
  const valid = (over: Partial<{ validAt: string; note: string }> = {}) => ({
    validAt: '2026-12-09T10:15:00Z',
    note: RULING,
    ...over,
  });
  const caseRow = async (ref: string) =>
    (
      await pg.query<{ valid_at: Date | null; due_at: Date | null; warn_at: Date | null }>(
        'SELECT valid_at, due_at, warn_at FROM case_record WHERE public_ref = $1',
        [ref]
      )
    ).rows[0];

  it('records the ruling time once, leaves the deadlines alone, and shows every reader it was backdated', async () => {
    const { ref } = await seedCase([{ type: 'Model', id: 11 }]);
    await pg.query(
      `UPDATE case_record SET due_at = '2026-12-03T00:00:00Z', warn_at = '2026-12-02T12:00:00Z'`
    );
    const before = await caseRow(ref);

    await recordValidity(ref, valid({ validAt: '2026-12-09T03:15:00-07:00' }), deps);

    const after = await caseRow(ref);
    expect(new Date(after.valid_at!).toISOString()).toBe('2026-12-09T10:15:00.000Z');
    expect([after.due_at, after.warn_at]).toEqual([before.due_at, before.warn_at]);
    const feed = await caseFeed({ since: '2026-12-02T00:00:00Z', limit: 10 }, db);
    expect(feed.items.map((r) => r.public_ref)).toContain(ref);
    const detail = await loadCaseDetail(ref, { pii: false, actorId: MOD, via: 'page', db });
    expect(detail!.validAt).toBe('2026-12-09T10:15:00.000Z');
    const row = detail!.timeline.find((e) => e.type === 'valid_set')!;
    expect(row).toMatchObject({
      actorId: MOD,
      enteredAt: '2026-12-09T10:15:00.000Z',
      backdated: true,
    });
    expect(row).not.toHaveProperty('data');
    const withPii = await loadCaseDetail(ref, { pii: true, actorId: MOD, via: 'page', db });
    expect(withPii!.timeline.find((e) => e.type === 'valid_set')).toMatchObject({
      data: { validAt: '2026-12-09T10:15:00.000Z', note: RULING },
    });

    await refused(recordValidity(ref, valid(), deps), 409, /already recorded/);
  });

  it('refuses a note naming no ruling, a naive, future or pre-receipt time, and a case that is not a takedown', async () => {
    const { ref } = await seedCase([{ type: 'Model', id: 11 }]);
    await refused(recordValidity(ref, valid({ note: 'Legal said yes.' }), deps), 400, /ruling/);
    await refused(recordValidity(ref, valid({ validAt: '2026-12-09T10:15:00' }), deps), 400, /UTC/);
    const future = new Date(Date.now() + 10 * 60_000).toISOString();
    await refused(recordValidity(ref, valid({ validAt: future }), deps), 400, /future/);
    await refused(
      recordValidity(ref, valid({ validAt: '2026-11-30T23:59:00Z' }), deps),
      400,
      /before the case was received/
    );
    expect((await caseRow(ref)).valid_at).toBeNull();
    const other = await seedCase([], { processKey: 'dmca-counter-notice' });
    await refused(recordValidity(other.ref, valid(), deps), 409, /ask for an item to come down/);
  });

  it('refuses a ruling later than a removal already recorded, which never gave its reason', async () => {
    const { ref, ids } = await seedCase([{ type: 'Model', id: 11 }]);
    await recordTargetRemoval(ref, ids[0], removal(), deps);
    await refused(
      recordValidity(ref, valid({ validAt: '2026-12-11T00:00:00Z' }), deps),
      409,
      /before this ruling/
    );
    await recordValidity(ref, valid(), deps);

    // A removal that gave its before-Valid reason doesn't block re-entering a mistyped Valid.
    const second = await seedCase([{ type: 'Model', id: 11 }], { validAt: '2026-12-11T00:00:00Z' });
    await recordTargetRemoval(
      second.ref,
      second.ids[0],
      removal({ beforeValidReason: 'Removed on sight.' }),
      deps
    );
    await clearValidity(second.ref, { reason: 'Typed the 11th, the ruling says the 12th.' }, deps);
    await expect(
      recordValidity(second.ref, valid({ validAt: '2026-12-12T00:00:00Z' }), deps)
    ).resolves.toMatchObject({ eventId: expect.any(Number) });
  });

  it('clears Valid with a reason, keeps what was cleared and who had entered it, then takes a new entry', async () => {
    const { ref } = await seedCase([{ type: 'Model', id: 11 }]);
    await refused(clearValidity(ref, { reason: 'typo' }, deps), 409, /not recorded/);
    await recordValidity(ref, valid({ validAt: '2026-12-09T11:15:00Z' }), deps);
    await refused(clearValidity(ref, { reason: ' ' }, deps), 400);

    await clearValidity(
      ref,
      { reason: 'Typed 11:15, the ruling says 10:15.' },
      {
        ...deps,
        actorId: MOD + 1,
      }
    );

    expect((await caseRow(ref)).valid_at).toBeNull();
    const detail = await loadCaseDetail(ref, { pii: true, actorId: MOD, via: 'page', db });
    expect(detail!.timeline.find((e) => e.type === 'valid_cleared')).toMatchObject({
      actorId: MOD + 1,
      clearedAt: '2026-12-09T11:15:00.000Z',
      clearedEntryBy: MOD,
      data: {
        reason: 'Typed 11:15, the ruling says 10:15.',
        was: { validAt: '2026-12-09T11:15:00.000Z', setBy: MOD },
      },
    });
    await recordValidity(ref, valid({ note: 'Re-entered from hub:decision:abc-123' }), deps);
    expect(new Date((await caseRow(ref)).valid_at!).toISOString()).toBe('2026-12-09T10:15:00.000Z');
  });
});

describe('intimate-image and likeness cases', () => {
  it.each(['intimate-image-removal', 'likeness-claim'])(
    'record a removal and Valid on %s, but take no copy verdict',
    async (processKey) => {
      const { ref, ids } = await seedCase([{ type: 'Image', id: 8 }], { processKey });
      await recordValidity(
        ref,
        { validAt: '2026-12-09T10:15:00Z', note: 'Legal ruling mail 2026-12-09-101500-0a1b2c3d.' },
        deps
      );
      await recordTargetRemoval(ref, ids[0], removal(), deps);
      expect((await target(ids[0])).state).toBe('Removed');
      await clearTargetRemoval(ref, ids[0], { reason: 'Wrong target.' }, deps);
      await clearValidity(ref, { reason: 'Ruling withdrawn.' }, deps);
      expect((await target(ids[0])).state).toBe('Pending');

      const view = await loadTargetVerdicts(ref, { pii: false, db });
      expect(view).toMatchObject({ removals: true, copyVerdicts: false, claimedWork: null });
      if (!view.removals) throw new Error('expected a removal case');
      const scanned = [{ id: 1, state: 'Pending', url: null, entityType: 'Image', entityId: 7 }];
      const opts = {
        mainDb: mainHandle.current as Kysely<DB>,
        withheldIds: async () => new Set<number>(),
      };
      expect((await verdictTargetViews(scanned, view, opts))[1]).toMatchObject({
        media: null,
        open: false,
      });
      expect(
        (await verdictTargetViews(scanned, { ...view, copyVerdicts: true }, opts))[1].media
      ).not.toBeNull();
      await refused(
        recordVerdict(
          ref,
          ids[0],
          { verdict: 'style_only', reason: 'style-only', note: null },
          { actorId: MOD, origin: 'o', db, mainDb: mainHandle.current as Kysely<DB> }
        ),
        409,
        /Only copyright cases/
      );
    }
  );
});
