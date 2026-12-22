import { createHash, createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as LiveRead from '~/server/services/feature-pages/live-read';
import {
  connKey,
  connSigning,
  sendStream,
  signedComment,
  startRelay,
  viewAnswer,
} from '~/server/services/feature-pages/__tests__/conn-relay';
import {
  AUTHOR,
  bootFpDatabase,
  FEATURE,
  q,
} from '~/server/services/feature-pages/__tests__/fp-harness';

// The live comment list against a local relay, with civitai's own moderation state on real Postgres
// (PGlite): the connector's comment id is the CommentV3 id.
vi.setConfig({ hookTimeout: 120_000, testTimeout: 30_000 });

const holder = vi.hoisted(() => ({ kysely: null as unknown }));
vi.mock('~/server/db/kyselyDb', () => ({
  get kyselyRead() {
    return holder.kysely;
  },
  get kyselyWrite() {
    return holder.kysely;
  },
}));

const VIEWER = 4;
const OTHER_AUTHOR = 3;
// The authors the viewer hides or blocks, or is blocked by, as the exclusion lookup returns them.
let excluded: number[] = [];
const excludedUserIds = async ({ userId }: { userId?: number }) =>
  userId === VIEWER ? excluded : [];
const key = connKey();
let cache: ReturnType<typeof installFakeCacheRedis>;
/** As if the cached page's TTL had passed. */
const expirePage = () => cache.clear();
let live: typeof LiveRead;
let relay: Awaited<ReturnType<typeof startRelay>>;
let answer: object[] = [];

beforeAll(async () => {
  await bootFpDatabase(holder);
  live = await import('~/server/services/feature-pages/live-read');
  relay = await startRelay((_, res) => sendStream(res, viewAnswer(answer)));
});
afterAll(() => relay.close());
beforeEach(() => {
  envMock.set({ FEATURE_PAGES_CONN_URL: relay.url, FEATURE_PAGES_CONN_KEYS: [key.x] });
  cache = installFakeCacheRedis();
  answer = [];
  relay.seen.length = 0;
  excluded = [];
});
afterEach(async () => {
  await q(`DELETE FROM "FeaturePageCommentMirror"`);
  await q(`DELETE FROM "CommentV3"`);
  await q(`DELETE FROM "TextScanHold"`);
  await q(`DELETE FROM "FeaturePageAuthorErasure"`);
  await q(`UPDATE "User" SET "deletedAt" = NULL, "bannedAt" = NULL, muted = false`);
});

let seeded = 0;
/** A comment with its mirror row, visible by civitai's own state. */
async function seedComment(author = AUTHOR) {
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
    [topicId, author]
  );
  await q(
    `INSERT INTO "FeaturePageCommentMirror"("commentId", "userId", "requestId") VALUES ($1, $2, $3)`,
    [id, author, `live-${++seeded}`]
  );
  return id;
}

const list = (after?: string) =>
  live.listLiveComments({ subject: FEATURE, limit: 20, after, viewerId: VIEWER }, excludedUserIds);
const ids = (page: { entities: { urn: string }[] }) =>
  page.entities.map((e) => Number(e.urn.split('/').pop()));

