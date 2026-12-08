import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EnvModule from '../env';

/**
 * A debounced notification is re-surfaced by upserting each recipient's row. The worker bumps the
 * unread badge counter per returned recipient, so it must know which recipients already had the row
 * unread (already counted) — read off the real upsert, not a canned response.
 */

const h = vi.hoisted(() => ({
  state: { client: null as unknown, optedOut: [] as number[] },
}));

vi.mock('../lib/server/clients/db', () => ({
  notifDbWrite: () => ({ connect: async () => h.state.client }),
  notifDbRead: () => ({}),
  mainDbRead: () => ({
    cancellableQuery: async () => ({
      result: async () => h.state.optedOut.map((userId) => ({ userId })),
    }),
  }),
}));
vi.mock('../lib/server/clients/axiom', () => ({
  logToAxiom: vi.fn(async () => undefined),
  logAxiomError: vi.fn(),
  safeError: (e: unknown) => ({ message: String(e) }),
}));
vi.mock('../env', async (importOriginal) => ({
  ...(await importOriginal<typeof EnvModule>()),
  pushEnabled: false,
}));

const { create, handleDebounce } = await import('./poll-loop');

const NOTIFICATION = 42;
const UNREAD = 11;
const READ = 22;
const NEW = 33;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Notification" (
      id serial PRIMARY KEY, type text NOT NULL, key text NOT NULL UNIQUE, category text, details jsonb
    );
    CREATE TABLE "PendingNotification" (
      id serial PRIMARY KEY, "claimedAt" timestamp, "nextSendAt" timestamp, "debounceSeconds" int,
      users int[] NOT NULL DEFAULT '{}', "lastTriggered" timestamp
    );
    CREATE TABLE "UserNotification" (
      id bigserial PRIMARY KEY, "notificationId" int NOT NULL REFERENCES "Notification"(id),
      "userId" int NOT NULL, viewed boolean NOT NULL DEFAULT false,
      "createdAt" timestamp(6) NOT NULL DEFAULT now(),
      UNIQUE ("notificationId", "userId")
    );
  `);
});
afterAll(() => db.close());
beforeEach(async () => {
  h.state.optedOut = [];
  h.state.client = pgClient();
  await db.exec(`
    TRUNCATE "UserNotification", "Notification", "PendingNotification" RESTART IDENTITY CASCADE;
    INSERT INTO "Notification" (id, type, key, category, details)
      VALUES (${NOTIFICATION}, 'collection-update', 'collection:1', 'Update', '{}');
    INSERT INTO "PendingNotification" (id, "debounceSeconds", users, "claimedAt")
      VALUES (7, 60, '{${UNREAD},${READ},${NEW}}', now());
    INSERT INTO "UserNotification" ("notificationId", "userId", viewed)
      VALUES (${NOTIFICATION}, ${UNREAD}, false), (${NOTIFICATION}, ${READ}, true);
  `);
});

/** A checked-out client over the PGlite instance; `before` runs ahead of each statement it is handed. */
function pgClient(before?: (sql: string) => Promise<unknown>) {
  return {
    query: async (sql: string) => {
      await before?.(sql);
      return db.query(sql);
    },
    on: () => undefined,
    removeListener: () => undefined,
    release: () => undefined,
  };
}

async function pendingUsers() {
  const { rows } = await db.query<{ users: number[] }>(
    `SELECT users FROM "PendingNotification" WHERE id = 7`
  );
  return [...rows[0]!.users].sort((a, b) => a - b);
}

/** The row as the worker's claim would return it now. */
async function claimed() {
  return { ...row, users: await pendingUsers() } as never;
}

async function userNotifications() {
  const { rows } = await db.query<{ userId: number; viewed: boolean }>(
    `SELECT "userId", viewed FROM "UserNotification" ORDER BY "userId"`
  );
  return rows;
}

const row = {
  id: 7,
  type: 'collection-update',
  category: 'Update',
  key: 'collection:1',
  details: { collectionId: 1 },
  users: [UNREAD, READ, NEW],
  debounceSeconds: 60,
  // Window elapsed: fan out.
  lastTriggered: '2026-01-01T00:05:00.000Z',
  nextSendAt: '2026-01-01T00:05:30.000Z',
};

describe('handleDebounce re-surface', () => {
  it('flags only the recipient who still had the notification unread', async () => {
    const ret = await handleDebounce(row as never, db as never);

    const byUser = Object.fromEntries(ret.map((r) => [r.userId, r.wasUnread]));
    expect(byUser).toEqual({ [UNREAD]: true, [READ]: false, [NEW]: false });
  });

  it('reads only this notification’s row for each recipient, not their other notifications', async () => {
    await db.exec(`
      INSERT INTO "Notification" (id, type, key, category) VALUES (43, 'comment', 'comment:1', 'Comment');
      INSERT INTO "UserNotification" ("notificationId", "userId", viewed) VALUES (43, ${READ}, false);
    `);

    const ret = await handleDebounce(row as never, db as never);

    expect(ret).toHaveLength(3);
    expect(ret.find((r) => r.userId === READ)?.wasUnread).toBe(false);
  });

  it('still re-surfaces every recipient as unread', async () => {
    await handleDebounce(row as never, db as never);

    const { rows } = await db.query<{ userId: number; viewed: boolean }>(
      `SELECT "userId", viewed FROM "UserNotification" ORDER BY "userId"`
    );
    expect(rows).toEqual([
      { userId: UNREAD, viewed: false },
      { userId: READ, viewed: false },
      { userId: NEW, viewed: false },
    ]);
  });
});

describe('debounced recipients after a send', () => {
  it('drops a recipient the next trigger does not re-add', async () => {
    await handleDebounce(await claimed(), db as never);
    expect(await pendingUsers()).toEqual([]);

    await db.exec(`
      UPDATE "UserNotification" SET viewed = true, "createdAt" = '2026-01-01';
      UPDATE "PendingNotification" SET users = '{${NEW}}' WHERE id = 7;
    `);
    await handleDebounce(await claimed(), db as never);

    const { rows } = await db.query(
      `SELECT "userId", viewed, "createdAt" = '2026-01-01' AS "createdAtKept"
         FROM "UserNotification" ORDER BY "userId"`
    );
    expect(rows).toEqual([
      { userId: UNREAD, viewed: true, createdAtKept: true },
      { userId: READ, viewed: true, createdAtKept: true },
      { userId: NEW, viewed: false, createdAtKept: false },
    ]);
  });

  // Models the ordering only: one PGlite connection cannot exercise the row lock a concurrent producer waits on.
  it('keeps a recipient added while the send runs, and removes the ones it sent to', async () => {
    const LATE = 44;
    const client = pgClient(async (sql) => {
      if (sql.includes('INSERT INTO "UserNotification"'))
        await db.query(`UPDATE "PendingNotification" SET users = users || ${LATE} WHERE id = 7`);
    });

    await handleDebounce(await claimed(), client as never);

    expect(await pendingUsers()).toEqual([LATE]);
  });

  it('does not notify a recipient who opted out after being queued', async () => {
    h.state.optedOut = [NEW];

    await create(await claimed());

    expect((await userNotifications()).map((u) => u.userId)).toEqual([UNREAD, READ]);
    expect(await pendingUsers()).toEqual([]);
  });

  it('leaves the notification untouched when every recipient opted out', async () => {
    h.state.optedOut = [UNREAD, READ, NEW];
    await db.exec(`UPDATE "UserNotification" SET viewed = true`);

    const ret = await create(await claimed());

    expect(ret).toEqual([]);
    const { rows } = await db.query<{ details: unknown }>(
      `SELECT details FROM "Notification" WHERE id = ${NOTIFICATION}`
    );
    expect(rows[0]!.details).toEqual({});
    expect((await userNotifications()).every((u) => u.viewed)).toBe(true);
    expect(await pendingUsers()).toEqual([]);
  });
});
