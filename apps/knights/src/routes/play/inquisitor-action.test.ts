import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { KNIGHTS_VOTE_NSFW_LEVEL_REASON } from '@civitai/shared/new-order';
import {
  createQueueDb,
  SKILL_CHECK_GATE_READABLE,
  SKILL_CHECK_GATE_UNREADABLE,
} from '../../test/pglite-kysely';
import { lockImage, seedImage } from '../../test/seed';

const NOW = new Date('2026-12-15T12:00:00Z');
const MOD = 7;
const OTHER = 8;
const holder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('$lib/server/db', () => ({
  get db() {
    return holder.db;
  },
}));
vi.mock('$lib/server/smites/runtime', () => ({ feedSecret: () => 'secret', resetDeps: {} }));
vi.mock('$lib/server/queue/runtime', () => ({ queueDeps: { now: () => NOW } }));
vi.mock('$lib/server/skill-check/runtime', async () => {
  const { DEFAULT_SKILL_CHECKS } = await vi.importActual<
    typeof import('$lib/server/skill-check/config')
  >('$lib/server/skill-check/config');
  return { skillChecks: async () => ({ ...DEFAULT_SKILL_CHECKS, enabled: true }) };
});
vi.mock('$lib/server/image-url', () => ({ imageUrl: (key: string) => key }));
const skips = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('$lib/server/skip-runtime', () => ({
  get skipStore() {
    return skips.current;
  },
}));

const { sealItem, sealReview } = await import('$lib/server/feed-token');
const { memorySkipStore } = await import('$lib/server/skips');
type Store = ReturnType<typeof memorySkipStore>;
const { inquisitorActions, inquisitorLevel, inquisitorView } = await import('./inquisitor.server');

let pg: PGlite;
let db: Kysely<DB>;
const fetchMock = vi.fn<typeof fetch>();
process.env.AUTH_JWT_ISSUER = 'https://auth.example';
const TOKEN_URL = 'https://auth.example/api/auth/oauth/token';
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** The hub's answer to an exchange: a token for the moderator and the image asked for. */
const hubExchange = vi.fn(async (body: URLSearchParams) => {
  const claims = {
    sub: String(MOD),
    aud: body.get('resource'),
    client_id: 'knights',
    image_id: Number(body.get('image_id')),
  };
  return new Response(JSON.stringify({ access_token: `${b64({})}.${b64(claims)}.sig` }));
});

beforeAll(async () => {
  // The view runs the review read and the stats read at once, each in its own transaction; in prod each has its own
  // pool connection, so the harness hands its one connection to one transaction at a time.
  ({ pg, db } = await createQueueDb({ serialize: true }));
  holder.db = db;
});
afterAll(() => pg.close());
beforeEach(async () => {
  skips.current = memorySkipStore();
  process.env.CIVITAI_APP_URL = 'https://main.example';
  process.env.AUTH_CLIENT_ID = 'knights';
  process.env.AUTH_CLIENT_SECRET = 'client-secret';
  // `fetchMock` sees only the main app; the hub's exchange is answered here.
  vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) =>
    String(url) === TOKEN_URL
      ? hubExchange(new URLSearchParams(String(init?.body)))
      : fetchMock(url, init)
  );
  await pg.exec(
    `TRUNCATE "ModActivity","KnightsInquisitorVote","KnightsInquisitorReview","KnightsReferenceImage","KnightsQueueItem","Image","Post","Report","ImageReport","TagsOnImageDetails" RESTART IDENTITY CASCADE`
  );
});
afterEach(() => {
  fetchMock.mockReset();
  hubExchange.mockClear();
  delete process.env.AUTH_CLIENT_ID;
  delete process.env.AUTH_CLIENT_SECRET;
  vi.unstubAllGlobals();
  delete process.env.CIVITAI_APP_URL;
});

/** A written-back item at R with its review open, and `votes` already cast by other moderators. */
async function review(votes: { moderatorId: number; answer: string }[] = []) {
  await seedImage(pg, 1);
  await lockImage(pg, 1, { reason: KNIGHTS_VOTE_NSFW_LEVEL_REASON, level: 4 });
  await pg.query(
    `INSERT INTO "KnightsQueueItem" ("questionKey","imageId","source","minRank","votesNeeded","status","resolvedValue","appliedAt") VALUES ('knights.image.nsfwLevel',1,'t','Knight',3,'Resolved','4',$1)`,
    [NOW]
  );
  const id = (
    await pg.query<{ id: number }>(
      `INSERT INTO "KnightsInquisitorReview" ("queueItemId","imageId","questionKey","consensusValue") VALUES (1,1,'knights.image.nsfwLevel','4') RETURNING id`
    )
  ).rows[0].id;
  for (const v of votes)
    await pg.query(
      `INSERT INTO "KnightsInquisitorVote" ("reviewId","moderatorId","answer") VALUES ($1,$2,$3)`,
      [id, v.moderatorId, v.answer]
    );
  return id;
}

