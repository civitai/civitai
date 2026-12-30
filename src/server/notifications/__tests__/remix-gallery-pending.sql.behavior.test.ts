import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { placementNotifications } from '~/server/notifications/placement.notifications';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const LAST_SENT = '2026-01-10T12:00:00.000Z';
const BEFORE = '2026-01-10T11:00:00.000Z';
const AFTER = '2026-01-10T12:01:00.000Z';
const OWNER = 1;
const PLACER = 2;

let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "User" (id int PRIMARY KEY, username text);
    CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
    CREATE TABLE "Placement" (id int PRIMARY KEY, surface text, "targetType" text, "targetId" int,
      "ownerId" int, "placerId" int, status text, free boolean, amount int, data jsonb,
      "createdAt" timestamp(3), "expiresAt" timestamp(3));
    INSERT INTO "User" VALUES (${OWNER}, 'owner'), (${PLACER}, 'placer');
  `);
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE "Placement"`);
});

describe.each([
  { type: 'remix-gallery-free-pending', free: true },
  { type: 'remix-gallery-pending', free: false },
])('$type', ({ type, free }) => {
  const submission = (
    id: number,
    row: { createdAt: string; status?: string; data?: Record<string, unknown> }
  ) =>
    pg.query(
      `INSERT INTO "Placement" VALUES ($1, 'remixGallery', 'image', 500, ${OWNER}, ${PLACER}, $2,
        $3, $4, $5, $6, '2026-01-12')`,
      [
        id,
        row.status ?? 'pending',
        free,
        free ? 0 : 100,
        JSON.stringify({ imageId: id * 10, ...row.data }),
        row.createdAt.slice(0, -1),
      ]
    );

  const announced = async () => {
    const sql = (await placementNotifications[type].prepareQuery!({
      lastSent: LAST_SENT,
      lastSentDate: new Date(LAST_SENT),
      clickhouse: undefined,
      excludedUserIds: [],
    })) as string;
    const { rows } = await pg.query<{ key: string; userId: number }>(sql);
    return rows.map((r) => r.key).sort();
  };

  it('announces a submission that was reviewable from the start', async () => {
    await submission(1, { createdAt: AFTER });
    await submission(2, { createdAt: BEFORE });

    expect(await announced()).toEqual([`${type}:1`]);
  });

  it('says nothing while the submission waits for its image', async () => {
    await submission(1, { createdAt: AFTER, data: { awaitingReadiness: true } });

    expect(await announced()).toEqual([]);
  });

  it('announces a submission when its clock starts, however long ago it was sent', async () => {
    await submission(1, { createdAt: BEFORE, data: { readyAt: AFTER } });
    // Already announced by the run that covered its clock starting.
    await submission(2, { createdAt: BEFORE, data: { readyAt: BEFORE } });

    expect(await announced()).toEqual([`${type}:1`]);
  });

  it('never announces one the readiness pass refused', async () => {
    await submission(1, {
      createdAt: AFTER,
      status: 'expired',
      data: { awaitingReadiness: true, undeliverable: true },
    });

    expect(await announced()).toEqual([]);
  });
});
