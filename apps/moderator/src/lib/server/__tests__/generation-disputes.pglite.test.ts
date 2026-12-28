import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

/**
 * Ruling on a user's dispute of a blocked generation (docs/generation-review-plan.md, slice (c)),
 * through the dispute page's actions: an overturn claimed first and resumable, an uphold, an expired
 * close, and turning a user's disputes off. Only the orchestrator, the Buzz ledger and the
 * notifications service (fetch) and the database (PGlite, with the real migration) are stood in for.
 */

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));
vi.mock('$lib/server/db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));
const { logToAxiom } = vi.hoisted(() => ({ logToAxiom: vi.fn(async () => undefined) }));
vi.mock('../axiom', () => ({ logToAxiom }));
vi.mock('../redis', async () => (await import('../../../test/orchestrator-sign-in')).redisModule);
const { hubAnswer, orchestratorJwt, signIn, signInEnv, signOutAll } = await import(
  '../../../test/orchestrator-sign-in'
);

signInEnv();
process.env.ORCHESTRATOR_ACCESS_TOKEN = 'test-token';
process.env.BUZZ_ENDPOINT = 'https://buzz.example';

const { actions } = await import('../../../routes/generation/disputes/[id]/+page.server');
const { BLOB_ACTIONS } = await import('$lib/blob-actions');
const { WORKFLOW_REFUND } = await import('$lib/workflow-refund');
const { isGenerationDisputeRevoked } = await import('@civitai/shared/generation-dispute');
const {
  getDisputeHistory,
  getDraftAuthor,
  getGenerationDispute,
  getLastOverturnFailure,
  listGenerationDisputes,
} = await import('../generation-disputes.service');

const MIGRATION = join(
  import.meta.dirname,
  '../../../../../../packages/civitai-db-schema/prisma/migrations/20280123120000_generation_dispute/migration.sql'
);
const OWNER = 990004821;
const MOD = 990000090;
const ID = `${OWNER}-20261206183012345-k2xq`;
const BLUE = '0193a27b-e800-7000-8000-000000000011';

let db: PGlite;
const fetchMock = vi.fn();

/** What the orchestrator, ledger and notifications service were asked, in order. */
let blobMeta: Record<string, Record<string, string>>;
let workflowGone: boolean;
let workflowStatus: string;
let legs: unknown[];
let ledger: Map<string, { date: string; amount: number; details?: unknown }>;
let notifyStatus: number;
let notifications: {
  type: string;
  key: string;
  userId: number;
  details: Record<string, unknown>;
}[];

const workflow = () => ({
  id: ID,
  createdAt: '2026-12-06T18:30:12.345Z',
  status: workflowStatus,
  allowMatureContent: false,
  metadata: { params: { prompt: 'a dig site' } },
  transactions: { list: legs },
  steps: [
    {
      $type: 'imageGen',
      output: {
        images: [
          {
            id: 'a.png',
            url: 'https://blobs/a.png',
            available: true,
            nsfwLevel: 'x',
            blockedReason: 'MatureContent',
          },
          {
            id: 'b.png',
            url: 'https://blobs/b.png',
            available: true,
            nsfwLevel: 'x',
            blockedReason: 'MatureContent',
          },
        ],
      },
    },
  ],
});

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "User" (id INTEGER PRIMARY KEY, username TEXT, "bannedAt" TIMESTAMP,
      "deletedAt" TIMESTAMP, muted BOOLEAN NOT NULL DEFAULT false, "isModerator" BOOLEAN, meta JSONB);
    CREATE TABLE "Model" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE "ModelVersion" (id INTEGER PRIMARY KEY, "modelId" INTEGER NOT NULL, name TEXT NOT NULL, "baseModel" TEXT);
    CREATE TABLE "ModActivity" (id SERIAL PRIMARY KEY, "userId" INTEGER, activity TEXT NOT NULL,
      "entityType" TEXT, "entityId" INTEGER, details JSONB,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now());
    INSERT INTO "User" (id, username, meta) VALUES (${OWNER}, 'owner', '{"other":1}'), (${MOD}, 'mod', null);
  `);
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  await db.query(
    `INSERT INTO "GenerationDispute" (id, "userId", "workflowId", outputs, "userNote")
     VALUES (1, $1, $2, $3, 'a dig site, nothing explicit')`,
    [
      OWNER,
      ID,
      JSON.stringify([
        { id: 'a.png', blockedReason: 'MatureContent', nsfwLevel: 'x' },
        { id: 'b.png', blockedReason: 'MatureContent', nsfwLevel: 'x' },
      ]),
    ]
  );
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });

  // The client allows only a loopback endpoint in a test run; fetch is faked either way.
  process.env.NOTIFICATIONS_ENDPOINT = 'http://localhost:8787';
  process.env.NOTIFICATIONS_TOKEN = 'notify-token';
  blobMeta = { 'a.png': { 'nsfw-level': 'X' }, 'b.png': { 'nsfw-level': 'X' } };
  workflowGone = false;
  workflowStatus = 'Succeeded';
  legs = [{ type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE }];
  ledger = new Map();
  notifyStatus = 200;
  notifications = [];
  BLOB_ACTIONS.rerate.ready = true;
  WORKFLOW_REFUND.ready = true;

  fetchMock.mockReset();
  signOutAll();
  signIn(MOD);
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const hub = hubAnswer(String(url), MOD);
    if (hub) return hub;
    const u = new URL(String(url));
    if (u.origin === 'http://localhost:8787') {
      if (notifyStatus !== 200) return new Response('down', { status: notifyStatus });
      notifications.push(JSON.parse(String(init?.body)));
      return Response.json({});
    }
    if (u.origin === 'https://buzz.example') {
      // A credit: one row per external id, as the real ledger keeps.
      if (u.pathname === '/transaction' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        if (ledger.has(body.externalTransactionId)) return new Response('exists', { status: 409 });
        ledger.set(body.externalTransactionId, {
          date: '2026-12-16T12:00:00Z',
          amount: body.amount,
          details: body.details,
        });
        return Response.json({ transactionId: `t-${body.externalTransactionId}` });
      }
      const posted = /^\/transactions\/([^/]+)\/refund$/.exec(u.pathname)?.[1];
      if (posted && init?.method === 'POST') {
        if (!ledger.has(`refund-${posted}`))
          ledger.set(`refund-${posted}`, {
            date: '2026-12-16T12:00:00Z',
            amount: 300,
            details: JSON.parse(String(init.body)).details,
          });
        return Response.json({ transactionId: `r-${posted}` });
      }
      const row = ledger.get(decodeURIComponent(u.pathname.slice('/transactions/'.length)));
      return row ? Response.json(row) : new Response('', { status: 404 });
    }
    if (u.pathname.endsWith('/nsfw-level') && init?.method === 'PUT') {
      const blobId = decodeURIComponent(u.pathname.split('/')[4]);
      blobMeta[blobId] = {
        ...blobMeta[blobId],
        'nsfw-level': JSON.parse(String(init.body)).nsfwLevel.toUpperCase(),
      };
      return { ok: true, status: 204, body: null };
    }
    if (u.pathname.startsWith('/v1/manager/blobs/')) {
      const blobId = decodeURIComponent(u.pathname.slice('/v1/manager/blobs/'.length));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: 'https://originals.example/o',
          metadata: blobMeta[blobId] ?? {},
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ items: workflowGone ? [] : [workflow()], next: null }),
    };
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  BLOB_ACTIONS.rerate.ready = true;
  WORKFLOW_REFUND.ready = true;
  dbHandle.current = null;
  await db.close();
});

const ALL = {
  'user.generations.view': true,
  'generation.dispute.resolve': true,
  'generation.dispute.revoke': true,
  'generation.refund': true,
};
const act = (
  name: keyof typeof actions,
  fields: Record<string, string>,
  grants: Record<string, boolean> = ALL
) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return actions[name]({
    params: { id: '1' },
    locals: { user: { id: MOD }, grants },
    url: new URL(`https://mods.example/generation/disputes/1?/${name}`),
    request: new Request('https://mods.example/x', { method: 'POST', body }),
  } as never) as Promise<{
    status?: number;
    data?: { error?: string; field?: string };
    done?: string;
    warning?: string;
  }>;
};
const overturnWith = (fields: Record<string, string>) =>
  act('overturn', { 'level:a.png': 'pg13', 'level:b.png': 'r', ...fields });
