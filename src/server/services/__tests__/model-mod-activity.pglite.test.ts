import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordModelRepublish, recordModelUnpublish } from '~/server/services/model-mod-activity';
import { ModelStatus } from '~/shared/utils/prisma/enums';

// Booting PGlite (WASM Postgres) can exceed the default hook timeout on a contended runner.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = { db: null as unknown as PGlite };
// trackModActivity's tagged template, numbered the way Prisma numbers it.
const client = {
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, i) => `${acc}$${i}${part}`);
    return (await holder.db.query(text, values)).affectedRows ?? 0;
  },
} as never;

const MODEL = 7001;
const OWNER = 501;
const MODERATOR = 9;
const SYSTEM = -1;

async function rows() {
  return (
    await holder.db.query<{
      userId: number;
      entityType: string;
      entityId: number;
      activity: string;
      details: Record<string, string> | null;
    }>(
      `SELECT "userId", "entityType", "entityId", activity, details FROM "ModActivity" ORDER BY id`
    )
  ).rows;
}

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY, "userId" int, activity text NOT NULL, "entityType" text,
      "entityId" int, details jsonb, "createdAt" timestamp NOT NULL DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await holder.db.exec(`TRUNCATE "ModActivity";`);
});

describe('recordModelUnpublish', () => {
  it('records a moderator unpublish with its reason', async () => {
    const wrote = await recordModelUnpublish(
      {
        modelId: MODEL,
        ownerId: OWNER,
        actorId: MODERATOR,
        isModerator: true,
        reason: 'insufficient-description',
      },
      client
    );
    expect(wrote).toBe(true);
    expect(await rows()).toEqual([
      {
        userId: MODERATOR,
        entityType: 'model',
        entityId: MODEL,
        activity: 'unpublish',
        details: { reason: 'insufficient-description' },
      },
    ]);
  });

  it('records a system take-down under the system user', async () => {
    await recordModelUnpublish(
      { modelId: MODEL, ownerId: OWNER, actorId: SYSTEM, isModerator: true, reason: 'other' },
      client
    );
    expect((await rows()).map((r) => [r.userId, r.activity])).toEqual([[SYSTEM, 'unpublish']]);
  });

  it("records a moderator's reasonless unpublish of someone else's model, without details", async () => {
    await recordModelUnpublish(
      { modelId: MODEL, ownerId: OWNER, actorId: MODERATOR, isModerator: true },
      client
    );
    expect(await rows()).toEqual([
      expect.objectContaining({ userId: MODERATOR, activity: 'unpublish', details: null }),
    ]);
  });

  it.each([
    ['the owner unpublishing their own model', OWNER, false, undefined],
    ['a moderator unpublishing their own model without a reason', OWNER, true, undefined],
    // unpublish-all-models: the owner asked, so it runs as the owner with a reason.
    ["a bulk unpublish at the owner's request", OWNER, true, 'other'],
  ])('writes nothing for %s', async (_, actorId, isModerator, reason) => {
    const wrote = await recordModelUnpublish(
      { modelId: MODEL, ownerId: OWNER, actorId, isModerator, reason },
      client
    );
    expect(wrote).toBe(false);
    expect(await rows()).toEqual([]);
  });

  it("writes nothing when the unpublish kept a moderator's status in place", async () => {
    const wrote = await recordModelUnpublish(
      {
        modelId: MODEL,
        ownerId: OWNER,
        actorId: MODERATOR,
        isModerator: true,
        preservedModStatus: true,
      },
      client
    );
    expect(wrote).toBe(false);
    expect(await rows()).toEqual([]);
  });
});

describe('recordModelRepublish', () => {
  it('records a moderator republish, keeping the unpublish record the publish erases', async () => {
    const wrote = await recordModelRepublish(
      {
        modelId: MODEL,
        actorId: MODERATOR,
        isModerator: true,
        republishing: true,
        status: ModelStatus.Published,
        priorMeta: {
          unpublishedReason: 'insufficient-description',
          unpublishedAt: '2026-01-02T03:04:05.000Z',
          unpublishedBy: 12,
        },
      },
      client
    );
    expect(wrote).toBe(true);
    expect(await rows()).toEqual([
      {
        userId: MODERATOR,
        entityType: 'model',
        entityId: MODEL,
        activity: 'republish',
        details: {
          priorReason: 'insufficient-description',
          priorUnpublishedAt: '2026-01-02T03:04:05.000Z',
          priorUnpublishedBy: '12',
        },
      },
    ]);
  });

  it('records a republish with no stored unpublish record, without details', async () => {
    await recordModelRepublish(
      {
        modelId: MODEL,
        actorId: MODERATOR,
        isModerator: true,
        republishing: true,
        status: ModelStatus.Published,
        priorMeta: {},
      },
      client
    );
    expect(await rows()).toEqual([
      expect.objectContaining({ activity: 'republish', details: null }),
    ]);
  });

  it.each([
    ['an owner republishing', false, true, ModelStatus.Published],
    ["a moderator's first publish of a draft", true, false, ModelStatus.Published],
    ['a moderator republish scheduled for later', true, true, ModelStatus.Scheduled],
  ])('writes nothing for %s', async (_, isModerator, republishing, status) => {
    const wrote = await recordModelRepublish(
      { modelId: MODEL, actorId: OWNER, isModerator, republishing, status, priorMeta: null },
      client
    );
    expect(wrote).toBe(false);
    expect(await rows()).toEqual([]);
  });
});
