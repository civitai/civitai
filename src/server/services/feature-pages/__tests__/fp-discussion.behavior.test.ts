import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';
import type * as FliptClient from '~/server/flipt/client';
import type * as ModerationService from '~/server/services/commentv3/moderation.service';
import type * as CommentsService from '~/server/services/feature-pages/comments.service';
import {
  AUTHOR,
  bootFpDatabase,
  mirrorRow,
  OTHER,
  pg,
  platform,
  q,
  resetFpState,
  scanClean,
  SUBJECT,
  UNKNOWN,
  FEATURE,
  urnOf,
} from '~/server/services/feature-pages/__tests__/fp-harness';

// The post path (post, edit) against real Postgres, with the platform faked at fetch.
vi.setConfig({ hookTimeout: 120_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ kysely: null as unknown }));
vi.mock('~/server/db/kyselyDb', () => ({
  get kyselyRead() {
    return holder.kysely;
  },
  get kyselyWrite() {
    return holder.kysely;
  },
}));
const flags = vi.hoisted(() => ({ textScan: true }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async (flag: string) => (flag === 'text-scan' ? flags.textScan : false),
}));

let comments: typeof CommentsService;
let moderation: typeof ModerationService;
beforeAll(async () => {
  await bootFpDatabase(holder);
  comments = await import('~/server/services/feature-pages/comments.service');
  moderation = await import('~/server/services/commentv3/moderation.service');
});
afterAll(async () => {
  await pg.db.close();
});
beforeEach(() => resetFpState());

const ctxFor = (id: number, isModerator = false) =>
  ({
    user: { id, username: id === AUTHOR ? 'author' : 'other', isModerator },
    track: {},
  } as never);
let seq = 0;
/** The comment's scan finishes clean. */
const scanned = async <T extends { comment: { sourceId: number } }>(reply: T) => {
  await scanClean(reply.comment.sourceId);
  return reply;
};
/** A post; unless `unscanned`, its scan then finishes clean. */
const post = async (
  text: string,
  over: { userId?: number; subject?: string; parent?: string; unscanned?: boolean } = {}
) => {
  const reply = await comments.postFeaturePageComment(ctxFor(over.userId ?? AUTHOR), {
    requestId: `r${++seq}`,
    subject: over.subject ?? SUBJECT,
    parent: over.parent,
    text,
  });
  return over.unscanned ? reply : scanned(reply);
};

/** The comment is deleted, or no longer there at all. */
const isGone = async (id: number) => {
  const [row] = await q<{ gone: boolean }>(
    `SELECT "deletedAt" IS NOT NULL AS gone FROM "CommentV3" WHERE id = $1`,
    [id]
  );
  return !row || row.gone;
};
/** How the frame names a comment it read through the data connector. */
const connUrn = (id: number) => `urn:conn.data.civitai.com:comments/${id}`;

