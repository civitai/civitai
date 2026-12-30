import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { parseThresholdOverrides } from '@civitai/shared/text-scan-thresholds';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));
vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));

const { getLyricsScanLabels, getLyricsThresholdHistory, getLyricsThresholds, setLyricsThreshold } =
  await import('../scan-thresholds.service');
const { actions } = await import('../../../routes/xguard/thresholds/+page.server');

const SCHEMA = `
CREATE TABLE "KeyValue" ("key" TEXT PRIMARY KEY, "value" JSONB NOT NULL);
CREATE TABLE "ModActivity" (
  "id" SERIAL PRIMARY KEY, "userId" INTEGER, "activity" TEXT NOT NULL, "entityType" TEXT,
  "entityId" INTEGER, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), "details" JSONB
);
CREATE TABLE "User" (
  "id" INTEGER PRIMARY KEY, "username" TEXT, "bannedAt" TIMESTAMP(3), "muted" BOOLEAN,
  "deletedAt" TIMESTAMP(3), "isModerator" BOOLEAN
);
CREATE TABLE "EntityModeration" (
  "entityType" TEXT NOT NULL, "triggeredLabels" TEXT[] NOT NULL, "result" JSONB
);
INSERT INTO "User" ("id", "username") VALUES (1, 'mod-one');
INSERT INTO "EntityModeration" VALUES
  ('TrackLyrics', '{Beta,Alpha}', '{"results":[]}'),
  ('TrackLyrics', '{alpha}', '{"results":[]}'),
  ('TrackLyrics', '{}', '{"results":[],"scannerVerdict":{"triggeredLabels":["Delta"]}}'),
  ('TrackLyrics', '{Epsilon}', '{"version":1,"labels":{}}'),
  ('Article', '{Gamma}', '{"results":[]}');
`;

let pg: PGlite;
beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(SCHEMA);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});
afterAll(async () => {
  dbHandle.current = null;
  await pg.close();
});
beforeEach(async () => {
  await pg.exec(`DELETE FROM "KeyValue"; DELETE FROM "ModActivity";`);
});

const set = (label: string, threshold: number | null) =>
  setLyricsThreshold({ label, threshold, userId: 1 });
const stored = async () =>
  (await pg.query<{ value: unknown }>(`SELECT "value" FROM "KeyValue"`)).rows[0]?.value;

describe('setLyricsThreshold', () => {
  it('stores what the main app reads, one label at a time, and logs each change', async () => {
    await set('Alpha', 0.5);
    await set('Beta', 0.6);
    await set('Alpha', 0.9);
    await set('Beta', null);

    expect(parseThresholdOverrides(await stored())).toEqual({ TrackLyrics: { alpha: 0.9 } });
    expect(await getLyricsThresholds()).toEqual({
      thresholds: [{ label: 'alpha', threshold: 0.9 }],
      malformed: false,
    });
    expect(await getLyricsThresholdHistory()).toMatchObject([
      { by: 'mod-one', label: 'beta', from: 0.6, to: null },
      { by: 'mod-one', label: 'alpha', from: 0.5, to: 0.9 },
      { by: 'mod-one', label: 'beta', from: null, to: 0.6 },
      { by: 'mod-one', label: 'alpha', from: null, to: 0.5 },
    ]);
  });

  it('treats two spellings of a label as one', async () => {
    await set('Alpha', 0.5);
    expect(await set(' ALPHA', 0.5)).toEqual({ changed: false });
    await set('alpha', null);
    expect(await stored()).toEqual({ TrackLyrics: {} });
  });

  it('logs nothing when the value is already set', async () => {
    await set('Alpha', 0.5);
    expect(await set('Alpha', 0.5)).toEqual({ changed: false });
    expect(await getLyricsThresholdHistory()).toHaveLength(1);
  });

  it('changes nothing when the change cannot be logged', async () => {
    await set('Alpha', 0.5);
    await pg.exec(`ALTER TABLE "ModActivity" ADD CONSTRAINT refuse CHECK (id < 0) NOT VALID`);
    await expect(set('Alpha', 0.9)).rejects.toThrow();
    await pg.exec(`ALTER TABLE "ModActivity" DROP CONSTRAINT refuse`);
    expect(await stored()).toEqual({ TrackLyrics: { alpha: 0.5 } });
  });

  it('reports a malformed setting, and replaces it on save', async () => {
    await pg.exec(
      `INSERT INTO "KeyValue" VALUES ('text-moderation:threshold-overrides', '{"TrackLyrics":{"Alpha":50}}')`
    );
    expect(await getLyricsThresholds()).toEqual({ thresholds: [], malformed: true });
    await set('Beta', 0.6);
    expect(await getLyricsThresholds()).toEqual({
      thresholds: [{ label: 'beta', threshold: 0.6 }],
      malformed: false,
    });
  });
});

describe('getLyricsScanLabels', () => {
  it('offers each XGuard label once, including one a threshold already dropped', async () => {
    expect(await getLyricsScanLabels()).toEqual(['alpha', 'beta', 'delta']);
  });

  it('keeps offering a configured label that no stored scan carries any more', async () => {
    await set('Zeta', 0.5);
    expect(await getLyricsScanLabels()).toEqual(['alpha', 'beta', 'delta', 'zeta']);
  });
});

describe('page actions', () => {
  const post = (
    action: 'save' | 'remove',
    fields: Record<string, string>,
    grants: Record<string, boolean> = { 'textScan.thresholds.edit': true }
  ) => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.append(key, value);
    return actions[action]({
      request: { formData: async () => data },
      locals: { user: { id: 1, roles: ['moderator:admin'] }, grants },
    } as never);
  };

  it('saves and removes a threshold', async () => {
    expect(await post('save', { label: 'alpha', threshold: '0.5' })).toMatchObject({
      changed: true,
    });
    expect(await stored()).toEqual({ TrackLyrics: { alpha: 0.5 } });
    expect(await post('remove', { label: 'alpha' })).toMatchObject({ changed: true });
    expect(await stored()).toEqual({ TrackLyrics: {} });
  });

  it.each(['save', 'remove'] as const)('refuses %s without the permission', async (action) => {
    await set('Alpha', 0.5);
    expect(await post(action, { label: 'alpha', threshold: '0.9' }, {})).toMatchObject({
      status: 403,
    });
    expect(await stored()).toEqual({ TrackLyrics: { alpha: 0.5 } });
  });

  it.each([
    ['an empty threshold', { label: 'alpha', threshold: ' ' }],
    ['a percentage', { label: 'alpha', threshold: '50' }],
    ['text', { label: 'alpha', threshold: 'high' }],
    ['a label that never triggered on lyrics', { label: 'gamma', threshold: '0.5' }],
  ])('refuses %s', async (_name, fields) => {
    expect(await post('save', fields)).toMatchObject({ status: 400 });
    expect(await stored()).toBeUndefined();
  });
});
