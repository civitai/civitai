import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CIVBOT_SETTINGS_KEY, parseCivBotSettings } from '@civitai/shared/civbot';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));

const {
  compareAndSetCivBotSettings,
  saveCivBotAudience,
  saveCivBotSwitch,
  getLastCivBotSettingsChange,
} = await import('../settings.service');

const MOD = 990000007;
let db: PGlite;

const stored = async () =>
  (
    await db.query<{ value: Record<string, unknown> }>(
      `SELECT "value" FROM "KeyValue" WHERE "key" = $1`,
      [CIVBOT_SETTINGS_KEY]
    )
  ).rows[0]?.value ?? null;

const store = (value: Record<string, unknown>) =>
  db.query(`INSERT INTO "KeyValue" ("key","value") VALUES ($1, $2::jsonb)`, [
    CIVBOT_SETTINGS_KEY,
    JSON.stringify(value),
  ]);

const allOff = parseCivBotSettings(null);

beforeAll(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "KeyValue" ("key" TEXT PRIMARY KEY, "value" JSONB NOT NULL);
    CREATE TABLE "User" (
      "id" INTEGER PRIMARY KEY, "username" TEXT, "bannedAt" TIMESTAMP, "muted" BOOLEAN NOT NULL DEFAULT false,
      "deletedAt" TIMESTAMP, "isModerator" BOOLEAN NOT NULL DEFAULT false
    );
    CREATE TABLE "ModActivity" (
      "id" SERIAL PRIMARY KEY, "userId" INTEGER, "activity" TEXT NOT NULL, "entityType" TEXT,
      "entityId" INTEGER, "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "host" TEXT
    );
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.exec(
    `DELETE FROM "KeyValue"; DELETE FROM "ModActivity"; DELETE FROM "User";
     INSERT INTO "User" ("id","username") VALUES (${MOD},'mod-seven');`
  );
});

describe('compareAndSetCivBotSettings', () => {
  it('refuses when another save changed the row after it was read, and writes nothing', async () => {
    await store({ civbot: true, posting: true });
    const wrote = await compareAndSetCivBotSettings(
      { civbot: true, posting: false },
      { ...allOff, capabilities: { ...allOff.capabilities, generation: true } }
    );
    expect(wrote).toBe(false);
    expect(await stored()).toEqual({ civbot: true, posting: true });
  });

  it('refuses a first save when another moderator created the row meanwhile', async () => {
    await store({ civbot: false });
    expect(await compareAndSetCivBotSettings(null, allOff)).toBe(false);
    expect(await stored()).toEqual({ civbot: false });
  });

  it('writes over the row it read, keeping keys this version does not know', async () => {
    await store({ civbot: true, posting: false, futureSwitch: true });
    const wrote = await compareAndSetCivBotSettings(
      // Key order differs from the stored row: jsonb compares values, not text.
      { posting: false, futureSwitch: true, civbot: true },
      { ...allOff, enabled: true, capabilities: { ...allOff.capabilities, posting: true } }
    );
    expect(wrote).toBe(true);
    expect(await stored()).toMatchObject({ civbot: true, posting: true, futureSwitch: true });
  });
});

describe('saveCivBotSwitch', () => {
  it('flips one switch, carries the others over, and records who changed what', async () => {
    await store({ civbot: true, generation: true });
    const result = await saveCivBotSwitch('posting', true, MOD);
    expect(result).toEqual({ ok: true, changed: true });
    expect(parseCivBotSettings(await stored()).capabilities).toMatchObject({
      generation: true,
      posting: true,
    });

    const change = await getLastCivBotSettingsChange();
    expect(change?.moderatorId).toBe(MOD);
    expect(change?.before?.capabilities.posting).toBe(false);
    expect(change?.after?.capabilities.posting).toBe(true);
  });

  it('writes and audits nothing when the switch is already in that position', async () => {
    await store({ civbot: false });
    expect(await saveCivBotSwitch('civbot', false, MOD)).toEqual({ ok: true, changed: false });
    expect((await db.query(`SELECT 1 FROM "ModActivity"`)).rows).toHaveLength(0);
  });
});

describe('saveCivBotAudience', () => {
  it('saves the audience over the row it read, keeps the other keys, and records it', async () => {
    await store({ civbot: false, posting: true, futureSwitch: true });
    expect(await saveCivBotAudience('testers', MOD)).toEqual({ ok: true, changed: true });
    expect(await stored()).toMatchObject({
      civbot: false,
      posting: true,
      futureSwitch: true,
      audience: 'testers',
    });

    const change = await getLastCivBotSettingsChange();
    expect(change?.moderatorId).toBe(MOD);
    expect(change?.before?.audience).toBe('mods');
    expect(change?.after?.audience).toBe('testers');
  });

  it('refuses everyone, which is not offered yet, and writes nothing', async () => {
    await store({ civbot: true, audience: 'testers' });
    const result = await saveCivBotAudience('everyone', MOD);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('not available') });
    expect(await stored()).toEqual({ civbot: true, audience: 'testers' });
    expect((await db.query(`SELECT 1 FROM "ModActivity"`)).rows).toHaveLength(0);
  });

  it('writes and audits nothing when the audience is already that', async () => {
    await store({ audience: 'testers' });
    expect(await saveCivBotAudience('testers', MOD)).toEqual({ ok: true, changed: false });
    expect((await db.query(`SELECT 1 FROM "ModActivity"`)).rows).toHaveLength(0);
  });
});