describe('listLiveComments', () => {
  it('returns each entity exactly as the relay sent it, in answer order, with the cursor', async () => {
    const [a, b] = [await seedComment(), await seedComment()];
    const text = '<b>x</b> & a < b';
    answer = [
      signedComment(key, b, { subject: FEATURE, text }),
      signedComment(key, a, { subject: FEATURE }, { after: 'cursor-a' }),
    ];
    const sent = structuredClone(answer);
    const page = await list();
    expect(page.entities).toStrictEqual(sent);
    expect(page.next).toBe('cursor-a');
    // The same page again, from the cache: still exactly what the relay sent.
    expect((await list()).entities).toStrictEqual(sent);
    expect(relay.seen).toHaveLength(1);

    await list('cursor-a');
    expect(relay.seen).toHaveLength(2);
    expect(JSON.parse(relay.seen[1].get('view_args')!)).toEqual({
      subject: FEATURE,
      limit: 20,
      after: 'cursor-a',
    });
  });

  it('caches a page per limit: another limit for the subject asks the relay again', async () => {
    answer = [signedComment(key, await seedComment(), { subject: FEATURE })];
    await list();
    await live.listLiveComments({ subject: FEATURE, limit: 5, viewerId: VIEWER }, excludedUserIds);
    expect(relay.seen.map((q) => JSON.parse(q.get('view_args')!).limit)).toEqual([20, 5]);
  });

  it('drops a comment civitai has hidden since, and keeps it while visible', async () => {
    const [a, b] = [await seedComment(), await seedComment()];
    answer = [
      signedComment(key, a, { subject: FEATURE }),
      signedComment(key, b, { subject: FEATURE }),
    ];
    expect(ids(await list())).toEqual([a, b]);
    await q(`UPDATE "CommentV3" SET hidden = true WHERE id = $1`, [a]);
    // The moderated page is cached: the hide shows once it expires.
    expect(ids(await list())).toEqual([a, b]);
    expect(relay.seen).toHaveLength(1);
    expirePage();
    expect(ids(await list())).toEqual([b]);
  });

  it.each(['hidden', 'tosViolation'] as const)(
    'drops a comment a moderator flags %s through setCommentFlags, and shows it again on clear',
    async (flag) => {
      // hidden: the site toggle and comment.setHidden; tosViolation: restore-from-tos clears it.
      const { setCommentFlags } = await import('~/server/services/commentv3/write.service');
      const runner = {
        query: async (sql: string, params?: unknown[]) => ({ rows: await q(sql, params) }),
      } as Parameters<typeof setCommentFlags>[0];
      const [a, b] = [await seedComment(), await seedComment()];
      answer = [
        signedComment(key, a, { subject: FEATURE }),
        signedComment(key, b, { subject: FEATURE }),
      ];
      expect(await setCommentFlags(runner, [a], { [flag]: true })).toHaveLength(1);
      expirePage();
      expect(ids(await list())).toEqual([b]);
      expect(await setCommentFlags(runner, [a], { [flag]: false })).toHaveLength(1);
      expirePage();
      expect(ids(await list())).toEqual([a, b]);
    }
  );

  it('asks the relay nothing for a subject civitai holds no topic for, and answers it empty', async () => {
    const unknown = 'urn:data.civitai.com:feature-pages/requests/never-commented';
    answer = [signedComment(key, await seedComment(), { subject: unknown })];
    await expect(
      live.listLiveComments({ subject: unknown, limit: 20, viewerId: VIEWER }, excludedUserIds)
    ).resolves.toEqual({ entities: [], next: null });
    expect(relay.seen).toHaveLength(0);
    // The control: the known subject asks.
    answer = [];
    await list();
    expect(relay.seen).toHaveLength(1);
  });

  it('reads signed out: civitai moderation still applies, viewer exclusions are not asked', async () => {
    const [hidden, control] = [await seedComment(OTHER_AUTHOR), await seedComment()];
    answer = [hidden, control].map((id) => signedComment(key, id, { subject: FEATURE }));
    await q(`UPDATE "CommentV3" SET hidden = true WHERE id = $1`, [hidden]);
    const exclusions = vi.fn(excludedUserIds);
    const page = await live.listLiveComments({ subject: FEATURE, limit: 20 }, exclusions);
    expect(ids(page)).toEqual([control]);
    expect(exclusions).not.toHaveBeenCalled();
  });

  // One fact per case: the changed comment drops out and a visible control by another author stays.
  it.each([
    ['comment deleted', `UPDATE "CommentV3" SET "deletedAt" = now() WHERE id = $1`],
    ['ToS violation', `UPDATE "CommentV3" SET "tosViolation" = true WHERE id = $1`],
    [
      'CSAM hold',
      `INSERT INTO "TextScanHold"("entityType", "entityId", label, status) VALUES ('CommentV3', $1, 'csam', 'Confirmed')`,
    ],
    [
      'author erased',
      `INSERT INTO "FeaturePageAuthorErasure"("userId", "signedAt", kid)
       SELECT "userId", now(), 'k1' FROM "CommentV3" WHERE id = $1`,
    ],
    [
      'author deleted',
      `UPDATE "User" SET "deletedAt" = now() WHERE id = (SELECT "userId" FROM "CommentV3" WHERE id = $1)`,
    ],
    [
      'author banned',
      `UPDATE "User" SET "bannedAt" = now() WHERE id = (SELECT "userId" FROM "CommentV3" WHERE id = $1)`,
    ],
    [
      'author muted',
      `UPDATE "User" SET muted = true WHERE id = (SELECT "userId" FROM "CommentV3" WHERE id = $1)`,
    ],
  ])('drops a comment once %s, and keeps the rest', async (_, sql) => {
    const [changed, control] = [await seedComment(OTHER_AUTHOR), await seedComment()];
    answer = [changed, control].map((id) => signedComment(key, id, { subject: FEATURE }));
    expect(ids(await list())).toEqual([changed, control]);
    await q(sql, [changed]);
    expirePage();
    expect(ids(await list())).toEqual([control]);
  });

  it("drops the comments of an author the viewer's exclusions name", async () => {
    const [excludedComment, control] = [await seedComment(OTHER_AUTHOR), await seedComment()];
    answer = [excludedComment, control].map((id) => signedComment(key, id, { subject: FEATURE }));
    expect(ids(await list())).toEqual([excludedComment, control]);
    excluded = [OTHER_AUTHOR];
    // Applied on top of the cached page, at once.
    expect(ids(await list())).toEqual([control]);
    expect(relay.seen).toHaveLength(1);
  });

  it("refuses the answer when the viewer's exclusion lookup fails, and serves it signed out", async () => {
    answer = [signedComment(key, await seedComment(), { subject: FEATURE })];
    const failing = async () => {
      throw new Error('exclusions down');
    };
    await expect(
      live.listLiveComments({ subject: FEATURE, limit: 20, viewerId: VIEWER }, failing)
    ).rejects.toMatchObject({ code: 'refused', reason: 'moderation_lookup' });
    await expect(
      live.listLiveComments({ subject: FEATURE, limit: 20 }, failing)
    ).resolves.toMatchObject({ entities: [expect.anything()] });
  });

  it('asks the relay for a subject once its topic exists and the cached answer expires', async () => {
    const later = 'urn:data.civitai.com:feature-pages/features/later';
    const read = () => live.listLiveComments({ subject: later, limit: 20 }, excludedUserIds);
    await read();
    expect(relay.seen).toHaveLength(0);
    await q(`INSERT INTO "FeaturePageTopic" (urn, kind) VALUES ($1, 'feature')`, [later]);
    expirePage();
    await read();
    expect(relay.seen).toHaveLength(1);
  });

  it('caps a signed-out read at 20 comments, and leaves a signed-in one as asked', async () => {
    answer = [signedComment(key, await seedComment(), { subject: FEATURE })];
    await live.listLiveComments({ subject: FEATURE, limit: 50 }, excludedUserIds);
    await live.listLiveComments({ subject: FEATURE, limit: 50, viewerId: VIEWER }, excludedUserIds);
    expect(relay.seen.map((q) => JSON.parse(q.get('view_args')!).limit)).toEqual([20, 50]);
  });

  it('shows a comment with no mirror row, and drops an id civitai holds no comment for', async () => {
    const a = await seedComment();
    await q(`DELETE FROM "FeaturePageCommentMirror" WHERE "commentId" = $1`, [a]);
    answer = [
      signedComment(key, a + 1000, { subject: FEATURE }),
      signedComment(key, a, { subject: FEATURE }),
    ];
    expect(ids(await list())).toEqual([a]);
  });

  // Built field by field from what the connector host emits for feature-comments@1.2.0
  // (portable-data connector-host/serve.ts at 5d4c55f), not from signedComment: a null column is
  // omitted, never null.
  it('reads a comment entity in the shape the 1.2.0 connector host serves', async () => {
    const [a, b] = [await seedComment(), await seedComment()];
    const served = (id: number, body: Record<string, unknown>, after: string) => {
      const e = {
        urn: `urn:conn.data.civitai.com:comments/${id}`,
        schemas: ['urn:schema:data.civitai.com:comment@v1'],
        rev: createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16),
        body,
      };
      return { ...e, meta: { after, signing: connSigning(e, key) } };
    };
    const author = `h1:${createHmac('sha256', 'conn').update(String(AUTHOR)).digest('hex')}`;
    answer = [
      served(
        b,
        {
          subject: FEATURE,
          author,
          authorName: 'placeholder-name',
          text: '<p>placeholder text</p>',
          at: '2026-12-09T17:27:03.512Z',
        },
        `c-${b}`
      ),
      served(
        a,
        {
          subject: FEATURE,
          author,
          authorName: 'placeholder-name',
          at: '2026-12-08T22:16:41.007Z',
        },
        `c-${a}`
      ),
    ];
    const page = await list();
    expect(ids(page)).toEqual([b, a]);
    expect(page.next).toBe(`c-${a}`);
  });

  it('refuses the whole answer when one entity among valid ones is tampered', async () => {
    const [a, b] = [await seedComment(), await seedComment()];
    const bad = signedComment(key, b, { subject: FEATURE });
    bad.body.text = 'changed';
    answer = [signedComment(key, a, { subject: FEATURE }), bad];
    await expect(list()).rejects.toMatchObject({
      code: 'refused',
      reason: 'signature bad_signature',
    });
  });

  it('refuses a verified comment of another subject, and an id beyond int4', async () => {
    const a = await seedComment();
    answer = [
      signedComment(key, a, { subject: 'urn:data.civitai.com:feature-pages/features/other' }),
    ];
    await expect(list()).rejects.toMatchObject({ reason: 'subject' });
    answer = [signedComment(key, 2_147_483_648, { subject: FEATURE })];
    await expect(list()).rejects.toMatchObject({ reason: 'comment_urn' });
  });

  it('refuses more entities than the limit asked for', async () => {
    const [a, b] = [await seedComment(), await seedComment()];
    answer = [
      signedComment(key, a, { subject: FEATURE }),
      signedComment(key, b, { subject: FEATURE }),
    ];
    await expect(
      live.listLiveComments({ subject: FEATURE, limit: 1, viewerId: VIEWER })
    ).rejects.toMatchObject({
      reason: 'too_many_entities',
    });
  });

  it('drops a verified comment civitai cannot read and keeps the rest, logging the drift', async () => {
    const { connSigning } = await import('~/server/services/feature-pages/__tests__/conn-relay');
    // Re-signed with the author as an object, so only the body check can drop it.
    const misshape = (id: number) => {
      const { meta: _, ...e } = signedComment(key, id, { subject: FEATURE });
      const unsigned = { ...e, body: { ...e.body, author: { h1: 'x' } } };
      return { ...unsigned, meta: { signing: connSigning(unsigned, key) } };
    };
    const [held, control] = [await seedComment(), await seedComment()];
    const unheld = held + 1000;
    answer = [misshape(held), signedComment(key, control, { subject: FEATURE }), misshape(unheld)];
    loggingMock.logToAxiom.mockClear();
    expect(ids(await list())).toEqual([control]);
    const drift = loggingMock.logToAxiom.mock.calls
      .map(([line]) => line as { type: string; payload: Record<string, unknown> })
      .filter((line) => line.payload?.reason === 'comment_body');
    expect(drift).toEqual([
      expect.objectContaining({
        type: 'error',
        payload: expect.objectContaining({
          dropped: 2,
          issues: 'author: invalid_type',
          commentIds: [held],
        }),
      }),
    ]);

    expirePage();
    answer = [misshape(unheld), signedComment(key, control, { subject: FEATURE })];
    loggingMock.logToAxiom.mockClear();
    expect(ids(await list())).toEqual([control]);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        payload: expect.objectContaining({ reason: 'comment_body' }),
      })
    );

    answer = [signedComment(key, 0, { subject: FEATURE })];
    expirePage();
    await expect(list()).rejects.toMatchObject({ reason: 'comment_urn' });
  });

  it('hands back no cursor when the relay sends one that is not a cursor', async () => {
    const a = await seedComment();
    answer = [signedComment(key, a, { subject: FEATURE }, { after: 'not a cursor' })];
    const page = await list();
    expect(ids(page)).toEqual([a]);
    expect(page.next).toBeNull();
  });

  it('refuses the answer when the moderation lookup fails', async () => {
    const a = await seedComment();
    answer = [signedComment(key, a, { subject: FEATURE })];
    await q(`ALTER TABLE "FeaturePageAuthorErasure" RENAME TO "FpErasureAway"`);
    try {
      await expect(list()).rejects.toMatchObject({ code: 'refused', reason: 'moderation_lookup' });
    } finally {
      await q(`ALTER TABLE "FpErasureAway" RENAME TO "FeaturePageAuthorErasure"`);
    }
  });
});

describe('featurePages.comments.list', () => {
  const callAs = async (user: { id: number } | null) => {
    const { createCallerFactory } = await import('~/server/trpc');
    const { featurePagesRouter } = await import('~/server/routers/feature-pages.router');
    const { TokenScope } = await import('~/shared/constants/token-scope.constants');
    return createCallerFactory(featurePagesRouter)({
      acceptableOrigin: true,
      tokenScope: TokenScope.Full,
      user: user ? { ...user, isModerator: false } : undefined,
      features: { trpcFlagGuardPerRequest: true, featurePages: true, featurePagesLiveRead: true },
      track: new Proxy({}, { get: () => async () => undefined }),
      ip: '127.0.0.1',
      cache: {},
      req: { headers: {} },
      res: undefined,
    } as never);
  };

  it('reads as the signed-in viewer: the signed-out cap of 20 does not apply', async () => {
    answer = [signedComment(key, await seedComment(), { subject: FEATURE })];
    await (await callAs(null)).comments.list({ subject: FEATURE, limit: 50 });
    await (await callAs({ id: VIEWER })).comments.list({ subject: FEATURE, limit: 50 });
    expect(relay.seen.map((q) => JSON.parse(q.get('view_args')!).limit)).toEqual([20, 50]);
  });
});
