import { PGlite } from '@electric-sql/pglite';
import { TRPCError } from '@trpc/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * The grant reaches a loosening writer from the caller, through the router. Where each entry point
 * may set `csamReview` from is the guard `no-hardcoded-withheld-grant`.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

const WITHHELD = 101; // queued

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    ${CSAM_LINK_TABLES_SQL}
    CREATE TABLE "Image" (id int PRIMARY KEY, url text NOT NULL, ingestion text, "needsReview" text,
      "blockedFor" text, "userId" int, "pHash" bigint, "postId" int,
      minor boolean NOT NULL DEFAULT true, "updatedAt" timestamp);
    ${WITHHELD_TABLES_SQL}
    CREATE TABLE IF NOT EXISTS "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text,
      activity text, "entityId" int, details jsonb, "createdAt" timestamp NOT NULL DEFAULT now());
    INSERT INTO "Image" (id, url, ingestion, "needsReview", "userId") VALUES (${WITHHELD}, 'key-a', 'Scanned', 'csam', 7);
  `);
});

beforeEach(() => {
  vi.clearAllMocks();
});

const { createCallerFactory } = await import('~/server/trpc');
const { imageRouter } = await import('~/server/routers/image.router');
const { tagRouter } = await import('~/server/routers/tag.router');
const createCaller = createCallerFactory(imageRouter);
const createTagCaller = createCallerFactory(tagRouter);

const moderatorCtx = (csamReports: boolean) =>
  ({
    user: {
      id: 1,
      isModerator: true,
      onboarding: 1 | 2 | 4 | 8,
      emailVerified: new Date('2026-01-01T00:00:00Z'),
      meta: {},
    },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { trpcFlagGuardPerRequest: true, csamReports },
    track: {},
    ip: '127.0.0.1',
    cache: {},
    req: { headers: {} },
    res: undefined,
  } as never);
const moderator = (csamReports: boolean) => createCaller(moderatorCtx(csamReports));

describe('image.toggleImageFlag, through the router', () => {
  const minor = async () =>
    (await holder.db.query<{ minor: boolean }>(`SELECT minor FROM "Image" WHERE id = ${WITHHELD}`))
      .rows[0].minor;

  it("refuses clearing a withheld image's flag for a moderator without the grant", async () => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ minor: true } as never);
    await expect(
      moderator(false).toggleImageFlag({ id: WITHHELD, flag: 'minor' })
    ).rejects.toSatisfy((e) => e instanceof TRPCError && e.code === 'FORBIDDEN');
    expect(await minor()).toBe(true);
  });

  it('clears it for a moderator with the grant', async () => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ minor: true } as never);
    await moderator(true)
      .toggleImageFlag({ id: WITHHELD, flag: 'minor' })
      .catch(() => undefined);
    expect(await minor()).toBe(false);
  });
});

describe('tag.addTagVotes, through the router', () => {
  const downvote = (csamReports: boolean) =>
    createTagCaller(moderatorCtx(csamReports)).addTagVotes({
      type: 'image',
      id: WITHHELD,
      tags: [5],
      vote: -1,
    });

  it("refuses a moderator's downvote on a withheld image without the grant, as FORBIDDEN", async () => {
    await expect(downvote(false)).rejects.toSatisfy(
      (e) => e instanceof TRPCError && e.code === 'FORBIDDEN'
    );
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('records it with the grant', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ count: 0 }]);
    await expect(downvote(true)).resolves.toBeUndefined();
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe('tag.removeTagVotes, through the router', () => {
  const remove = (csamReports: boolean) =>
    createTagCaller(moderatorCtx(csamReports)).removeTagVotes({
      type: 'image',
      id: WITHHELD,
      tags: [5],
    });

  it("refuses a moderator's removal on a withheld image without the grant, as FORBIDDEN", async () => {
    await expect(remove(false)).rejects.toSatisfy(
      (e) => e instanceof TRPCError && e.code === 'FORBIDDEN'
    );
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('removes it with the grant', async () => {
    await expect(remove(true)).resolves.toBeUndefined();
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
