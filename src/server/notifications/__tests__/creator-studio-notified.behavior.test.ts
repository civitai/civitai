import { PGlite } from '@electric-sql/pglite';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { modelNotifications } from '~/server/notifications/model.notifications';
import { notifiedCountsSql } from '../../../../apps/creator-studio/src/lib/server/notified-sql';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const ME = 1;
const pg = new PGlite();
// Compiles only; PGlite runs the result.
const db = new Kysely<unknown>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int, name text, status text, "publishedAt" timestamptz);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int, name text, status text, "publishedAt" timestamptz);
    CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type text, PRIMARY KEY ("userId", "targetUserId"));
    CREATE TABLE "ModelEngagement" ("userId" int, "modelId" int, type text, PRIMARY KEY ("userId", "modelId"));
    CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
    -- 10 has every kind of person on it, 11 nobody of its own, 12 is a draft, 20 is another creator's.
    INSERT INTO "Model" VALUES
      (10, ${ME}, 'busy', 'Published', now() - interval '9 days'),
      (11, ${ME}, 'quiet', 'Published', now() - interval '9 days'),
      (12, ${ME}, 'draft', 'Draft', null),
      (20, 2, 'theirs', 'Published', now() - interval '9 days');
    INSERT INTO "ModelVersion" VALUES
      (100, 10, 'v2', 'Published', null), (110, 11, 'v2', 'Published', null);
    INSERT INTO "UserEngagement" VALUES
      (101, ${ME}, 'Follow'), (102, ${ME}, 'Follow'), (103, ${ME}, 'Follow'), (104, ${ME}, 'Follow'),
      (105, ${ME}, 'Follow'), (${ME}, 105, 'Block'), (107, ${ME}, 'Hide'), (108, 2, 'Follow'),
      (112, ${ME}, 'Block'), (${ME}, 111, 'Hide');
    INSERT INTO "ModelEngagement" VALUES
      (102, 10, 'Notify'), -- follows and has the bell on: once, not twice
      (103, 10, 'Mute'),   -- follows, muted this model
      (105, 10, 'Notify'), -- blocked by the creator
      (106, 10, 'Notify'), -- bell only
      (107, 10, 'Notify'), -- hides the creator
      (108, 10, 'Mute'),   -- mutes without following: must not subtract
      (109, 10, 'Notify'), -- bell only, turned the notification off
      (110, 10, 'Hide'),
      (111, 10, 'Notify'), -- bell only, hidden by the creator: still notified
      (112, 10, 'Notify'), -- blocks the creator
      (106, 20, 'Notify');
    INSERT INTO "UserNotificationSettings" VALUES
      (104, 'new-model-version'), (109, 'new-model-version'), (101, 'new-comment');
  `);
});

describe('Creator Studio notified count', () => {
  it('counts exactly the people the new-version notification selects', async () => {
    // One model per run: the sender notifies a person once per run, however many models released.
    const perModel: Record<number, number> = {};
    for (const modelId of [10, 11]) {
      await pg.exec(`UPDATE "ModelVersion" SET "publishedAt" =
        CASE WHEN "modelId" = ${modelId} THEN now() - interval '10 seconds' END`);
      const query = await modelNotifications['new-model-version'].prepareQuery!({
        lastSent: new Date(Date.now() - 60_000).toISOString(),
        clickhouse: undefined,
      } as never);
      perModel[modelId] = (await pg.query(query as string)).rows.length;
    }

    const { sql, parameters } = notifiedCountsSql(ME, [10, 11, 12, 20]).compile(db);
    const counted = await pg.query<{ modelId: number; notified: number }>(sql, [...parameters]);
    expect(
      Object.fromEntries(counted.rows.map((r) => [Number(r.modelId), Number(r.notified)]))
    ).toEqual(perModel);
    // The figures themselves, so both sides going empty together cannot pass.
    expect(perModel).toEqual({ 10: 4, 11: 3 });
  });

  it('counts only the models asked for', async () => {
    const { sql, parameters } = notifiedCountsSql(ME, [10]).compile(db);
    const { rows } = await pg.query<{ modelId: number; notified: number }>(sql, [...parameters]);
    expect(rows.map((r) => [r.modelId, Number(r.notified)])).toEqual([[10, 4]]);
  });
});
