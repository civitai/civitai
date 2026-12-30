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
  ('TrackLyrics', '{Explicit,Celebrity,Unlisted}', '{"results":[]}'),
  ('TrackLyrics', '{celebrity}', '{"results":[]}'),
  ('TrackLyrics', '{}', '{"results":[],"scannerVerdict":{"triggeredLabels":["Nsfw"]}}'),
  ('TrackLyrics', '{Scat}', '{"version":1,"labels":{}}'),
  ('Article', '{Suggestive}', '{"results":[]}');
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
    await set('Celebrity', 0.5);
    await set('Explicit', 0.6);
    await set('Celebrity', 0.9);
    await set('Explicit', null);

    expect(parseThresholdOverrides(await stored())).toEqual({ TrackLyrics: { celebrity: 0.9 } });
    expect(await getLyricsThresholds()).toEqual({
      thresholds: [{ label: 'celebrity', threshold: 0.9, ignored: false }],
      malformed: false,
    });
    expect(await getLyricsThresholdHistory()).toMatchObject([
      { by: 'mod-one', label: 'explicit', from: 0.6, to: null },
      { by: 'mod-one', label: 'celebrity', from: 0.5, to: 0.9 },
      { by: 'mod-one', label: 'explicit', from: null, to: 0.6 },
      { by: 'mod-one', label: 'celebrity', from: null, to: 0.5 },
    ]);
  });

  it('treats two spellings of a label as one', async () => {
    await set('Celebrity', 0.5);
    expect(await set(' CELEBRITY', 0.5)).toEqual({ changed: false });
    await set('celebrity', null);
    expect(await stored()).toEqual({ TrackLyrics: {} });
  });

  it('logs nothing when the value is already set', async () => {
    await set('Celebrity', 0.5);
    expect(await set('Celebrity', 0.5)).toEqual({ changed: false });
    expect(await getLyricsThresholdHistory()).toHaveLength(1);
  });

  it('changes nothing when the change cannot be logged', async () => {
    await set('Celebrity', 0.5);
    await pg.exec(`ALTER TABLE "ModActivity" ADD CONSTRAINT refuse CHECK (id < 0) NOT VALID`);
    await expect(set('Celebrity', 0.9)).rejects.toThrow();
    await pg.exec(`ALTER TABLE "ModActivity" DROP CONSTRAINT refuse`);
    expect(await stored()).toEqual({ TrackLyrics: { celebrity: 0.5 } });
  });

  it('reports a malformed setting, and replaces it on save', async () => {
    await pg.exec(
      `INSERT INTO "KeyValue" VALUES ('text-moderation:threshold-overrides', '{"TrackLyrics":{"Celebrity":50}}')`
    );
    expect(await getLyricsThresholds()).toEqual({ thresholds: [], malformed: true });
    await set('Explicit', 0.6);
    expect(await getLyricsThresholds()).toEqual({
      thresholds: [{ label: 'explicit', threshold: 0.6, ignored: false }],
      malformed: false,
    });
  });
});

describe('a label that may not be raised', () => {
  it('cannot be saved, whatever its spelling', async () => {
    await expect(set(' UNLISTED', 0.9)).rejects.toThrow();
    expect(await stored()).toBeUndefined();
    expect(await getLyricsThresholdHistory()).toEqual([]);
  });

  it('can still have a stored threshold removed', async () => {
    await pg.exec(
      `INSERT INTO "KeyValue" VALUES ('text-moderation:threshold-overrides', '{"TrackLyrics":{"unlisted":0.9}}')`
    );
    expect((await getLyricsThresholds()).thresholds).toEqual([
      { label: 'unlisted', threshold: 0.9, ignored: true },
    ]);
    expect(await set('Unlisted', null)).toEqual({ changed: true });
    expect(await stored()).toEqual({ TrackLyrics: {} });
  });
});

describe('getLyricsScanLabels', () => {
  it('offers each XGuard label once, including one a threshold already dropped', async () => {
    expect(await getLyricsScanLabels()).toEqual(['celebrity', 'explicit', 'nsfw']);
  });

  it('keeps offering a configured label that no stored scan carries any more', async () => {
    await set('Urine', 0.5);
    expect(await getLyricsScanLabels()).toEqual(['celebrity', 'explicit', 'nsfw', 'urine']);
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
    expect(await post('save', { label: 'celebrity', threshold: '0.5' })).toMatchObject({
      changed: true,
    });
    expect(await stored()).toEqual({ TrackLyrics: { celebrity: 0.5 } });
    expect(await post('remove', { label: 'celebrity' })).toMatchObject({ changed: true });
    expect(await stored()).toEqual({ TrackLyrics: {} });
  });

  it.each(['save', 'remove'] as const)('refuses %s without the permission', async (action) => {
    await set('Celebrity', 0.5);
    expect(await post(action, { label: 'celebrity', threshold: '0.9' }, {})).toMatchObject({
      status: 403,
    });
    expect(await stored()).toEqual({ TrackLyrics: { celebrity: 0.5 } });
  });

  it.each([
    ['an empty threshold', { label: 'celebrity', threshold: ' ' }],
    ['a percentage', { label: 'celebrity', threshold: '50' }],
    ['text', { label: 'celebrity', threshold: 'high' }],
    ['a label that may not be raised', { label: 'unlisted', threshold: '0.5' }],
    ['a label that never triggered on lyrics', { label: 'suggestive', threshold: '0.5' }],
  ])('refuses %s', async (_name, fields) => {
    expect(await post('save', fields)).toMatchObject({ status: 400 });
    expect(await stored()).toBeUndefined();
  });
});