describe('posting', () => {
  it('refuses an account with no username before anything is written or sent, moderators included', async () => {
    const parent = await post('a parent');
    for (const [username, isModerator] of [
      [null, false],
      ['', false],
      ['  ', false],
      [null, true],
    ] as const) {
      const ctx = { user: { id: OTHER, username, isModerator }, track: {} } as never;
      for (const over of [{}, { parent: parent.comment.urn! }])
        await expect(
          comments.postFeaturePageComment(ctx, {
            requestId: `nameless-${++seq}`,
            subject: SUBJECT,
            text: 'no name yet',
            ...over,
          })
        ).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
          message: 'Set a username on your account to comment.',
        });
    }
    expect(
      await q(`SELECT count(*)::int AS n FROM "CommentV3" WHERE "userId" = $1`, [OTHER])
    ).toEqual([{ n: 0 }]);
    expect(
      await q(`SELECT count(*)::int AS n FROM "FeaturePageCommentMirror" WHERE "userId" = $1`, [
        OTHER,
      ])
    ).toEqual([{ n: 0 }]);
  });

  it('two concurrent sends of one requestId: one comment, one scan, the same comment back', async () => {
    const queued = vi.spyOn(
      await import('~/server/services/text-scan/scam-scan-queue'),
      'queueScamScan'
    );
    const input = { requestId: 'req-twice', subject: SUBJECT, text: 'once' };
    const [a, b] = await Promise.all([
      comments.postFeaturePageComment(ctxFor(AUTHOR), input),
      comments.postFeaturePageComment(ctxFor(AUTHOR), input),
    ]);
    expect(a.comment.sourceId).toBe(b.comment.sourceId);
    expect(a.comment.text).toBe(b.comment.text);
    expect(
      await q(`SELECT id FROM "CommentV3" WHERE "entityType"::text = 'featurePage'`)
    ).toHaveLength(1);
    expect(queued).toHaveBeenCalledTimes(1);
    // A later resend answers the same, writing nothing.
    const again = await comments.postFeaturePageComment(ctxFor(AUTHOR), input);
    expect(again.comment).toMatchObject({
      sourceId: a.comment.sourceId,
      urn: connUrn(a.comment.sourceId),
    });
    // Control: another requestId is another comment.
    expect((await post('twice')).comment.sourceId).not.toBe(a.comment.sourceId);
    queued.mockRestore();
  });

  it("refuses a reply or a reply's edit to an author who blocked the writer; a moderator's and an unblocked reply go through", async () => {
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue({
      status: 'Succeeded',
      triggeredLabels: [],
      result: {},
    } as never);
    // Read by the blocked-by cache; the write gate then confirms on the primary (mocked below).
    await q(`DO $$ BEGIN CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');
             EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await q(`CREATE TABLE IF NOT EXISTS "UserEngagement"
             ("userId" int, "targetUserId" int, type "UserEngagementType")`);
    const { comment: root } = await post('root by the author');
    const { comment: reply } = await post('a reply', { userId: OTHER, parent: root.urn! });
    // The author blocks OTHER after the reply.
    dbMock.dbWrite.userEngagement.findFirst.mockImplementation((async (args: {
      where: { userId: number; targetUserId: number };
    }) =>
      args.where.userId === AUTHOR && args.where.targetUserId === OTHER
        ? { userId: AUTHOR }
        : null) as never);
    await expect(post('again', { userId: OTHER, parent: root.urn! })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      comments.editFeaturePageComment(ctxFor(OTHER), {
        requestId: `e${++seq}`,
        comment: reply.urn!,
        text: 'edited',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      comments.postFeaturePageComment(ctxFor(OTHER, true), {
        requestId: `r${++seq}`,
        subject: SUBJECT,
        parent: root.urn!,
        text: 'as a moderator',
      })
    ).resolves.toMatchObject({ comment: { text: 'as a moderator' } });
    dbMock.dbWrite.userEngagement.findFirst.mockResolvedValue(null as never);
    await expect(post('unblocked', { userId: OTHER, parent: root.urn! })).resolves.toMatchObject({
      comment: { text: 'unblocked' },
    });
  });

  const written = async (subject: string) => ({
    topics: (await q(`SELECT id FROM "FeaturePageTopic" WHERE urn = $1`, [subject])).length,
    comments: (await q(`SELECT id FROM "CommentV3" WHERE "entityType"::text = 'featurePage'`))
      .length,
  });

  // civitai/civitai#10318: an unknown request or feature is refused before any write.
  it.each([
    ['a request', UNKNOWN],
    ['a feature', FEATURE],
  ])('%s the platform does not hold is refused with nothing written', async (_, subject) => {
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(
        comments.postFeaturePageComment(ctxFor(AUTHOR), {
          requestId: 'r-unknown',
          subject,
          text: 'hello',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await written(subject)).toEqual({ topics: 0, comments: 0 });
    platform.unknown.delete(subject);
    platform.features.add(subject);
    await expect(post('hello', { subject })).resolves.toMatchObject({
      comment: { text: 'hello' },
    });
    expect(await written(subject)).toEqual({ topics: 1, comments: 1 });
  });

  it.each([
    ['down', () => void (platform.down = true)],
    ['without the lookup route', () => void (platform.subjectLookup = 'no-route')],
    ['answering a 200 that is not an answer', () => void (platform.subjectLookup = 'bad')],
  ])(
    'with the subject lookup %s, a post is refused to try again, nothing written',
    async (_, fail) => {
      fail();
      await expect(
        comments.postFeaturePageComment(ctxFor(AUTHOR), {
          requestId: 'r-down',
          subject: SUBJECT,
          text: 'while down',
        })
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      expect(await written(SUBJECT)).toEqual({ topics: 0, comments: 0 });
    }
  );

  it('takes a feature subject only by its slug, and no text longer than the platform takes', async () => {
    const { featurePageCommentSchema } = await import('~/server/schema/feature-pages.schema');
    const valid = (subject: string, text = 'hi') =>
      featurePageCommentSchema.safeParse({ requestId: 'r', subject, text }).success;
    expect(valid(FEATURE)).toBe(true);
    expect(valid('urn:data.civitai.com:feature-pages/features/Dark_Mode')).toBe(false);
    expect(valid('urn:data.civitai.com:feature-pages/requests/Any.Request_1')).toBe(true);
    expect(valid(FEATURE, 'x'.repeat(4001))).toBe(false);
  });

  it('refuses a post into a thread a moderator locked, and posts into an open one', async () => {
    const { comment } = await post('first');
    await q(`UPDATE "CommentTopic" SET locked = true WHERE "entityType"::text = 'featurePage'`);
    await expect(post('second')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await q(`UPDATE "CommentTopic" SET locked = false WHERE "entityType"::text = 'featurePage'`);
    const reply = await post('second', { parent: connUrn(comment.sourceId) });
    expect(
      await q(`SELECT 1 FROM "CommentV3" WHERE id = $1 AND "deletedAt" IS NULL`, [
        reply.comment.sourceId,
      ])
    ).toHaveLength(1);
  });
});

describe('edits', () => {
  /** An edit; its rescan then finishes clean. */
  const edit = async (urn: string, text: string, userId = AUTHOR) => {
    const reply = await comments.editFeaturePageComment(ctxFor(userId), {
      requestId: `e${++seq}`,
      comment: urn,
      text,
    });
    const id = reply.comment.sourceId;
    await scanClean(id);
    return reply;
  };
  beforeEach(() => {
    // csamHoldState reads the verdict through Prisma: clear unless a test says otherwise.
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue({
      status: 'Succeeded',
      triggeredLabels: [],
      result: {},
    } as never);
  });

  it('refuses an author who no longer has a username, writing nothing', async () => {
    const { comment } = await post('first words');
    const ctx = { user: { id: AUTHOR, username: ' ', isModerator: false }, track: {} } as never;
    await expect(
      comments.editFeaturePageComment(ctx, {
        requestId: `e${++seq}`,
        comment: comment.urn!,
        text: 'renamed away',
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Set a username on your account to comment.',
    });
    expect(await q(`SELECT content FROM "CommentV3" WHERE id = $1`, [comment.sourceId])).toEqual([
      { content: expect.stringContaining('first words') },
    ]);
    expect(await mirrorRow(comment.sourceId)).toMatchObject({ version: 1 });
  });

  it('edit A, edit B, then a resend of A: the text stays B and no version is added', async () => {
    const { comment } = await post('start');
    const send = (requestId: string, text: string) =>
      comments.editFeaturePageComment(ctxFor(AUTHOR), { requestId, comment: comment.urn!, text });
    await send('edit-a', 'A');
    await send('edit-b', 'B');
    await expect(send('edit-a', 'A')).resolves.toMatchObject({ comment: { text: 'B' } });
    expect(
      (
        await q<{ content: string }>(`SELECT content FROM "CommentV3" WHERE id = $1`, [
          comment.sourceId,
        ])
      )[0].content
    ).toBe('<p>B</p>');
    expect((await mirrorRow(comment.sourceId)).editRequestIds).toHaveLength(2);
  });

  it("refuses another user's edit, a locked thread, a csam hold and an open report; the author's goes through", async () => {
    const { comment } = await post('guarded');
    const urn = comment.urn!;
    await expect(edit(urn, 'not mine', OTHER)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await q(`UPDATE "CommentTopic" SET locked = true WHERE "entityType"::text = 'featurePage'`);
    await expect(edit(urn, 'locked')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await q(`UPDATE "CommentTopic" SET locked = false WHERE "entityType"::text = 'featurePage'`);

    dbMock.dbWrite.textScanHold.findMany.mockResolvedValueOnce([
      { status: 'Pending', textHash: 'h', meta: {} },
    ] as never);
    await expect(edit(urn, 'held')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A hold the queue confirmed still bars it, whatever the verdict on the text says since.
    await q(
      `INSERT INTO "TextScanHold"("entityType", "entityId", label, status) VALUES ('CommentV3', $1, 'csam', 'Confirmed')`,
      [comment.sourceId]
    );
    await expect(edit(urn, 'confirmed held')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await q(`UPDATE "TextScanHold" SET status = 'Dismissed'`);
    // Not yet verified clear: still refused, with a retry for the frame.
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValueOnce(null as never);
    await expect(edit(urn, 'unverified')).rejects.toMatchObject({ code: 'CONFLICT' });

    const [{ id }] = await q<{ id: number }>(
      `INSERT INTO "Report"(status) VALUES ('Pending') RETURNING id`
    );
    await q(`INSERT INTO "CommentV3Report"("commentId", "reportId") VALUES ($1, $2)`, [
      comment.sourceId,
      id,
    ]);
    await expect(edit(urn, 'cleaned up')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await q(`UPDATE "Report" SET status = 'Actioned' WHERE id = $1`, [id]);

    await expect(edit(urn, 'allowed')).resolves.toMatchObject({ comment: { text: 'allowed' } });
  });
});

describe('retracts', () => {
  const retract = (urn: string, userId = AUTHOR, isModerator = false) =>
    comments.retractFeaturePageComment(
      {
        ...(ctxFor(userId, isModerator) as object),
        track: { commentEvent: vi.fn(async () => undefined) },
      } as never,
      { requestId: `retract-${urn}`, comment: urn }
    );
  const scannedClear = () =>
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue({
      status: 'Succeeded',
      triggeredLabels: [],
      result: {},
    } as never);
  const kept = async (id: number) =>
    (await q<{ content: string }>(`SELECT content FROM "CommentV3" WHERE id = $1`, [id]))[0];

  const handlerCtx = (userId: number, isModerator: boolean) =>
    ({
      ...(ctxFor(userId, isModerator) as object),
      track: { commentEvent: vi.fn(async () => undefined) },
      features: {},
    } as never);
  const reportOn = async (id: number) => {
    const [{ id: reportId }] = await q<{ id: number }>(
      `INSERT INTO "Report"(status) VALUES ('Pending') RETURNING id`
    );
    await q(`INSERT INTO "CommentV3Report"("commentId", "reportId") VALUES ($1, $2)`, [
      id,
      reportId,
    ]);
  };

  it("the comment delete of a moderator's own reported comment is refused, the text kept; unreported, it retracts", async () => {
    scannedClear();
    const { deleteCommentV3Handler } = await import('~/server/controllers/commentv3.controller');
    const reported = (await post('my own, reported')).comment;
    const clean = (await post('my own, clean')).comment;
    await reportOn(reported.sourceId);
    await expect(
      deleteCommentV3Handler({ ctx: handlerCtx(AUTHOR, true), input: { id: reported.sourceId } })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await kept(reported.sourceId)).toEqual({ content: expect.stringContaining('<p>') });
    await deleteCommentV3Handler({ ctx: handlerCtx(AUTHOR, true), input: { id: clean.sourceId } });
    expect(await isGone(clean.sourceId)).toBe(true);
  });

  it("an author's retract takes the comment away", async () => {
    scannedClear();
    const { comment } = await post('mine to take back');
    await expect(retract(comment.urn!)).resolves.toEqual({ comment: comment.urn });
    expect(await isGone(comment.sourceId)).toBe(true);
  });

  it("a ToS-removed or reported comment is kept as evidence, a moderator's own included", async () => {
    scannedClear();
    const tos = (await post('removed for ToS')).comment;
    const reported = (await post('reported')).comment;
    await q(`UPDATE "CommentV3" SET "tosViolation" = true WHERE id = $1`, [tos.sourceId]);
    const [{ id: reportId }] = await q<{ id: number }>(
      `INSERT INTO "Report"(status) VALUES ('Pending') RETURNING id`
    );
    await q(`INSERT INTO "CommentV3Report"("commentId", "reportId") VALUES ($1, $2)`, [
      reported.sourceId,
      reportId,
    ]);
    for (const isModerator of [false, true])
      for (const c of [tos, reported]) {
        await expect(retract(c.urn!, AUTHOR, isModerator)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(await kept(c.sourceId)).toEqual({ content: expect.stringContaining('<p>') });
      }
  });

  it('a comment not yet scanned clear is refused with a retryable conflict', async () => {
    const { comment } = await post('not scanned yet');
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue(null as never);
    await expect(retract(comment.urn!)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await isGone(comment.sourceId)).toBe(false);
  });
});

describe('reports from the frame', () => {
  const reporter = (isModerator = false) =>
    ({
      user: { id: OTHER, username: 'other', isModerator },
      track: { report: vi.fn(async () => undefined) },
      features: {},
    } as never);
  const report = (urn: string, isModerator = false) =>
    comments.reportFeaturePageComment(reporter(isModerator), { comment: urn, reason: 'Spam' });
  beforeEach(() => {
    dbMock.dbWrite.report.create.mockClear();
    dbMock.dbWrite.report.create.mockResolvedValue({ id: 1 } as never);
  });
  const filed = () =>
    dbMock.dbWrite.report.create.mock.calls.map(
      ([args]) => (args as { data: { commentV3?: { create: { commentId: number } } } }).data
    );

  it("files a member's report on a comment the frame shows, through the report path", async () => {
    const { comment } = await post('worth reporting');
    await expect(report(comment.urn!)).resolves.toEqual({ comment: comment.urn });
    expect(filed()).toEqual([
      expect.objectContaining({
        userId: OTHER,
        reason: 'Spam',
        commentV3: { create: { commentId: comment.sourceId } },
      }),
    ]);
  });

  it('answers NOT_FOUND for a hidden, ToS-removed, deleted or unknown comment; a moderator still reports a hidden one', async () => {
    const hidden = (await post('hidden')).comment;
    const tos = (await post('removed for ToS')).comment;
    const gone = (await post('deleted')).comment;
    await q(`UPDATE "CommentV3" SET hidden = true WHERE id = $1`, [hidden.sourceId]);
    await q(`UPDATE "CommentV3" SET "tosViolation" = true WHERE id = $1`, [tos.sourceId]);
    await dbMock.dbWrite.$transaction((tx: never) =>
      moderation.deleteCommentsV3(tx, [gone.sourceId])
    );
    for (const urn of [hidden.urn!, tos.urn!, gone.urn!, urnOf(999_999)])
      await expect(report(urn)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(filed()).toEqual([]);
    await expect(report(hidden.urn!, true)).resolves.toBeTruthy();
  });

  it("keeps the site's generic comment report closed to members for a Feature Pages comment", async () => {
    const { comment } = await post('reported the generic way');
    const { createReportHandler } = await import('~/server/controllers/report.controller');
    await expect(
      createReportHandler({
        input: { type: 'commentV3', id: comment.sourceId, reason: 'Spam', details: {} } as never,
        ctx: reporter(),
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(filed()).toEqual([]);
  });
});

describe('the edit write', () => {
  it("takes the caller's first lock before the comment's row lock", async () => {
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue({
      status: 'Succeeded',
      triggeredLabels: [],
      result: {},
    } as never);
    const { comment } = await post('lock order');
    const { writeCommentEdit } = await import('~/server/services/commentv3/comment-write.service');
    const { getStoredComment, prismaRunner } = await import(
      '~/server/services/commentv3/write.service'
    );
    const stored = await getStoredComment(prismaRunner(dbMock.dbWrite as never), comment.sourceId);
    const seen: string[] = [];
    await writeCommentEdit({
      userId: AUTHOR,
      comment: stored!,
      content: '<p>lock order, edited</p>',
      beforeLock: async (tx) => {
        seen.push('first lock');
        const query = tx.$queryRawUnsafe.bind(tx);
        Object.assign(tx, {
          $queryRawUnsafe: (sql: string, ...params: unknown[]) => {
            if (/FOR UPDATE/.test(sql)) seen.push('row lock');
            return query(sql, ...params);
          },
        });
      },
    });
    expect(seen).toEqual(['first lock', 'row lock']);
  });
});

describe('comments named by their connector urn', () => {
  const ctxWith = (id: number) =>
    ({
      ...(ctxFor(id) as object),
      track: {
        commentEvent: vi.fn(async () => undefined),
        report: vi.fn(async () => undefined),
      },
      features: {},
    } as never);
  const reply = (parent: string, userId = OTHER) =>
    comments.postFeaturePageComment(ctxWith(userId), {
      requestId: `conn-reply-${++seq}`,
      subject: SUBJECT,
      parent,
      text: 'a reply',
    });
  const edit = (comment: string) =>
    comments.editFeaturePageComment(ctxWith(AUTHOR), {
      requestId: `conn-edit-${++seq}`,
      comment,
      text: 'edited',
    });
  const report = (comment: string) =>
    comments.reportFeaturePageComment(ctxWith(OTHER), { comment, reason: 'Spam' });
  const retract = (comment: string) =>
    comments.retractFeaturePageComment(ctxWith(AUTHOR), { requestId: `conn-retract`, comment });
  beforeAll(async () => {
    // Read by the blocked-by cache on a reply.
    await q(`DO $$ BEGIN CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');
             EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await q(`CREATE TABLE IF NOT EXISTS "UserEngagement"
             ("userId" int, "targetUserId" int, type "UserEngagementType")`);
  });
  beforeEach(() => {
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue({
      status: 'Succeeded',
      triggeredLabels: [],
      result: {},
    } as never);
    dbMock.dbWrite.report.create.mockClear();
    dbMock.dbWrite.report.create.mockResolvedValue({ id: 1 } as never);
  });

  it('the frame schemas take a connector comment urn, and no other connector entity', async () => {
    const { featurePageCommentEditSchema } = await import('~/server/schema/feature-pages.schema');
    const valid = (comment: string) =>
      featurePageCommentEditSchema.safeParse({ requestId: 'r', comment, text: 'hi' }).success;
    expect(valid(connUrn(7))).toBe(true);
    expect(valid(urnOf(7))).toBe(true);
    expect(valid('urn:conn.data.civitai.com:comments/x7')).toBe(false);
    expect(valid('urn:conn.data.civitai.com:comment-counts/0123456789abcdef01234567')).toBe(false);
  });

  it('reply, edit, report and retract a comment the frame names by its connector urn', async () => {
    const { comment: root } = await post('root by the author');
    const root$ = connUrn(root.sourceId);

    const { comment: answer } = await reply(root$);
    expect(answer).toMatchObject({ parent: root$, urn: connUrn(answer.sourceId) });
    const [{ parentId }] = await q<{ parentId: number }>(
      `SELECT "parentId" FROM "CommentV3" WHERE id = $1`,
      [answer.sourceId]
    );
    expect(parentId).toBe(root.sourceId);

    await expect(edit(root$)).resolves.toMatchObject({ comment: { urn: root$, text: 'edited' } });
    await scanClean(root.sourceId);

    await expect(report(root$)).resolves.toEqual({ comment: root$ });
    expect(dbMock.dbWrite.report.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ commentV3: { create: { commentId: root.sourceId } } }),
      })
    );

    await expect(retract(root$)).resolves.toEqual({ comment: root$ });
    expect(await isGone(root.sourceId)).toBe(true);
    // A resend of the retract answers the same.
    await expect(retract(root$)).resolves.toEqual({ comment: root$ });
  });

  it('still takes the platform urn the old mirror recorded for a comment it pushed', async () => {
    const { comment } = await post('pushed before the connector');
    const urn = urnOf(comment.sourceId);
    await q(`UPDATE "FeaturePageCommentMirror" SET urn = $2 WHERE "commentId" = $1`, [
      comment.sourceId,
      urn,
    ]);
    await expect(edit(urn)).resolves.toMatchObject({
      comment: { sourceId: comment.sourceId, text: 'edited' },
    });
    await scanClean(comment.sourceId);
    await expect(report(urn)).resolves.toEqual({ comment: urn });
  });

  it('refuses a connector urn naming a comment that is not a Feature Pages comment, mirror row or not', async () => {
    await q(
      `INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('model', 1) ON CONFLICT DO NOTHING`
    );
    const modelComment = async () => {
      const [{ id }] = await q<{ id: number }>(
        `INSERT INTO "CommentV3"("entityType", "entityId", "userId", content)
         VALUES ('model', 1, $1, 'not a feature page') RETURNING id`,
        [AUTHOR]
      );
      return id;
    };
    const bare = await modelComment();
    // A stray mirror row: the comment's own type still decides.
    const stray = await modelComment();
    await q(
      `INSERT INTO "FeaturePageCommentMirror"("commentId", "userId", "requestId") VALUES ($1, $2, 'stray')`,
      [stray, AUTHOR]
    );
    for (const id of [bare, stray]) {
      const urn = connUrn(id);
      await expect(reply(urn)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(edit(urn)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(report(urn)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(retract(urn)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    const [{ content }] = await q<{ content: string }>(
      `SELECT content FROM "CommentV3" WHERE id = $1`,
      [stray]
    );
    expect(content).toBe('not a feature page');
    expect(dbMock.dbWrite.report.create).not.toHaveBeenCalled();
  });
});

describe('the scan of a comment by an author outside the scam window', () => {
  /** Scans the comment's current text through the real intake, then records a clean verdict on it. */
  const scanAndClear = async (id: number) => {
    const { scanEntity } = await import('~/server/services/text-scan/submit');
    const { getTextScanProfile } = await import('~/server/services/text-scan/profiles');
    const { textScanTextHash } = await import('~/server/services/text-scan/prompt');
    const { submitWorkflow } = await import('@civitai/orchestration-client');
    vi.mocked(submitWorkflow).mockResolvedValue({ data: { id: `wf-${++seq}` } } as never);
    expect(await scanEntity({ entityType: 'CommentV3', entityId: id })).toEqual({
      status: 'submitted',
      workflowId: expect.any(String),
    });
    const subject = (await getTextScanProfile('CommentV3')!.load([id])).get(id);
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue({
      status: 'Succeeded',
      triggeredLabels: [],
      result: { version: 1, textHash: subject && textScanTextHash(subject) },
      updatedAt: new Date(),
    } as never);
  };

  // civitai/civitai#12487 dropped these from the scan, so the hold the edit and retract wait on
  // stayed unverified.
  it('is scanned on post and again on edit, and the hold clears once each verdict lands', async () => {
    dbMock.dbWrite.user.findMany.mockResolvedValue([] as never);
    dbMock.dbWrite.challengeJudge.findMany.mockResolvedValue([] as never);
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue(null as never);
    const { commentV3CsamHold } = await import('~/server/services/commentv3/review-hold');
    const { writeCommentEdit } = await import('~/server/services/commentv3/comment-write.service');
    const { getStoredComment, prismaRunner } = await import(
      '~/server/services/commentv3/write.service'
    );
    const { comment } = await post('from an established account', { unscanned: true });
    const id = comment.sourceId;
    await scanAndClear(id);
    expect(await commentV3CsamHold(id)).toBe('clear');

    // The FP edit checks this hold inside its transaction, which this harness's one connection
    // cannot serve, so the text changes through the write the FP edit makes.
    const stored = (await getStoredComment(prismaRunner(dbMock.dbWrite as never), id))!;
    await writeCommentEdit({ userId: AUTHOR, comment: stored, content: '<p>edited</p>' });
    expect(await commentV3CsamHold(id)).toBe('unverified');
    await scanAndClear(id);
    expect(await commentV3CsamHold(id)).toBe('clear');
  });
});
