import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { finaliseOnsiteApprove } from '~/server/services/blocks/publish-request-finalise.service';
import '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// The auto-approve's audit row is the record of who submitted an unattended approve: read it back
// from real SQL rather than from the mock's call arguments.

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "ModActivity" (
      id serial PRIMARY KEY,
      "userId" int,
      activity text NOT NULL,
      "entityType" text,
      "entityId" int,
      "createdAt" timestamp(3) NOT NULL DEFAULT now(),
      details jsonb
    );
  `);
});
afterAll(() => h?.stop());
beforeEach(async () => {
  await h.pg.exec(`TRUNCATE "ModActivity"`);
});

// Only the ModActivity insert runs against PGlite; the approve's other tables stay fakes, and
// their empty hold reads leave nothing to override or re-suspend.
function tx() {
  return {
    appBlockPublishRequest: { updateMany: vi.fn(async () => ({ count: 1 })) },
    appBlock: {
      update: vi.fn(async () => ({})),
      findUnique: vi.fn(async () => ({ appId: 'appblk-app-a', status: 'suspended' })),
      count: vi.fn(async () => 0),
    },
    apiKey: { findMany: vi.fn(async () => []), deleteMany: vi.fn(async () => ({ count: 0 })) },
    oauthClient: { update: vi.fn(async () => ({})) },
    appListing: {
      findUnique: vi.fn(async (): Promise<unknown> => null),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    $queryRaw: vi.fn(async (): Promise<unknown> => []),
    $executeRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join('').includes('"ModActivity"')
        ? h.prisma.$executeRaw(strings, ...values)
        : Promise.resolve(1)
    ),
  };
}

const input = {
  holdDecision: { slug: 'official-app', overrideReason: null, shownHoldIds: [] },
  reviewerUserId: -1,
  publishRequestId: 'pubreq_a',
  appBlockId: 'apb_1',
  forgejoCommitSha: 'a'.repeat(40),
  screenshots: [],
};

const rows = async () =>
  (
    await h.pg.query(
      `SELECT "userId", "entityType", activity, details FROM "ModActivity" ORDER BY id`
    )
  ).rows;

describe('first-party auto-approve audit row, read back from SQL', () => {
  it('records the system reviewer, the request and the moderator who submitted it', async () => {
    await finaliseOnsiteApprove(tx() as never, {
      ...input,
      firstPartyAutoship: { impersonatedBy: 1, version: '1.3.0' },
    });
    expect(await rows()).toEqual([
      {
        userId: -1,
        entityType: 'publishRequest',
        activity: 'publishRequestFirstPartyAutoApprove',
        details: {
          publishRequestId: 'pubreq_a',
          slug: 'official-app',
          version: '1.3.0',
          impersonatedBy: '1',
        },
      },
    ]);
  });

  it('🔴 a moderator approve records nothing', async () => {
    await finaliseOnsiteApprove(tx() as never, input);
    expect(await rows()).toEqual([]);
  });
});
