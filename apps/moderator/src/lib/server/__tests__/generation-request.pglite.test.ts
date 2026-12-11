import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

/**
 * One generation request by id: the owner read from the id, the workflow through that owner's listing,
 * and every output split by whether its owner sees it. Only the orchestrator (fetch) and the database
 * (pglite) are stood in for.
 */

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));
vi.mock('$lib/server/db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  dbWrite: {},
}));
vi.mock('../axiom', () => ({ logToAxiom: vi.fn(async () => undefined) }));
vi.mock('../redis', async () => (await import('../../../test/orchestrator-sign-in')).redisModule);
const { hubAnswer, ORCHESTRATOR, orchestratorJwt, signIn, signInEnv, signOutAll } = await import(
  '../../../test/orchestrator-sign-in'
);

signInEnv();
process.env.ORCHESTRATOR_ACCESS_TOKEN = 'test-token';

const { getGenerationRequest } = await import('../generation-request.service');
const { asService } = await import('../user-workflows.service');
const { extractWorkflowId } = await import('../generation-request');
const { load } = await import('../../../routes/generation/[workflowId]/+page.server');

const ID = '990004821-20261206183012345-k2xq';

let db: PGlite;
const fetchMock = vi.fn();

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "User" (id INTEGER PRIMARY KEY, username TEXT, "bannedAt" TIMESTAMP,
      "deletedAt" TIMESTAMP, muted BOOLEAN NOT NULL DEFAULT false, "isModerator" BOOLEAN);
    CREATE TABLE "Model" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE "ModelVersion" (id INTEGER PRIMARY KEY, "modelId" INTEGER NOT NULL, name TEXT NOT NULL, "baseModel" TEXT);
    INSERT INTO "User" (id, username, muted) VALUES (990004821, 'owner', true);
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
  fetchMock.mockReset();
  signOutAll();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllGlobals();
  dbHandle.current = null;
  await db.close();
});

const listing = (items: unknown[]) =>
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ items, next: null }),
  } as Response);

const request = {
  id: ID,
  createdAt: '2026-12-06T18:30:12.345Z',
  status: 'Succeeded',
  metadata: { params: { prompt: 'a dig site', width: 1216 } },
  transactions: { list: [{ type: 'Debit', amount: 24, accountType: 'Green' }] },
  steps: [
    {
      $type: 'imageGen',
      output: {
        images: [
          { id: 'shown.png', url: 'https://blobs/shown.png', available: true, nsfwLevel: 'pg' },
          // Served, but blocked for its owner: the url is a placeholder, never the output.
          {
            id: 'served-blocked.png',
            url: 'https://blobs/served-blocked.png',
            available: true,
            nsfwLevel: 'r',
            blockedReason: 'MatureContent',
          },
          {
            id: 'withheld.png',
            url: 'https://blobs/withheld.png',
            available: false,
            nsfwLevel: 'x',
            blockedReason: 'tos',
          },
        ],
      },
    },
  ],
};