const overturn = (grants?: Record<string, boolean>) =>
  act(
    'overturn',
    {
      'level:a.png': 'pg13',
      'level:b.png': 'r',
      resolvedReason: 'generation-misrated',
      message: 'It is a dig site.',
    },
    grants
  );
const row = async () =>
  (
    await db.query<{
      status: string;
      refunded: unknown;
      refundNote: string | null;
      resolvedReason: string | null;
      resolvingById: number | null;
    }>(
      `SELECT status, refunded, "refundNote", "resolvedReason", "resolvingById" FROM "GenerationDispute" WHERE id = 1`
    )
  ).rows[0];
const calls = (pred: (url: URL, init?: RequestInit) => boolean) =>
  fetchMock.mock.calls.filter(([url, init]) => pred(new URL(String(url)), init));
const rerates = () => calls((u, i) => u.pathname.endsWith('/nsfw-level') && i?.method === 'PUT');
const refunds = () => calls((u, i) => u.origin === 'https://buzz.example' && i?.method === 'POST');

describe('overturning a generation dispute', () => {
  it('re-rates each output, refunds the request once, tells the user, then closes it', async () => {
    expect(await overturn()).toMatchObject({ done: 'Overturned' });

    expect(rerates().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { nsfwLevel: 'pg13' },
      { nsfwLevel: 'r' },
    ]);
    expect(refunds()).toHaveLength(1);
    // A green-paid request (mature off): the output re-rated R stays hidden, and the user is told so.
    expect(notifications).toEqual([
      expect.objectContaining({
        type: 'generation-dispute-overturned',
        key: 'generation-dispute-overturned:1',
        userId: OWNER,
        details: expect.objectContaining({
          reasonLabel: 'Rated too high',
          message: 'It is a dig site.',
          released: 1,
          staysHidden: ['R'],
          refunded: { blue: 300 },
        }),
      }),
    ]);
    expect(await row()).toMatchObject({
      status: 'Overturned',
      refunded: { blue: 300 },
      resolvedReason: 'generation-misrated',
    });
    const activities = (
      await db.query<{ activity: string }>(`SELECT activity FROM "ModActivity" ORDER BY id`)
    ).rows.map((r) => r.activity);
    expect(activities).toEqual([
      'generationDispute:claimed',
      'generationOutput:rerate',
      'generationOutput:rerate',
      'generationWorkflow:refund',
      'generationDispute:overturn',
      'generationDispute:noticeSent',
    ]);
  });

  it('closes the ruling even when the user cannot be told, and says so to the moderator', async () => {
    notifyStatus = 503;
    expect(await overturn()).toMatchObject({
      done: 'Overturned',
      warning: expect.stringMatching(/could not be told/),
    });
    expect(await row()).toMatchObject({ status: 'Overturned', refunded: { blue: 300 } });
    expect(notifications).toEqual([]);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'generation-dispute-notify-failed' })
    );
    // Nothing is stuck to resume: a second overturn is refused, and pays nothing more.
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(refunds()).toHaveLength(1);
  });

  it('stays claimed after a failure before the close, and a resume finishes without paying twice', async () => {
    // The ledger takes the refund, then the read-back fails: nothing is closed or told.
    const answer = fetchMock.getMockImplementation()!;
    let readBackDown = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (readBackDown && String(url).startsWith('https://buzz.example') && !init?.method)
        return new Response('down', { status: 503 });
      if (String(url).startsWith('https://buzz.example') && init?.method === 'POST')
        readBackDown = true;
      return answer(url, init);
    });
    expect(await overturn()).toMatchObject({ status: 502 });
    expect(await row()).toMatchObject({ status: 'Resolving', resolvingById: MOD });
    expect(notifications).toEqual([]);

    // Another moderator cannot uphold a claimed overturn.
    expect(await act('uphold', { resolvedReason: 'generation-correctly-rated' })).toMatchObject({
      status: 409,
    });

    fetchMock.mockImplementation(answer);
    expect(await overturn()).toMatchObject({ done: 'Overturned' });
    expect(refunds()).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect((await row()).refunded).toEqual({ blue: 300 });
  });

  it('keeps what the moderator entered on the claim, records the failed attempt, and keeps it as a draft when released', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      new URL(String(url)).origin === 'https://buzz.example' && init?.method === 'POST'
        ? new Response('down', { status: 503 })
        : answer(url, init)
    );
    expect(
      await overturnWith({
        resolvedReason: 'generation-misrated',
        message: 'It is a dig site.',
        internalNotes: 'checked the full set',
      })
    ).toMatchObject({ status: 502 });
    const saved = async () =>
      (
        await db.query<{
          status: string;
          resolvedReason: string | null;
          resolvedMessage: string | null;
          internalNote: string | null;
          outputs: { id: string; overturnLevel?: string | null }[];
        }>(
          `SELECT status, "resolvedReason", "resolvedMessage", "internalNote", outputs FROM "GenerationDispute" WHERE id = 1`
        )
      ).rows[0];
    expect(await saved()).toMatchObject({
      status: 'Resolving',
      resolvedReason: 'generation-misrated',
      resolvedMessage: 'It is a dig site.',
      internalNote: 'checked the full set',
      outputs: [
        expect.objectContaining({ id: 'a.png', overturnLevel: 'pg13' }),
        expect.objectContaining({ id: 'b.png', overturnLevel: 'r' }),
      ],
    });
    const dispute = await getGenerationDispute(1);
    expect(await getLastOverturnFailure(dispute!)).toMatchObject({
      error: expect.stringMatching(/did not refund/),
    });

    // A failure from before the current claim is not this attempt's.
    await db.query(
      `UPDATE "GenerationDispute" SET "resolvingAt" = now() + interval '1 minute' WHERE id = 1`
    );
    expect(await getLastOverturnFailure((await getGenerationDispute(1))!)).toBeNull();

    // Released, the draft stays for the next moderator; nothing of it is shown to the user yet.
    expect(await act('releaseClaim', {})).toMatchObject({ done: 'Pending' });
    expect(await saved()).toMatchObject({
      status: 'Pending',
      resolvedMessage: 'It is a dig site.',
      outputs: [expect.objectContaining({ overturnLevel: 'pg13' }), expect.anything()],
    });
    expect(await getLastOverturnFailure((await getGenerationDispute(1))!)).toBeNull();
  });

  it('saves a draft of the overturn without starting it, only while no one else is overturning', async () => {
    // Nothing entered yet: no draft to credit to anyone, whatever the log says.
    await db.query(
      `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId") VALUES ($1, 'generationDispute:claimed', 'generationDispute', 1)`,
      [MOD]
    );
    expect(await getDraftAuthor((await getGenerationDispute(1))!)).toBeNull();

    expect(
      await act('saveOverturnDraft', {
        'level:a.png': 'pg13',
        'level:b.png': 'nonsense',
        resolvedReason: 'generation-correctly-rated', // an uphold reason: dropped, not kept
        message: 'Thanks for flagging it.',
        internalNotes: 'half done',
      })
    ).toMatchObject({ done: 'draft' });
    const saved = (
      await db.query<{
        status: string;
        resolvedReason: string | null;
        resolvedMessage: string | null;
        internalNote: string | null;
        outputs: { id: string; overturnLevel?: string | null }[];
      }>(
        `SELECT status, "resolvedReason", "resolvedMessage", "internalNote", outputs FROM "GenerationDispute" WHERE id = 1`
      )
    ).rows[0];
    expect(saved).toMatchObject({
      status: 'Pending',
      resolvedReason: null,
      resolvedMessage: 'Thanks for flagging it.',
      internalNote: 'half done',
      outputs: [
        expect.objectContaining({ id: 'a.png', overturnLevel: 'pg13' }),
        expect.objectContaining({ id: 'b.png', overturnLevel: null }),
      ],
    });
    expect(rerates()).toEqual([]);
    expect(refunds()).toEqual([]);
    // Who saved it shows on the form and in the history.
    expect(await getDraftAuthor((await getGenerationDispute(1))!)).toMatchObject({
      moderatorId: MOD,
      by: 'mod',
    });
    expect((await getDisputeHistory((await getGenerationDispute(1))!))[0]).toMatchObject({
      text: 'Saved an overturn draft',
      by: 'mod',
    });

    // The moderator's own claim takes a draft, as does one gone stale.
    for (const [holder, age] of [
      [MOD, '0 minutes'],
      [5, '10 minutes'],
    ] as const) {
      await db.query(
        `UPDATE "GenerationDispute" SET status = 'Resolving', "resolvingById" = $1, "resolvingAt" = now() - $2::interval WHERE id = 1`,
        [holder, age]
      );
      expect(await act('saveOverturnDraft', { message: `mine ${holder}` })).toMatchObject({
        done: 'draft',
      });
    }

    // Another moderator's live overturn is theirs: no draft over it.
    await db.query(
      `UPDATE "GenerationDispute" SET status = 'Resolving', "resolvingById" = 5, "resolvingAt" = now() WHERE id = 1`
    );
    expect(await act('saveOverturnDraft', { message: 'x' })).toMatchObject({ status: 409 });
  });

  it('keeps every step in the history, newest first, failed attempts included', async () => {
    const answer = fetchMock.getMockImplementation()!;
    let refundDown = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      refundDown &&
      new URL(String(url)).origin === 'https://buzz.example' &&
      init?.method === 'POST'
        ? new Response('down', { status: 503 })
        : answer(url, init)
    );
    expect(await overturn()).toMatchObject({ status: 502 });
    refundDown = false;
    expect(await overturn()).toMatchObject({ done: 'Overturned' });

    const history = await getDisputeHistory((await getGenerationDispute(1))!);
    expect(history.map((e) => e.text)).toEqual([
      'The user was told (overturned)',
      'Overturned (Rated too high)',
      'Refunded 300 blue',
      'Resumed the overturn',
      expect.stringMatching(/^Overturn attempt failed: The Buzz service did not refund/),
      'Re-rated 2 outputs: #1 X → PG13, #2 X → R',
      'Started an overturn (claimed it)',
      'Filed the dispute: “a dig site, nothing explicit”',
    ]);
    expect(history[0].by).toBe('mod');
    expect(history.at(-1)?.by).toBe('owner');
    expect(history.find((e) => e.text.startsWith('Overturn attempt failed'))?.tone).toBe('error');
  });

  it("refunds the released outputs' share, once, even across a resume", async () => {
    // a.png to PG-13 is released; b.png to R stays hidden (this request allows no mature results):
    // 1 of its 2 outputs, so half of the 300 blue.
    const answer = fetchMock.getMockImplementation()!;
    // The credit lands, then the ledger cannot be read back: left claimed, to resume.
    let readBackDown = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = new URL(String(url));
      if (readBackDown && u.pathname.startsWith('/transactions/generation-refund') && !init?.method)
        return new Response('down', { status: 503 });
      const res = await answer(url, init);
      if (init?.method === 'POST' && u.pathname === '/transaction') readBackDown = true;
      return res;
    });
    const shareFields = {
      resolvedReason: 'generation-misrated',
      message: 'It is a dig site.',
      refundChoice: 'share',
    };
    expect(await overturnWith(shareFields)).toMatchObject({ status: 502 });
    readBackDown = false;
    fetchMock.mockImplementation(answer);
    expect(await overturnWith(shareFields)).toMatchObject({ done: 'Overturned' });
    expect(refunds()).toHaveLength(1);
    expect(JSON.parse(String(refunds()[0][1]?.body))).toMatchObject({
      amount: 150,
      details: { disputeId: 1, refundChoice: 'share' },
    });
    expect((await row()).refunded).toEqual({ blue: 150 });
  });

  it('refunds a set amount, or nothing with a reason that stays in the history', async () => {
    expect(
      await overturnWith({ resolvedReason: 'generation-misrated', refundChoice: 'none' })
    ).toMatchObject({ status: 400 });
    // An earlier refund from the request view already gave some back.
    ledger.set(`generation-refund:${ID}:blue:1`, {
      date: '2026-12-15T12:00:00Z',
      amount: 100,
      details: { idempotencyKey: 'submission:earlier' },
    });
    expect(
      await overturnWith({
        resolvedReason: 'generation-misrated',
        refundChoice: 'none',
        noRefundReason: 'Generated with a free promotion',
      })
    ).toMatchObject({ done: 'Overturned' });
    expect(refunds()).toEqual([]);
    // Nothing given back by this decision, whatever the request already had back from elsewhere.
    expect((await row()).refunded).toEqual({});
    const history = await getDisputeHistory((await getGenerationDispute(1))!);
    expect(history.map((e) => e.text)).toContain(
      'Overturned (Rated too high), no refund: Generated with a free promotion'
    );
  });

  it('on a resume, refunds only the accounts an earlier attempt did not pay', async () => {
    legs = [
      { type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE },
      {
        type: 'Debit',
        amount: 50,
        accountType: 'Yellow',
        id: '0193a27b-e800-7000-8000-000000000022',
      },
    ];
    const answer = fetchMock.getMockImplementation()!;
    let yellowDown = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (yellowDown && init?.method === 'POST' && String(init.body).includes(':yellow:'))
        return new Response('down', { status: 503 });
      return answer(url, init);
    });
    expect(await overturn()).toMatchObject({ status: 502 });
    yellowDown = false;
    expect(await overturn()).toMatchObject({ done: 'Overturned' });
    expect((await row()).refunded).toEqual({ blue: 300, yellow: 50 });
    // Blue once, yellow once (its first try was refused before landing).
    const landed = refunds().filter(([, init]) => !String(init?.body).includes('"down"'));
    expect(
      new Set(landed.map(([, init]) => JSON.parse(String(init?.body)).externalTransactionId))
    ).toEqual(new Set([`generation-refund:${ID}:blue:1`, `generation-refund:${ID}:yellow:1`]));
  });

  it('resumes a set amount on the parts it first planned, never more in total', async () => {
    legs = [
      { type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE },
      {
        type: 'Debit',
        amount: 50,
        accountType: 'Yellow',
        id: '0193a27b-e800-7000-8000-000000000022',
      },
    ];
    const answer = fetchMock.getMockImplementation()!;
    let yellowDown = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (yellowDown && init?.method === 'POST' && String(init.body).includes(':yellow:'))
        return new Response('down', { status: 503 });
      return answer(url, init);
    });
    const fields = {
      resolvedReason: 'generation-misrated',
      refundChoice: 'custom',
      refundAmount: '70',
    };
    expect(await overturnWith(fields)).toMatchObject({ status: 502 });
    yellowDown = false;
    expect((await getDraftAuthor((await getGenerationDispute(1))!))?.refund).toMatchObject({
      choice: 'custom',
      amount: 70,
    });
    // A refund already started keeps its choice: a resume asking for none still finishes it, so the
    // user is never told "no refund" after Buzz was sent.
    expect(
      await overturnWith({ ...fields, refundChoice: 'none', noRefundReason: 'changed' })
    ).toMatchObject({ done: 'Overturned', warning: expect.stringMatching(/already started/) });
    // 60 blue then 10 yellow: the 70 the moderator chose, not a fresh split of what was left.
    expect((await row()).refunded).toEqual({ blue: 60, yellow: 10 });
    expect(notifications.at(-1)?.details).toMatchObject({ refunded: { blue: 60, yellow: 10 } });
  });

  it('says so when a resume sent another set amount than the one that started', async () => {
    legs = [
      { type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE },
      {
        type: 'Debit',
        amount: 50,
        accountType: 'Yellow',
        id: '0193a27b-e800-7000-8000-000000000022',
      },
    ];
    const answer = fetchMock.getMockImplementation()!;
    let yellowDown = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (yellowDown && init?.method === 'POST' && String(init.body).includes(':yellow:'))
        return new Response('down', { status: 503 });
      return answer(url, init);
    });
    const fields = {
      resolvedReason: 'generation-misrated',
      refundChoice: 'custom',
      refundAmount: '70',
    };
    expect(await overturnWith(fields)).toMatchObject({ status: 502 });
    yellowDown = false;
    // Resumed with 50 instead of 70: the 70 that already started is finished, and the moderator is warned.
    expect(await overturnWith({ ...fields, refundAmount: '50' })).toMatchObject({
      done: 'Overturned',
      warning: expect.stringMatching(/a set amount of 70 Buzz/),
    });
    expect((await row()).refunded).toEqual({ blue: 60, yellow: 10 });
  });

  it('resumes a refund that already sent everything, though the form offers no choice', async () => {
    const answer = fetchMock.getMockImplementation()!;
    let closeFails = true;
    // The credit lands, then the read-back fails, so the row stays claimed with its refund paid.
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = new URL(String(url));
      if (
        closeFails &&
        u.origin === 'https://buzz.example' &&
        init?.method !== 'POST' &&
        ledger.has(`generation-refund:${ID}:blue:1`)
      )
        return new Response('down', { status: 503 });
      return answer(url, init);
    });
    const fields = { resolvedReason: 'generation-misrated', refundChoice: 'share' };
    expect(await overturnWith(fields)).toMatchObject({ status: 502 });
    closeFails = false;
    // The page sends the started choice back as hidden fields: the resume finishes with no warning.
    const resumed = await overturnWith(fields);
    expect(resumed).toMatchObject({ done: 'Overturned' });
    expect(resumed.warning).toBeUndefined();
    expect(refunds().filter(([, i]) => String(i?.body).includes('generation-refund'))).toHaveLength(
      1
    );
  });

  it('stays claimed when another refund of the request lands first, to resume', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && new URL(String(url)).pathname === '/transaction')
        ledger.set(`generation-refund:${ID}:blue:1`, {
          date: '2026-12-16T12:00:00Z',
          amount: 300,
          details: { refundAttemptId: 'someone-else', idempotencyKey: 'submission:x' },
        });
      return answer(url, init);
    });
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(await row()).toMatchObject({ status: 'Resolving' });
  });

  it('refunds a set amount, split by what is left', async () => {
    expect(
      await overturnWith({
        resolvedReason: 'generation-misrated',
        refundChoice: 'custom',
        refundAmount: '120',
      })
    ).toMatchObject({ done: 'Overturned' });
    expect((await row()).refunded).toEqual({ blue: 120 });
  });

  it("groups one overturn's re-rates into one history line", async () => {
    expect(
      await act('overturn', {
        'level:a.png': 'r',
        'level:b.png': 'r',
        resolvedReason: 'generation-misrated',
      })
    ).toMatchObject({ done: 'Overturned' });
    const history = await getDisputeHistory((await getGenerationDispute(1))!);
    expect(history.filter((e) => e.text.startsWith('Re-rated')).map((e) => e.text)).toEqual([
      'Re-rated 2 outputs: X → R',
    ]);
  });

  it('starts a new re-rate line for another moderator, a later action, or a second change', async () => {
    const rerate = (userId: number, blobId: string, from: string, to: string, at: string) =>
      db.query(
        `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", details, "createdAt")
         VALUES ($1, 'generationOutput:rerate', 'user', $2, $3, $4)`,
        [userId, OWNER, JSON.stringify({ workflowId: ID, blobId, from, to }), at]
      );
    await db.query(`INSERT INTO "User" (id, username) VALUES (5, 'other-mod')`);
    await rerate(MOD, 'a.png', 'x', 'r', '2026-12-18T10:00:00Z');
    await rerate(MOD, 'b.png', 'x', 'r', '2026-12-18T10:00:10Z');
    // The same output changed again moments later: its own line.
    await rerate(MOD, 'a.png', 'r', 'pg13', '2026-12-18T10:00:20Z');
    // Another moderator, then a later action of the first, then a served output not in the dispute.
    await rerate(5, 'b.png', 'r', 'pg', '2026-12-18T10:00:30Z');
    await rerate(MOD, 'served-output-9.png', 'pg', 'r', '2026-12-18T10:05:00Z');
    // The same moderator again, minutes later: another action.
    await rerate(MOD, 'served-output-10.png', 'pg', 'x', '2026-12-18T10:07:00Z');
    const lines = (await getDisputeHistory((await getGenerationDispute(1))!))
      .filter((e) => e.text.startsWith('Re-rated'))
      .map((e) => `${e.by}: ${e.text}`);
    expect(lines).toEqual([
      'mod: Re-rated output served-o…: PG → X',
      'mod: Re-rated output served-o…: PG → R',
      'other-mod: Re-rated output #2: R → PG',
      'mod: Re-rated output #1: R → PG13',
      'mod: Re-rated 2 outputs: X → R',
    ]);
  });

  it('does not close a dispute another moderator has taken over since the refund', async () => {
    const answer = fetchMock.getMockImplementation()!;
    let refunded = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const res = await answer(url, init);
      if (String(url).startsWith('https://buzz.example') && init?.method === 'POST')
        refunded = true;
      // The ledger read-back after the refund: meanwhile a stale-claim takeover happened.
      else if (refunded && String(url).startsWith('https://buzz.example'))
        await db.query(
          `UPDATE "GenerationDispute" SET "resolvingById" = 990000091, "resolvingAt" = now()`
        );
      return res;
    });
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(await row()).toMatchObject({ status: 'Resolving', resolvingById: 990000091 });
    expect(notifications).toEqual([]);
  });

  it('loses the claim to an uphold that landed between its read and its claim', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      // Another moderator upholds while this overturn reads the blob records.
      if (String(url).includes('/v1/manager/blobs/b.png') && !init?.method)
        await db.query(`UPDATE "GenerationDispute" SET status = 'Upheld' WHERE id = 1`);
      return answer(url, init);
    });
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(await row()).toMatchObject({ status: 'Upheld' });
    expect(rerates()).toEqual([]);
    expect(refunds()).toEqual([]);
  });

  it('writes no re-rate for an output already at the picked level', async () => {
    blobMeta['a.png'] = { 'nsfw-level': 'PG13' };
    expect(await overturn()).toMatchObject({ done: 'Overturned' });
    expect(rerates().map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/v1/manager/blobs/b.png/nsfw-level',
    ]);
  });

  it('records what the request got back by the ledger, a refund from before included', async () => {
    // Refunded from the request view before the overturn: this call refunds nothing more.
    ledger.set(`refund-${BLUE}`, { date: '2026-12-15T12:00:00Z', amount: 300 });
    expect(await overturn()).toMatchObject({ done: 'Overturned' });
    expect(refunds()).toEqual([]);
    expect((await row()).refunded).toEqual({ blue: 300 });
  });

  it('stays claimed when the Buzz service fails, and resumes', async () => {
    const answer = fetchMock.getMockImplementation()!;
    let down = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      down && String(url).startsWith('https://buzz.example') && init?.method === 'POST'
        ? new Response('down', { status: 500 })
        : answer(url, init)
    );
    expect(await overturn()).toMatchObject({ status: 502 });
    expect(await row()).toMatchObject({ status: 'Resolving' });
    expect(notifications).toEqual([]);
    down = false;
    expect(await overturn()).toMatchObject({ done: 'Overturned' });
    expect((await row()).refunded).toEqual({ blue: 300 });
  });

  it('never touches a claim another moderator holds, until it is stale', async () => {
    await db.query(
      `UPDATE "GenerationDispute" SET status = 'Resolving', "resolvingById" = 990000091, "resolvingAt" = now()`
    );
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(await act('releaseClaim', {})).toMatchObject({ status: 409 });
    await db.query(`UPDATE "GenerationDispute" SET "resolvingAt" = now() - interval '6 minutes'`);
    expect(await overturn()).toMatchObject({ done: 'Overturned' });
  });

  it('stops before the refund once its claim is released from under it', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      // Another moderator takes the row back while the re-rates run.
      if (String(url).endsWith('/b.png/nsfw-level'))
        await db.query(`UPDATE "GenerationDispute" SET status = 'Pending'`);
      return answer(url, init);
    });
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(refunds()).toEqual([]);
    expect(notifications).toEqual([]);
  });

  it('never says "no refund" when the ledger cannot be read back, and keeps the internal note', async () => {
    const answer = fetchMock.getMockImplementation()!;
    let ledgerDown = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (ledgerDown && String(url).startsWith('https://buzz.example') && !init?.method)
        return new Response('down', { status: 503 });
      if (String(url).startsWith('https://buzz.example') && init?.method === 'POST')
        ledgerDown = true;
      return answer(url, init);
    });
    expect(await overturn()).toMatchObject({ status: 502 });
    expect(notifications).toEqual([]);
    expect(await row()).toMatchObject({ status: 'Resolving' });
    ledgerDown = false;
    fetchMock.mockImplementation(answer);
    expect(
      await act('overturn', {
        'level:a.png': 'pg13',
        'level:b.png': 'r',
        resolvedReason: 'other',
        internalNotes: 'Scanner misread the dig site.',
      })
    ).toMatchObject({ done: 'Overturned' });
    const closed = (
      await db.query<{ internalNote: string; refunded: unknown }>(
        `SELECT "internalNote", refunded FROM "GenerationDispute" WHERE id = 1`
      )
    ).rows[0];
    expect(closed).toEqual({
      internalNote: 'Scanner misread the dig site.',
      refunded: { blue: 300 },
    });
  });

  it('refuses when a sibling output is under child-safety review, or the read carried no charges', async () => {
    let sibling = 'tos';
    const withSibling = () => ({
      ...workflow(),
      steps: [
        {
          ...workflow().steps[0],
          output: {
            images: [
              ...workflow().steps[0].output.images,
              {
                id: 'c.png',
                url: 'https://blobs/c.png',
                available: false,
                nsfwLevel: 'pg',
                blockedReason: sibling,
              },
            ],
          },
        },
      ],
    });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      new URL(String(url)).pathname === '/v1/manager/workflows'
        ? { ok: true, status: 200, json: async () => ({ items: [withSibling()], next: null }) }
        : answer(url, init)
    );
    blobMeta['c.png'] = { review: 'csam' };
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(await row()).toMatchObject({ status: 'Pending', resolvingById: null });

    // A sibling the orchestrator itself blocks for child safety: refused without asking its record.
    blobMeta['c.png'] = {};
    sibling = 'ChildReference';
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(calls((u) => u.pathname === '/v1/manager/blobs/c.png')).toHaveLength(1);
    sibling = 'tos';

    fetchMock.mockImplementation(answer);
    legs = undefined as never;
    const noCharges = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      new URL(String(url)).pathname === '/v1/manager/workflows'
        ? {
            ok: true,
            status: 200,
            json: async () => ({ items: [{ ...workflow(), transactions: undefined }], next: null }),
          }
        : noCharges(url, init)
    );
    expect(await overturn()).toMatchObject({ status: 502 });
    expect(await row()).toMatchObject({ status: 'Pending' });
  });

  it('fails closed when a sibling output cannot be confirmed clear, and reads every record as the moderator', async () => {
    const answer = fetchMock.getMockImplementation()!;
    let siblingRead: { status: number; metadata?: Record<string, string> } = { status: 200 };
    let siblingLevel: string | undefined = 'pg';
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/manager/workflows')
        return {
          ok: true,
          status: 200,
          json: async () => {
            const w = workflow();
            w.steps[0].output.images.push({
              id: 'e.png',
              url: 'https://blobs/e.png',
              available: true,
              nsfwLevel: siblingLevel,
            } as never);
            return { items: [w], next: null };
          },
        };
      if (path === '/v1/manager/blobs/e.png')
        return {
          ok: siblingRead.status < 300,
          status: siblingRead.status,
          json: async () => ({
            url: 'https://originals.example/o',
            metadata: siblingRead.metadata,
          }),
          body: null,
        };
      return answer(url, init);
    });

    // No metadata, an empty record, a record without its scan's metadata, a refused read: none of them
    // is a clear record. A gone blob is refused for good, with its own reason.
    const incomplete: (typeof siblingRead)[] = [
      { status: 200 },
      { status: 200, metadata: {} },
      { status: 200, metadata: { 'Content-Type': 'image/png' } },
    ];
    for (const read of incomplete) {
      siblingRead = read;
      expect(await overturn()).toMatchObject({
        status: 409,
        data: { error: expect.stringMatching(/incomplete/i) },
      });
      expect(await row()).toMatchObject({ status: 'Pending', resolvingById: null });
    }
    // An unreadable record is worth another try.
    siblingRead = { status: 503 };
    expect(await overturn()).toMatchObject({
      status: 502,
      data: { error: expect.stringMatching(/could not confirm.*try again/i) },
    });
    expect(await row()).toMatchObject({ status: 'Pending', resolvingById: null });
    siblingRead = { status: 404 };
    expect(await overturn()).toMatchObject({
      status: 409,
      data: { error: expect.stringMatching(/no longer exists/i) },
    });
    expect(await row()).toMatchObject({ status: 'Pending', resolvingById: null });
    expect(rerates()).toEqual([]);
    expect(refunds()).toEqual([]);

    // An unrated output has no rating on either side: its record is complete without one, but not
    // without any metadata at all.
    siblingLevel = undefined;
    siblingRead = { status: 200, metadata: {} };
    expect(await overturn()).toMatchObject({ status: 409 });
    siblingRead = { status: 200, metadata: { 'Content-Type': 'image/png' } };
    expect(await overturn()).toMatchObject({ done: 'Overturned' });
    const blobReads = calls((u, i) => u.pathname.startsWith('/v1/manager/blobs/') && !i?.method);
    expect(blobReads.length).toBeGreaterThan(0);
    for (const [, init] of blobReads)
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        `Bearer ${orchestratorJwt(MOD)}`
      );
  });

  it("refuses when a served output's own record is a child-safety block the workflow lacks", async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      new URL(String(url)).pathname === '/v1/manager/workflows'
        ? {
            ok: true,
            status: 200,
            json: async () => {
              const w = workflow();
              w.steps[0].output.images.push({
                id: 'd.png',
                url: 'https://blobs/d.png',
                available: true,
                nsfwLevel: 'pg',
              } as never);
              return { items: [w], next: null };
            },
          }
        : answer(url, init)
    );
    blobMeta['d.png'] = { 'blocked-reason': 'Bestiality' };
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(await row()).toMatchObject({ status: 'Pending' });
    expect(refunds()).toEqual([]);
  });

  it('sends a moderator whose sign-in lapsed mid-overturn to sign in, and keeps the claim', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/nsfw-level') && init?.method === 'PUT') {
        signOutAll();
        return { ok: false, status: 401, body: null };
      }
      return answer(url, init);
    });
    const thrown = await overturn().catch((e: unknown) => e);
    expect(thrown).toMatchObject({ status: 303 });
    expect(await row()).toMatchObject({ status: 'Resolving' });
    expect(refunds()).toEqual([]);
  });

  it('says the ledger has no such charge, rather than to try again, and stays resumable', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      new URL(String(url)).origin === 'https://buzz.example' && init?.method === 'POST'
        ? new Response('Not Found', { status: 404 })
        : answer(url, init)
    );
    expect(await overturn()).toMatchObject({
      status: 502,
      data: { error: expect.stringMatching(/no such transaction.*BUZZ_ENDPOINT/) },
    });
    expect(await row()).toMatchObject({ status: 'Resolving', refunded: null });
  });

  it('refuses to refund a request still running, before re-rating or claiming anything', async () => {
    workflowStatus = 'Processing';
    expect(await overturn()).toMatchObject({
      status: 409,
      data: { error: expect.stringMatching(/still running/) },
    });
    expect(await row()).toMatchObject({ status: 'Pending', resolvingById: null });
    expect(rerates()).toEqual([]);
    expect(refunds()).toEqual([]);
    // Overturned without a refund, it closes: there is nothing to give back twice.
    expect(
      await overturnWith({
        resolvedReason: 'generation-misrated',
        refundChoice: 'none',
        noRefundReason: 'Still running',
      })
    ).toMatchObject({ done: 'Overturned' });
    expect(refunds()).toEqual([]);
  });

  it('overturns a request it cannot refund without a refund, and says why', async () => {
    legs = [{ type: 'Debit', amount: 300, accountType: 'Blue', id: 'fund-12' }];
    expect(await overturn()).toMatchObject({ done: 'Overturned' });
    expect(refunds()).toEqual([]);
    expect(await row()).toMatchObject({ status: 'Overturned', refundNote: expect.any(String) });
    expect(notifications[0].details).toMatchObject({ refundNote: expect.any(String) });
  });

  it('never claims a request with a child-safety record on an output', async () => {
    blobMeta['b.png'] = { 'nsfw-level': 'X', review: 'csam' };
    expect(await overturn()).toMatchObject({ status: 409 });
    expect(await row()).toMatchObject({ status: 'Pending', resolvingById: null });
    expect(rerates()).toEqual([]);
    expect(refunds()).toEqual([]);
  });

  it('refuses while the re-rate or refund switch is off, without the money permission, or a level short', async () => {
    WORKFLOW_REFUND.ready = false;
    expect(await overturn()).toMatchObject({ status: 409 });
    WORKFLOW_REFUND.ready = true;
    expect(
      await overturn({ 'user.generations.view': true, 'generation.dispute.resolve': true })
    ).toMatchObject({ status: 403 });
    expect(
      await act('overturn', { 'level:a.png': 'pg', resolvedReason: 'generation-misrated' })
    ).toMatchObject({ status: 400 });
    expect(await row()).toMatchObject({ status: 'Pending' });
    expect(rerates()).toEqual([]);
  });
});