const call = (
  action: keyof typeof inquisitorActions,
  fields: Record<string, string>,
  user: Record<string, unknown> = { id: MOD, isModerator: true },
  sessionToken: string | undefined = 'mod-session'
) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return inquisitorActions[action]({
    request: new Request('http://knights.test/play', {
      method: 'POST',
      body,
      headers: { cookie: 'theme=dark; civ-token=cookie-session' },
    }),
    locals: { user, sessionToken },
  } as never);
};
const counts = async () => ({
  ...(
    await pg.query<{ votes: number; sent: number; open: number }>(
      `SELECT (SELECT count(*)::int FROM "KnightsInquisitorVote") AS votes,
              (SELECT count(*)::int FROM "KnightsQueueItem" WHERE status='Inquisitor') AS sent,
              (SELECT count(*)::int FROM "KnightsInquisitorReview" WHERE status='open') AS open`
    )
  ).rows[0],
  skips: (await (skips.current as Store).list(MOD)).length,
});

describe('inquisitor actions', () => {
  it.each(['inquisitorVote', 'sendToInquisitor', 'inquisitorSkip', 'inquisitorDismiss'] as const)(
    'refuses a player who is not a moderator with 403 and writes nothing (%s)',
    async (action) => {
      const id = await review();
      await expect(
        call(
          action,
          { token: sealReview('secret', MOD, id), answer: '4' },
          { id: MOD, isModerator: false }
        )
      ).rejects.toMatchObject({ status: 403 });
      expect(await counts()).toEqual({ votes: 0, sent: 0, skips: 0, open: 1 });
    }
  );

  it.each([
    ['a tampered token', () => 'x'.repeat(40)],
    ["another moderator's token", () => sealReview('secret', OTHER, 1)],
    ['a feed item token', () => sealItem('secret', MOD, { kind: 'queue', id: 1 })],
  ])('refuses %s with 400 and writes nothing', async (_label, token) => {
    await review();
    expect(await call('inquisitorVote', { token: token(), answer: '4' })).toMatchObject({
      status: 400,
    });
    expect(await call('inquisitorSkip', { token: token() })).toMatchObject({ status: 400 });
    expect(await call('inquisitorDismiss', { token: token() })).toMatchObject({ status: 400 });
    expect(await counts()).toEqual({ votes: 0, sent: 0, skips: 0, open: 1 });
  });

  it("writes an agreed new level through the main app with a token exchanged from the moderator's session, then confirms without a check", async () => {
    const id = await review([{ moderatorId: OTHER, answer: '8' }]);
    // The main app writes the ruling as the moderator, as its endpoint does.
    fetchMock.mockImplementation(async () => {
      await lockImage(pg, 1, { reason: 'moderator', level: 8 });
      await pg.query(
        `INSERT INTO "ModActivity" ("userId","activity","entityType","entityId","createdAt") VALUES ($1,'setNsfwLevel','image',1,$2)`,
        [MOD, NOW]
      );
      return new Response('{"count":1}', { status: 200 });
    });

    expect(
      await call('inquisitorVote', { token: sealReview('secret', MOD, id), answer: '8' })
    ).toMatchObject({
      reviewed: 'confirmed-no-check',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://main.example/api/mod/image/set-nsfw-level');
    expect(new Headers(init?.headers).has('cookie')).toBe(false);
    expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer /);
    const [exchanged] = hubExchange.mock.calls[0];
    expect(exchanged.get('subject_token')).toBe('mod-session');
    expect(exchanged.get('image_id')).toBe('1');
    // The moderators overruled the players' level: written to the image, but no skill check.
    expect((await pg.query(`SELECT pool,source,answer FROM "KnightsReferenceImage"`)).rows).toEqual(
      []
    );
  });

  it('exchanges the session the guard signed the moderator in with, never one read from the cookie header', async () => {
    const id = await review([{ moderatorId: OTHER, answer: '8' }]);
    fetchMock.mockResolvedValue(new Response('{}', { status: 403 }));
    await call(
      'inquisitorVote',
      { token: sealReview('secret', MOD, id), answer: '8' },
      { id: MOD, isModerator: true },
      'guard-session'
    );
    expect(hubExchange.mock.calls[0][0].get('subject_token')).toBe('guard-session');
  });

  it("writes an agreed level that keeps the image out of the pool, and says it won't be a skill check", async () => {
    const id = await review([{ moderatorId: OTHER, answer: '8' }]);
    // A tag that keeps an image out of the pool only at R or above.
    await pg.query(`INSERT INTO "TagsOnImageDetails" ("imageId","tagId") VALUES (1,5351)`);
    await lockImage(pg, 1, { reason: KNIGHTS_VOTE_NSFW_LEVEL_REASON, level: 2 });
    await pg.query(`UPDATE "KnightsInquisitorReview" SET "consensusValue"='2' WHERE id=$1`, [id]);
    fetchMock.mockImplementation(async () => {
      await lockImage(pg, 1, { reason: 'moderator', level: 8 });
      await pg.query(
        `INSERT INTO "ModActivity" ("userId","activity","entityType","entityId","createdAt") VALUES ($1,'setNsfwLevel','image',1,$2)`,
        [MOD, NOW]
      );
      return new Response('{"count":1}', { status: 200 });
    });

    expect(
      await call('inquisitorVote', { token: sealReview('secret', MOD, id), answer: '8' })
    ).toEqual({
      reviewed: 'confirmed-no-check',
      message: "Level updated; this image won't be used as a skill check.",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await pg.query(`SELECT "nsfwLevel" FROM "Image" WHERE id=1`)).rows).toEqual([
      { nsfwLevel: 8 },
    ]);
    expect(
      (
        await pg.query(
          `SELECT "userId",activity FROM "ModActivity" WHERE "entityType"='image' AND "entityId"=1`
        )
      ).rows
    ).toEqual([{ userId: MOD, activity: 'setNsfwLevel' }]);
    expect(
      (await pg.query(`SELECT status,"confirmedValue" FROM "KnightsInquisitorReview"`)).rows
    ).toEqual([{ status: 'confirmed', confirmedValue: '8' }]);
    expect(
      (await pg.query(`SELECT "moderatorId" FROM "KnightsInquisitorVote" ORDER BY 1`)).rows
    ).toEqual([{ moderatorId: MOD }, { moderatorId: OTHER }]);
    expect((await pg.query(`SELECT 1 FROM "KnightsReferenceImage"`)).rows).toEqual([]);
  });

  it('turns a refusal into a 409 with words for the moderator', async () => {
    const id = await review([
      { moderatorId: OTHER, answer: '4' },
      { moderatorId: 9, answer: '8' },
    ]);
    await pg.query(`UPDATE "KnightsInquisitorReview" SET status='split' WHERE id=$1`, [id]);
    expect(
      await call('inquisitorVote', { token: sealReview('secret', MOD, id), answer: '4' })
    ).toMatchObject({
      status: 409,
      data: { message: expect.stringContaining('closed') },
    });
  });

  it('tells the moderator when the image came under a hold and their vote was not recorded', async () => {
    const id = await review();
    await pg.query(`UPDATE "Image" SET "tosViolation"=true WHERE id=1`);
    expect(
      await call('inquisitorVote', { token: sealReview('secret', MOD, id), answer: '4' })
    ).toMatchObject({
      reviewed: 'excluded',
      message: expect.stringContaining('your vote was not recorded'),
    });
  });

  it.each([
    ['closed by another moderator', 'not-open', true],
    ['held by a hold that may lift', 'held', true],
    ['already voted on', 'already-voted', true],
    ['claimed by another moderator', 'claimed', true],
    ['unreadable for now', 'unavailable', false],
  ])(
    'after a refusal because the review was %s, says whether the page moves to the next one',
    async (_label, reason, next) => {
      const id = await review([{ moderatorId: OTHER, answer: '4' }]);
      if (reason === 'not-open')
        await pg.query(`UPDATE "KnightsInquisitorReview" SET status='split' WHERE id=$1`, [id]);
      if (reason === 'held') {
        await pg.query(`INSERT INTO "Report" ("id","status") VALUES (90,'Pending')`);
        await pg.query(`INSERT INTO "ImageReport" ("reportId","imageId") VALUES (90,1)`);
      }
      if (reason === 'already-voted')
        await pg.query(
          `INSERT INTO "KnightsInquisitorVote" ("reviewId","moderatorId","answer") VALUES ($1,$2,'4')`,
          [id, MOD]
        );
      if (reason === 'claimed')
        await pg.query(
          `UPDATE "KnightsInquisitorReview" SET "claimedBy"=9,"claimExpiresAt"=$1 WHERE id=$2`,
          [new Date(NOW.getTime() + 60_000), id]
        );
      if (reason === 'unavailable') await pg.exec(SKILL_CHECK_GATE_UNREADABLE);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        expect(
          await call('inquisitorVote', { token: sealReview('secret', MOD, id), answer: '4' })
        ).toMatchObject({
          status: 409,
          data: { next },
        });
      } finally {
        if (reason === 'unavailable') await pg.exec(SKILL_CHECK_GATE_READABLE);
      }
    }
  );

  it('sends a sealed review to the Inquisitors', async () => {
    const id = await review();
    expect(await call('sendToInquisitor', { token: sealReview('secret', MOD, id) })).toEqual({
      reviewed: 'sent',
    });
    expect(await counts()).toEqual({ votes: 0, sent: 1, skips: 0, open: 0 });
  });

  it('skips a sealed review for this moderator, leaving it open', async () => {
    const id = await review();
    expect(await call('inquisitorSkip', { token: sealReview('secret', MOD, id) })).toEqual({
      reviewed: 'skipped',
    });
    expect(await counts()).toEqual({ votes: 0, sent: 0, skips: 1, open: 1 });
    expect((await inquisitorView(MOD)).review).toBeFalsy();
    expect((await inquisitorView(OTHER)).review).toMatchObject({ token: expect.any(String) });
  });

  it('rules a sealed review out as a skill check and says so', async () => {
    const id = await review();
    expect(await call('inquisitorDismiss', { token: sealReview('secret', MOD, id) })).toEqual({
      reviewed: 'dismissed',
      message: 'Kept out of the skill checks. Here is the next one.',
    });
    expect(await counts()).toEqual({ votes: 0, sent: 0, skips: 0, open: 0 });
  });

  it.each(['inquisitorSkip', 'inquisitorDismiss'] as const)(
    'moves a moderator on to the next review when this one was closed meanwhile (%s)',
    async (action) => {
      const id = await review();
      await pg.query(`UPDATE "KnightsInquisitorReview" SET status='split' WHERE id=$1`, [id]);
      expect(await call(action, { token: sealReview('secret', MOD, id) })).toMatchObject({
        status: 409,
        data: { message: expect.stringContaining('closed'), next: true },
      });
    }
  );
});