describe('getGenerationRequest', () => {
  it('shows every output, and sends no url for a blocked one', async () => {
    listing([request]);

    const result = await getGenerationRequest(ID, asService);

    if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);
    expect(result.workflow.media.map((m) => [m.id, m.url])).toEqual([
      ['shown.png', 'https://blobs/shown.png'],
    ]);
    expect(result.workflow.withheld).toEqual([
      { id: 'served-blocked.png', reason: 'MatureContent', nsfwLevel: 'r', unserved: null },
      { id: 'withheld.png', reason: 'tos', nsfwLevel: 'x', unserved: null },
    ]);
    // The whole result is the page's data: no part of it may carry a blocked output's url.
    const page = JSON.stringify(result);
    expect(page).toContain('https://blobs/shown.png');
    expect(page).not.toContain('https://blobs/served-blocked.png');
    expect(page).not.toContain('https://blobs/withheld.png');
    expect(result.owner).toMatchObject({ id: 990004821, username: 'owner', muted: true });
    expect(result.workflow.charges).toEqual([{ accountType: 'green', debited: 24, credited: 0 }]);
  });

  it("asks the owner's own listing, the owner read from the id", async () => {
    listing([request]);
    await getGenerationRequest(ID, asService);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toBe('/v1/manager/workflows');
    expect(url.searchParams.get('UserId')).toBe('990004821');
    expect(url.searchParams.get('Cursor')).toBe(ID);
  });

  it('reads as not found when the listing answers with a different workflow', async () => {
    // The orchestrator ignores a cursor it does not accept and starts from the newest workflow.
    listing([{ ...request, id: '990004821-20261207000000000' }]);
    expect(await getGenerationRequest(ID, asService)).toEqual({
      kind: 'notFound',
      ownerId: 990004821,
    });
  });

  it('says the orchestrator could not be asked rather than not found', async () => {
    fetchMock.mockRejectedValue(new Error('socket hang up'));
    expect(await getGenerationRequest(ID, asService)).toMatchObject({
      kind: 'unavailable',
      ownerId: 990004821,
    });
  });

  it('refuses a string that is not a workflow id without asking anyone', async () => {
    expect(await getGenerationRequest('../../v1/manager/workflows', asService)).toEqual({
      kind: 'invalid',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the request with no owner when the account row is gone', async () => {
    await db.exec('DELETE FROM "User"');
    listing([request]);
    expect(await getGenerationRequest(ID, asService)).toMatchObject({ kind: 'found', owner: null });
  });
});

const MODERATOR = 990000001;
const loadAs = (grants = { 'user.generations.view': true }) =>
  load({
    params: { workflowId: ID },
    locals: { user: { id: MODERATOR }, grants },
    url: new URL(`https://mods.example/generation/${ID}`),
  } as never) as Promise<{ request: { kind: string }; returnTo: string }>;

describe('the request page', () => {
  it('asks a moderator with no orchestrator sign-in to sign in, and reads nothing', async () => {
    const data = await loadAs();
    expect(data.request).toEqual({ kind: 'signInRequired', ownerId: 990004821 });
    expect(data.returnTo).toBe(`/generation/${ID}`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the request as the signed-in moderator, never with the app credential', async () => {
    signIn(MODERATOR);
    fetchMock.mockImplementation(
      async (url: string) =>
        hubAnswer(String(url), MODERATOR) ??
        ({
          ok: true,
          status: 200,
          json: async () => ({ items: [request], next: null }),
        } as Response)
    );

    const data = await loadAs();

    expect(data.request.kind).toBe('found');
    const orchestratorCall = fetchMock.mock.calls.find(([url]) =>
      String(url).startsWith(`${ORCHESTRATOR}/v1/manager/workflows`)
    );
    expect(new Headers(orchestratorCall?.[1]?.headers).get('Authorization')).toBe(
      `Bearer ${orchestratorJwt(MODERATOR)}`
    );
  });

  it('refuses a moderator without the generated-media permission, before reading', async () => {
    listing([request]);
    await expect(
      load({ params: { workflowId: ID }, locals: { user: { id: 1 }, grants: {} } } as never)
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the request page when the auth hub fails', () => {
  // A fresh moderator per case: the exchanged token is cached in-process once a case succeeds.
  const loadAsModerator = (id: number) =>
    load({
      params: { workflowId: ID },
      locals: { user: { id }, grants: { 'user.generations.view': true } },
      url: new URL(`https://mods.example/generation/${ID}`),
    } as never) as Promise<{ request: { kind: string; error?: string } }>;
  const stored = async (id: number) => {
    const { REDIS_KEYS } = await import('@civitai/redis');
    const { getRedis } = await import('../redis');
    return getRedis().get(`${REDIS_KEYS.APP.ORCHESTRATOR_TOKEN}:${id}` as never);
  };

  it.each([
    ['unreachable', () => Promise.reject(new TypeError('fetch failed'))],
    ['answering 503', async () => ({ ok: false, status: 503, body: null } as unknown as Response)],
  ])('says the hub is %s, keeps the sign-in, and never blames the orchestrator', async (_, hub) => {
    const id = 990000100 + Math.floor(Math.random() * 1000);
    signIn(id);
    fetchMock.mockImplementation((url: string) =>
      String(url).startsWith(ORCHESTRATOR) ? Promise.reject(new Error('not reached')) : hub()
    );

    const { request } = await loadAsModerator(id);

    expect(request).toMatchObject({
      kind: 'unavailable',
      error: expect.stringMatching(/auth hub/),
    });
    expect(await stored(id)).toBe('hub-access-token');
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith(ORCHESTRATOR))).toBe(false);
  });

  it('keeps the sign-in when the hub rate-limits the exchange', async () => {
    const id = 990000300;
    signIn(id);
    fetchMock.mockResolvedValue({ ok: false, status: 429, body: null } as unknown as Response);

    expect((await loadAsModerator(id)).request.kind).toBe('unavailable');
    expect(await stored(id)).toBe('hub-access-token');
  });

  it('signs the moderator out when the hub refuses their token', async () => {
    const id = 990000200;
    signIn(id);
    fetchMock.mockResolvedValue({ ok: false, status: 400, body: null } as unknown as Response);

    expect((await loadAsModerator(id)).request.kind).toBe('signInRequired');
    expect(await stored(id)).toBeNull();
  });
});

describe('extractWorkflowId', () => {
  it.each([
    [ID, ID],
    [`https://civitai.com/generate?workflow=${ID}&tab=queue`, ID],
    [`  copied: ${ID}.`, ID],
    ['990004821', null],
    ['no id here', null],
  ])('reads %s as %s', (raw, expected) => {
    expect(extractWorkflowId(raw)).toBe(expected);
  });
});