describe('upholding, expiring and revoking', () => {
  it('upholds with a reason the user is told, writing nothing to the orchestrator', async () => {
    expect(await act('uphold', {})).toMatchObject({ status: 400 });
    expect(
      await act('uphold', { resolvedReason: 'generation-above-buzz-limit', message: 'It is X.' })
    ).toMatchObject({ done: 'Upheld' });
    expect(rerates()).toEqual([]);
    expect(refunds()).toEqual([]);
    expect(notifications).toEqual([
      expect.objectContaining({
        type: 'generation-dispute-upheld',
        details: { reasonLabel: 'Above what this Buzz type allows', message: 'It is X.' },
      }),
    ]);
    expect(await act('uphold', { resolvedReason: 'generation-correctly-rated' })).toMatchObject({
      status: 409,
    });
  });

  it("marks a missing reason as the reason field's, so the page shows it there", async () => {
    expect(await act('uphold', { resolvedReason: '' })).toMatchObject({
      status: 400,
      data: { field: 'reason' },
    });
    expect(await overturnWith({ resolvedReason: '' })).toMatchObject({
      status: 400,
      data: { field: 'reason' },
    });
    expect(await row()).toMatchObject({ status: 'Pending' });
  });

  it('upholds even when the user cannot be told, and says so to the moderator', async () => {
    notifyStatus = 503;
    expect(await act('uphold', { resolvedReason: 'generation-correctly-rated' })).toMatchObject({
      done: 'Upheld',
      warning: expect.stringMatching(/could not be told/),
    });
    expect(await row()).toMatchObject({ status: 'Upheld' });
    expect(
      (await getDisputeHistory((await getGenerationDispute(1))!)).slice(0, 2).map((e) => e.text)
    ).toEqual(['The user could not be told (upheld)', 'Upheld (Correctly rated)']);
  });

  it('closes a dispute as expired only once the orchestrator no longer has its request', async () => {
    expect(await act('expire', {})).toMatchObject({ status: 409 });
    // An overturn's released draft is on the row; an expired ruling must not carry it to the user.
    await db.query(
      `UPDATE "GenerationDispute" SET "resolvedReason" = 'generation-misrated', "resolvedMessage" = 'draft', "internalNote" = 'for the overturn' WHERE id = 1`
    );
    workflowGone = true;
    expect(await act('expire', {})).toMatchObject({ done: 'Expired' });
    expect(notifications.map((n) => n.type)).toEqual(['generation-dispute-expired']);
    expect(
      (
        await db.query(
          `SELECT "resolvedReason", "resolvedMessage", "internalNote" FROM "GenerationDispute" WHERE id = 1`
        )
      ).rows[0]
    ).toEqual({ resolvedReason: null, resolvedMessage: null, internalNote: null });
    // Newest first: the notice follows the close.
    expect(
      (await getDisputeHistory((await getGenerationDispute(1))!)).slice(0, 2).map((e) => e.text)
    ).toEqual(['The user was told (expired)', 'Closed as expired']);
  });

  it("turns a user's disputes off for 30 days, keeping the rest of their meta, and back on", async () => {
    expect(await act('revoke', { reason: '' })).toMatchObject({
      status: 400,
      data: { field: 'reason' },
    });
    expect(await act('revoke', { reason: 'bad-faith disputes' })).toMatchObject({
      done: 'revoked',
    });
    let meta = (
      await db.query<{ meta: Record<string, unknown> }>(
        `SELECT meta FROM "User" WHERE id = ${OWNER}`
      )
    ).rows[0].meta;
    expect(meta.other).toBe(1);
    expect(isGenerationDisputeRevoked(meta)).toBe(true);
    expect(isGenerationDisputeRevoked(meta, new Date(Date.now() + 31 * 86_400_000))).toBe(false);

    expect(await act('restore', {})).toMatchObject({ done: 'restored' });
    meta = (
      await db.query<{ meta: Record<string, unknown> }>(
        `SELECT meta FROM "User" WHERE id = ${OWNER}`
      )
    ).rows[0].meta;
    expect(meta).toEqual({ other: 1 });
  });

  it('refuses revoking without its own permission', async () => {
    expect(
      await act('revoke', { reason: 'x' }, { 'generation.dispute.resolve': true })
    ).toMatchObject({ status: 403 });
  });
});

describe('the pending queue', () => {
  it('lists the soonest-expiring request first, each with when its request expires', async () => {
    // Filed later, but on an older request: it leaves the orchestrator first.
    await db.query(
      `INSERT INTO "GenerationDispute" (id, "userId", "workflowId", outputs, "createdAt")
       VALUES (2, $1, $2, '[]', now())`,
      [OWNER, `${OWNER}-20261130090000000-zzzz`]
    );
    const { items } = await listGenerationDisputes({
      tab: 'Pending',
      q: '',
      waiting: false,
      page: 1,
    });
    expect(items.map((d) => d.id)).toEqual([2, 1]);
    // Retention runs from the request's submit time in its id, not from the filing.
    expect(items[0].expiresAt.toISOString()).toBe('2026-12-30T09:00:00.000Z');
    expect(items[1].expiresAt.toISOString()).toBe('2027-01-05T18:30:12.000Z');
  });
});