describe('inquisitorView', () => {
  it('serves a review only at the level the moderator picked, and says what waits at each', async () => {
    await review(); // settled at R
    const atPg = await inquisitorView(MOD, '1');
    expect(atPg.level).toBe('1');
    expect(atPg.review).toBeFalsy();
    expect(atPg.stats.waitingByLevel).toMatchObject({ '1': 0, '4': 1 });
    expect((await inquisitorView(MOD, '4')).review).toMatchObject({ token: expect.any(String) });
  });

  it.each([
    ['4', '4'],
    ['32', null],
    ['all', null],
    [null, null],
  ])('reads ?level=%s as %s: only a rating level filters', (value, level) => {
    expect(inquisitorLevel(value)).toBe(level);
  });

  it('serves a moderator a review by sealed token, never by its id', async () => {
    await review();
    const view = await inquisitorView(MOD);
    expect(view.mode).toBe('inquisitor');
    expect(view.levels.map((l) => l.value)).toEqual(['1', '2', '4', '8', '16']);
    expect(JSON.stringify(view)).not.toMatch(/"reviewId"|"queueItemId"/);
    expect(view.review).toMatchObject({ token: expect.any(String) });
  });

  it('says the queue cannot load, instead of showing it empty, when the safety reads fail', async () => {
    await review();
    await pg.exec(SKILL_CHECK_GATE_UNREADABLE);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const view = await inquisitorView(MOD);
      expect(view).toMatchObject({ unreadable: true, review: false });
      expect(view.stats.waiting).toBeNull();
    } finally {
      await pg.exec(SKILL_CHECK_GATE_READABLE);
    }
  });
});
