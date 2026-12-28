import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ModerationService from '~/server/services/commentv3/moderation.service';
import {
  AUTHOR,
  bootFpDatabase,
  FEATURE,
  q,
  resetFpState,
} from '~/server/services/feature-pages/__tests__/fp-harness';

// What a moderator client reads back from comment.bulkDelete, comment.restoreFromTos and
// comment.setHidden, and the ids the audit trail records. Lives outside src/pages: see
// remove-as-tos.client-ip.test.ts.
vi.setConfig({ hookTimeout: 120_000, testTimeout: 30_000 });

const { mockGetSession, mockRetoolAudit, bulkDelete, clearTos, holder } = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockRetoolAudit: vi.fn(),
  bulkDelete: vi.fn(),
  clearTos: vi.fn(),
  holder: { kysely: null as unknown },
}));

vi.mock('~/server/db/kyselyDb', () => ({
  get kyselyRead() {
    return holder.kysely;
  },
  get kyselyWrite() {
    return holder.kysely;
  },
}));

vi.mock('~/server/auth/bearer-token', () => ({ getSessionFromBearerToken: mockGetSession }));
vi.mock('~/server/auth/get-server-auth-session', () => ({ getServerAuthSession: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({
  Tracker: class {
    retoolAudit = mockRetoolAudit;
  },
}));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/services/commentv3/moderation.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModerationService>()),
  bulkDeleteComments: bulkDelete,
  bulkClearCommentV3TosViolation: clearTos,
}));

import bulkDeleteHandler from '~/server/api-routes/mod/comment/bulk-delete';
import restoreHandler from '~/server/api-routes/mod/comment/restore-from-tos';
import setHiddenHandler from '~/server/api-routes/mod/comment/set-hidden';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';

redisMock.sysRedis.multi.mockImplementation(() => ({
  set: vi.fn().mockReturnThis(),
  incr: vi.fn().mockReturnThis(),
  exec: vi.fn().mockResolvedValue(['OK', 1]),
}));
redisMock.sysRedis.ttl.mockResolvedValue(60);

type Handler = typeof bulkDeleteHandler;
async function call(handler: Handler, commentIds: number[], extra: { hidden?: boolean } = {}) {
  let status = 200;
  let payload: unknown;
  const res = {
    status(c: number) {
      status = c;
      return res;
    },
    json(b: unknown) {
      payload = b;
      return res;
    },
    setHeader: vi.fn(),
    end: () => res,
  };
  await handler(
    {
      method: 'POST',
      headers: { authorization: 'Bearer tok' },
      body: { commentIds, ...extra },
      query: {},
      socket: {},
    } as never,
    res as never
  );
  return { status, payload };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({
    user: { id: 7, isModerator: true, bannedAt: null, permissions: [] },
    apiKeyId: 1,
    apiKeyType: 'User',
    subject: { type: 'apiKey', id: 1 },
    tokenScope: TokenScope.Full,
  });
});

describe('comment.bulkDelete', () => {
  it('deletes the ids it was sent, answers { deleted }, and audits the ids', async () => {
    bulkDelete.mockResolvedValue({ deleted: 2 });
    expect(await call(bulkDeleteHandler, [4, 5])).toEqual({ status: 200, payload: { deleted: 2 } });
    expect(bulkDelete).toHaveBeenCalledWith({ ids: [4, 5] });
    expect(mockRetoolAudit).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'ok', affected: { commentIds: [4, 5] } })
    );
  });
});

describe('comment.restoreFromTos', () => {
  it('clears the ids it was sent, answers { comments }, and audits the ids', async () => {
    const comments = { count: 2, reopenedReports: 1, failed: 0 };
    clearTos.mockResolvedValue(comments);
    expect(await call(restoreHandler, [4, 5])).toEqual({ status: 200, payload: { comments } });
    expect(clearTos).toHaveBeenCalledWith({ ids: [4, 5] });
    expect(mockRetoolAudit).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'ok', affected: { commentIds: [4, 5] } })
    );
  });
});

describe('comment.setHidden, on real Postgres (PGlite)', () => {
  async function seedComment() {
    const [{ id: topicId }] = await q<{ id: number }>(
      `INSERT INTO "FeaturePageTopic" (urn, kind) VALUES ($1, 'feature')
       ON CONFLICT (urn) DO UPDATE SET urn = EXCLUDED.urn RETURNING id`,
      [FEATURE]
    );
    await q(
      `INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('featurePage', $1) ON CONFLICT DO NOTHING`,
      [topicId]
    );
    const [{ id }] = await q<{ id: number }>(
      `INSERT INTO "CommentV3"("entityType", "entityId", "userId", content)
       VALUES ('featurePage', $1, $2, '<p>x</p>') RETURNING id`,
      [topicId, AUTHOR]
    );
    return id;
  }
  const hidden = async (id: number) =>
    (await q<{ hidden: boolean }>(`SELECT hidden FROM "CommentV3" WHERE id = $1`, [id]))[0].hidden;

  beforeAll(() => bootFpDatabase(holder));
  beforeEach(() => resetFpState());

  it('hides and shows again, counting only the comments it changed', async () => {
    const [a, already] = [await seedComment(), await seedComment()];
    await q(`UPDATE "CommentV3" SET hidden = true WHERE id = $1`, [already]);

    const hide = await call(setHiddenHandler, [a, already], { hidden: true });
    expect(hide).toMatchObject({ status: 200, payload: { comments: { count: 1 } } });
    expect(await hidden(a)).toBe(true);

    const show = await call(setHiddenHandler, [a], { hidden: false });
    expect(show).toMatchObject({ status: 200, payload: { comments: { count: 1 } } });
    expect(await hidden(a)).toBe(false);
    expect(await hidden(already)).toBe(true);
    expect(mockRetoolAudit).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'ok', affected: { commentIds: [a] } })
    );
  });
});
