import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { placementNotifications } from '~/server/notifications/placement.notifications';

const TYPE = 'model-promotion-pending';
const LAST_SENT = '2026-12-01T00:00:00.000Z';
const BEFORE = '2026-11-30T00:00:00.000Z';
const AFTER = '2026-12-02T00:00:00.000Z';
const BUYER = 1;
const OWNER = 2;
const OPTED_OUT_OWNER = 3;

const due = {
  ownerId: OWNER,
  surface: 'modelPromotion',
  targetType: 'model',
  status: 'pending',
  expiresAt: AFTER as string | null,
  createdAt: AFTER,
};
const placements: Record<number, Partial<typeof due>> = {
  1: {},
  2: { surface: 'galleryPromotion' },
  3: { status: 'approved' },
  4: { expiresAt: null },
  5: { createdAt: BEFORE },
  6: { ownerId: OPTED_OUT_OWNER },
  7: { targetType: 'post' },
};

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "User" (id int PRIMARY KEY, username text);
    CREATE TABLE "Model" (id int PRIMARY KEY, name text);
    CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
    CREATE TABLE "Placement" (
      id int PRIMARY KEY, "ownerId" int, "placerId" int, "targetId" int, "targetType" text,
      surface text, status text, amount int, "expiresAt" timestamp, "createdAt" timestamp
    );
    INSERT INTO "User" VALUES (${BUYER}, 'buyer'), (${OWNER}, 'owner'), (${OPTED_OUT_OWNER}, 'quiet');
    INSERT INTO "Model" VALUES (10, 'Host model');
    INSERT INTO "UserNotificationSettings" VALUES (${OPTED_OUT_OWNER}, '${TYPE}');
  `);
  for (const [id, overrides] of Object.entries(placements)) {
    const p = { ...due, ...overrides };
    await db.query(`INSERT INTO "Placement" VALUES ($1, $2, $3, 10, $4, $5, $6, 700, $7, $8)`, [
      Number(id),
      p.ownerId,
      BUYER,
      p.targetType,
      p.surface,
      p.status,
      p.expiresAt,
      p.createdAt,
    ]);
  }
});
afterAll(() => db.close());

it('tells the page owner once about each new unanswered model slot request whose escrow step has started', async () => {
  const query = (await placementNotifications[TYPE].prepareQuery!({
    lastSent: LAST_SENT,
    lastSentDate: new Date(LAST_SENT),
    clickhouse: undefined,
    excludedUserIds: undefined,
  })) as string;
  const { rows } = await db.query(query);
  expect(rows).toEqual([
    {
      key: `${TYPE}:1`,
      userId: OWNER,
      type: TYPE,
      details: {
        placementId: 1,
        modelId: 10,
        modelName: 'Host model',
        placerId: BUYER,
        placerUsername: 'buyer',
        amount: 700,
      },
    },
  ]);
});

it('opens the promotions review tab', () => {
  const message = placementNotifications[TYPE].prepareMessage({
    type: TYPE,
    details: { placerUsername: 'buyer', modelName: 'Host model', amount: 700 },
  });
  expect(message!.message).toBe(
    'buyer wants to sponsor a slot on your model page "Host model" for 700 Buzz'
  );
  expect(message!.url).toBe('/user/placements?type=promotion&tab=received');
});
