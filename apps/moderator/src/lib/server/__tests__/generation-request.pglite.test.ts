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
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));
const { logToAxiom } = vi.hoisted(() => ({ logToAxiom: vi.fn(async () => undefined) }));
vi.mock('../axiom', () => ({ logToAxiom }));
vi.mock('../redis', async () => (await import('../../../test/orchestrator-sign-in')).redisModule);
const { hubAnswer, ORCHESTRATOR, orchestratorJwt, signIn, signInEnv, signOutAll } = await import(
  '../../../test/orchestrator-sign-in'
);

signInEnv();
process.env.ORCHESTRATOR_ACCESS_TOKEN = 'test-token';
process.env.BUZZ_ENDPOINT = 'https://buzz.example';

const { getGenerationRequest } = await import('../generation-request.service');
const { asService } = await import('../user-workflows.service');
const { extractWorkflowId } = await import('../generation-request');
const { load, actions } = await import('../../../routes/generation/[workflowId]/+page.server');
const { BLOB_ACTIONS } = await import('$lib/blob-actions');
const { WORKFLOW_REFUND } = await import('$lib/workflow-refund');
const { signInPath } = await import('$lib/orchestrator-sign-in');
const REFUND_ON_BY_DEFAULT = WORKFLOW_REFUND.ready;
const setReady = (ready: boolean) => {
  BLOB_ACTIONS.release.ready = ready;
  BLOB_ACTIONS.review.ready = ready;
  BLOB_ACTIONS.rerate.ready = ready;
};
const { GET: originalGET } = await import(
  '../../../routes/api/generation-original/[workflowId]/[blobId]/+server'
);

const ID = '990004821-20261206183012345-k2xq';
// When the orchestrator stamped a hand rating (its metadata keeps Unix seconds).
const RATED_AT = Date.parse('2026-12-15T05:03:41Z');

let db: PGlite;
const fetchMock = vi.fn();

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "User" (id INTEGER PRIMARY KEY, username TEXT, "bannedAt" TIMESTAMP,
      "deletedAt" TIMESTAMP, muted BOOLEAN NOT NULL DEFAULT false, "isModerator" BOOLEAN);
    CREATE TABLE "Model" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE "ModelVersion" (id INTEGER PRIMARY KEY, "modelId" INTEGER NOT NULL, name TEXT NOT NULL, "baseModel" TEXT);
    CREATE TABLE "ModActivity" (id SERIAL PRIMARY KEY, "userId" INTEGER, activity TEXT NOT NULL,
      "entityType" TEXT, "entityId" INTEGER, details JSONB,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now());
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
    setHeaders: () => {},
  } as never) as Promise<{ request: { kind: string }; returnTo: string }>;

describe("withheld outputs' originals", () => {
  const ORIGINAL = 'https://originals.example/served-blocked.png?X-Amz-Signature=sig';
  const routed = (blobs: Record<string, { status: number; body?: unknown }>) =>
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url) === ORIGINAL)
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'image/png', 'content-length': '3' }),
          body: new Blob(['png']).stream(),
        };
      const blob = /\/v1\/manager\/blobs\/([^/?]+)$/.exec(new URL(url).pathname)?.[1];
      if (blob) {
        const answer = blobs[decodeURIComponent(blob)] ?? { status: 404 };
        return {
          ok: answer.status < 300,
          status: answer.status,
          json: async () => answer.body,
          body: null,
        };
      }
      return { ok: true, status: 200, json: async () => ({ items: [prohibitedToo], next: null }) };
    });
  const prohibitedToo = {
    ...request,
    steps: [
      {
        ...request.steps[0],
        output: {
          images: [
            ...request.steps[0].output.images,
            {
              id: 'csam.png',
              available: false,
              nsfwLevel: 'x',
              blockedReason: 'Child Sexual - Realistic',
            },
          ],
        },
      },
    ],
  };
  const blobCalls = () =>
    fetchMock.mock.calls
      .map(([url]) => new URL(String(url)).pathname)
      .filter((p) => p.startsWith('/v1/manager/blobs/'));

  it('asks the manager blob route for every output, never a prohibited one', async () => {
    routed({
      'served-blocked.png': {
        status: 200,
        body: {
          blobId: 'served-blocked.png',
          url: ORIGINAL,
          urlExpiresAt: '2026-12-12T01:42:21Z',
          metadata: {
            'Content-Type': 'image/png',
            'nsfw-level': 'R',
            'blocked-reason': 'tos',
            review: 'upheld',
          },
        },
      },
      // The orchestrator gives no original for a moderation-blocked or CSAM-reviewed blob.
      'withheld.png': { status: 200, body: { blobId: 'withheld.png', url: null, metadata: {} } },
    });

    const result = await getGenerationRequest(ID, asService);

    if (result.kind !== 'found') throw new Error(result.kind);
    // The served output too (its rating can be corrected); never the prohibited one.
    expect(blobCalls().sort()).toEqual([
      '/v1/manager/blobs/served-blocked.png',
      '/v1/manager/blobs/shown.png',
      '/v1/manager/blobs/withheld.png',
    ]);
    expect(result.originals['served-blocked.png']).toEqual({
      status: 'original',
      contentType: 'image/png',
      nsfwLevel: 'R',
      nsfwCeiling: null,
      blockedReason: 'tos',
      review: 'upheld',
      ratedBy: null,
      recorded: true,
    });
    expect(result.originals['withheld.png'].status).toBe('withheld');
    expect(result.originals['csam.png']).toBeUndefined();
    // Neither the orchestrator's link nor the output's own url reaches the page's data.
    const page = JSON.stringify(result);
    expect(page).not.toContain('originals.example');
    expect(page).not.toContain('https://blobs/served-blocked.png');
  });

  it('withholds an original the blob itself says is prohibited, whatever the workflow said', async () => {
    routed({
      'served-blocked.png': {
        status: 200,
        body: { url: ORIGINAL, metadata: { 'blocked-reason': 'Child Sexual - Anime' } },
      },
    });
    const result = await getGenerationRequest(ID, asService);
    if (result.kind !== 'found') throw new Error(result.kind);
    expect(result.originals['served-blocked.png'].status).toBe('withheld');
  });

  it('tells a gone blob apart from one the route could not answer', async () => {
    routed({ 'withheld.png': { status: 503 } });
    const result = await getGenerationRequest(ID, asService);
    if (result.kind !== 'found') throw new Error(result.kind);
    expect(result.originals['served-blocked.png'].status).toBe('gone');
    expect(result.originals['withheld.png'].status).toBe('unreadable');
  });

  describe('the original, streamed per view', () => {
    const VIEWER = 990000060;
    const view = (
      blobId: string,
      {
        grants = { 'user.generations.view': true },
        range,
        moderator = VIEWER,
        roles = ['moderator:admin'],
      }: {
        grants?: Record<string, boolean>;
        range?: string;
        moderator?: number;
        roles?: string[];
      } = {}
    ) =>
      originalGET({
        params: { workflowId: ID, blobId },
        // The super role reaches every page, so only the permission is under test here.
        locals: { user: { id: moderator, roles }, grants },
        request: new Request('https://mods.example/x', { headers: range ? { range } : {} }),
      } as never) as Promise<Response>;
    // Signed in: the workflow is re-read as the moderator, like the page.
    const signedIn = (blobs: Parameters<typeof routed>[0]) => {
      signIn(VIEWER);
      routed(blobs);
      const prior = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(
        async (url: string, init?: RequestInit) =>
          hubAnswer(String(url), VIEWER) ?? prior(url, init)
      );
    };
    const originalCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === ORIGINAL);

    it('streams the original from this origin, uncached, and records the view', async () => {
      signedIn({
        'served-blocked.png': {
          status: 200,
          body: { url: ORIGINAL, metadata: { 'Content-Type': 'image/png' } },
        },
      });
      const res = await view('served-blocked.png');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(await res.text()).toBe('png');
      expect(logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'generation-original-viewed',
          moderatorId: VIEWER,
          blobId: 'served-blocked.png',
        })
      );
    });

    it("reads the blob's record as the viewing moderator", async () => {
      signedIn({ 'served-blocked.png': { status: 200, body: { url: ORIGINAL, metadata: {} } } });
      await view('served-blocked.png');
      const blobCall = fetchMock.mock.calls.find(([url]) =>
        String(url).includes('/v1/manager/blobs/')
      );
      expect(new Headers(blobCall?.[1]?.headers).get('Authorization')).toBe(
        `Bearer ${orchestratorJwt(VIEWER)}`
      );
    });

    it('says the orchestrator refused the read, not that it could not be reached', async () => {
      signedIn({ 'served-blocked.png': { status: 403 } });
      await expect(view('served-blocked.png')).rejects.toMatchObject({
        status: 502,
        body: { message: expect.stringMatching(/refused the blob read \(403\)/) },
      });
      expect(originalCalls()).toEqual([]);
    });

    it('asks the moderator to sign in again when the orchestrator refuses their token', async () => {
      signedIn({ 'served-blocked.png': { status: 401 } });
      await expect(view('served-blocked.png')).rejects.toMatchObject({ status: 401 });
      expect(originalCalls()).toEqual([]);
    });

    it('passes a range through, so a video can seek', async () => {
      signedIn({ 'served-blocked.png': { status: 200, body: { url: ORIGINAL, metadata: {} } } });
      await view('served-blocked.png', { range: 'bytes=100-' });
      expect(new Headers(originalCalls()[0]?.[1]?.headers).get('range')).toBe('bytes=100-');
    });

    it('never fetches a prohibited output, or a blob that is not one of the withheld outputs', async () => {
      signedIn({
        'csam.png': { status: 200, body: { url: ORIGINAL, metadata: {} } },
        'shown.png': { status: 200, body: { url: ORIGINAL, metadata: {} } },
      });
      await expect(view('csam.png')).rejects.toMatchObject({ status: 404 });
      // Served normally, so not withheld: a blob id cannot borrow this route.
      await expect(view('shown.png')).rejects.toMatchObject({ status: 404 });
      expect(blobCalls()).toEqual([]);
      expect(originalCalls()).toEqual([]);
    });

    it('asks a moderator with no orchestrator sign-in to sign in, like the page', async () => {
      routed({ 'served-blocked.png': { status: 200, body: { url: ORIGINAL, metadata: {} } } });
      // Another moderator than VIEWER, whose exchanged token the process still holds.
      await expect(view('served-blocked.png', { moderator: 990000061 })).rejects.toMatchObject({
        status: 401,
      });
      expect(originalCalls()).toEqual([]);
    });

    it("serves a moderator who holds only the dispute queue's grant, not the request view's", async () => {
      const { applyGrants } = await import('../access');
      applyGrants({ '/generation/disputes': ['moderator:disputes'] });
      try {
        signedIn({
          'served-blocked.png': {
            status: 200,
            body: { url: ORIGINAL, metadata: { 'nsfw-level': 'X' } },
          },
        });
        expect((await view('served-blocked.png', { roles: ['moderator:disputes'] })).status).toBe(
          200
        );
        // Neither page's grant: refused before anything is read.
        await expect(
          view('served-blocked.png', { roles: ['moderator:other'] })
        ).rejects.toMatchObject({
          status: 403,
        });
      } finally {
        applyGrants({});
      }
    });

    it('refuses a moderator without the generated-media permission', async () => {
      routed({});
      await expect(view('served-blocked.png', { grants: {} })).rejects.toMatchObject({
        status: 403,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('reads the originals as the moderator, and keeps the page out of every cache', async () => {
    // Its own moderator: an exchanged token stays cached in-process for the rest of the file.
    const moderator = 990000050;
    signIn(moderator);
    routed({ 'served-blocked.png': { status: 200, body: { url: ORIGINAL, metadata: {} } } });
    const headers: Record<string, string> = {};
    const prior = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(
      async (url: string, init?: RequestInit) =>
        hubAnswer(String(url), moderator) ?? prior(url, init)
    );

    await load({
      params: { workflowId: ID },
      locals: { user: { id: moderator }, grants: { 'user.generations.view': true } },
      url: new URL(`https://mods.example/generation/${ID}`),
      setHeaders: (h: Record<string, string>) => Object.assign(headers, h),
    } as never);

    expect(headers['cache-control']).toBe('no-store');
    const blobCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/v1/manager/blobs/')
    );
    expect(new Headers(blobCall?.[1]?.headers).get('Authorization')).toBe(
      `Bearer ${orchestratorJwt(moderator)}`
    );
  });
});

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

describe('writes on an output', () => {
  const ACTOR = 990000070;
  const ORCH_BLOBS = '/v1/manager/blobs/';
  const blobMeta: Record<string, Record<string, string>> = {
    'served-blocked.png': { 'nsfw-level': 'X', 'nsfw-ceiling': 'PG13' },
    'withheld.png': { 'nsfw-level': 'PG' },
    'shown.png': { 'nsfw-level': 'PG' },
  };
  beforeEach(() => {
    signIn(ACTOR);
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const hub = hubAnswer(String(url), ACTOR);
      if (hub) return hub;
      const path = new URL(String(url)).pathname;
      if (path.startsWith(ORCH_BLOBS) && (!init?.method || init.method === 'GET')) {
        const id = decodeURIComponent(path.slice(ORCH_BLOBS.length));
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: 'https://originals.example/o', metadata: blobMeta[id] ?? {} }),
        };
      }
      if (path.startsWith(ORCH_BLOBS)) return { ok: true, status: 204, body: null };
      return { ok: true, status: 200, json: async () => ({ items: [request], next: null }) };
    });
  });
  afterEach(() => {
    setReady(false);
  });

  const act = (
    name: 'release' | 'review' | 'rerate',
    fields: Record<string, string>,
    grants: Record<string, boolean> = {
      'user.generations.view': true,
      'generation.output.moderate': true,
    },
    actor = ACTOR
  ) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    return actions[name]({
      params: { workflowId: ID },
      locals: { user: { id: actor }, grants },
      url: new URL(`https://mods.example/generation/${ID}?/${name}`),
      request: new Request('https://mods.example/x', { method: 'POST', body }),
    } as never) as Promise<{
      status?: number;
      data?: { error?: string };
      done?: string;
      unchanged?: boolean;
    }>;
  };
  const writes = () =>
    fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH' || init?.method === 'PUT');

  it('refuses a write by a moderator who may not view the outputs, before any read', async () => {
    setReady(true);
    expect(
      await act(
        'rerate',
        { blobId: 'shown.png', nsfwLevel: 'x' },
        { 'generation.output.moderate': true }
      )
    ).toMatchObject({ status: 403 });
    expect(writes()).toEqual([]);
  });

  it('keeps each action behind its own switch', async () => {
    BLOB_ACTIONS.release.ready = true;
    expect(await act('review', { blobId: 'withheld.png', verdict: 'notCsam' })).toMatchObject({
      status: 409,
    });
    BLOB_ACTIONS.review.ready = true;
    expect(await act('rerate', { blobId: 'served-blocked.png', nsfwLevel: 'pg13' })).toMatchObject({
      status: 409,
    });
    expect(writes()).toEqual([]);
  });

  it('turns on the rating alone, without release or review', async () => {
    BLOB_ACTIONS.rerate.ready = true;
    expect(await act('release', { blobId: 'served-blocked.png' })).toMatchObject({ status: 409 });
    expect(await act('review', { blobId: 'withheld.png', verdict: 'notCsam' })).toMatchObject({
      status: 409,
    });
    expect(writes()).toEqual([]);
    expect(await act('rerate', { blobId: 'served-blocked.png', nsfwLevel: 'pg13' })).toMatchObject({
      done: 'rerate:pg13',
    });
  });

  it('rates an output as the moderator, in lowercase, through the rating route', async () => {
    setReady(true);
    expect(await act('rerate', { blobId: 'served-blocked.png', nsfwLevel: 'pg13' })).toMatchObject({
      done: 'rerate:pg13',
    });
    const [[url, init]] = writes();
    expect(new URL(String(url)).pathname).toBe('/v1/manager/blobs/served-blocked.png/nsfw-level');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ nsfwLevel: 'pg13' });
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      `Bearer ${orchestratorJwt(ACTOR)}`
    );
  });

  it('writes nothing when the output already has that rating, and says so', async () => {
    setReady(true);
    // The blob's metadata says `X`; the form sends `x`.
    expect(await act('rerate', { blobId: 'served-blocked.png', nsfwLevel: 'x' })).toMatchObject({
      done: 'rerate',
      unchanged: true,
    });
    expect(writes()).toEqual([]);
  });

  it('refuses a rating the orchestrator does not have, and an unlowered one', async () => {
    setReady(true);
    for (const nsfwLevel of ['', 'PG13', 'na', 'nsfw'])
      expect(await act('rerate', { blobId: 'served-blocked.png', nsfwLevel })).toMatchObject({
        status: 400,
      });
    expect(writes()).toEqual([]);
  });

  it('refuses to rate what release and review refuse', async () => {
    setReady(true);
    expect(
      await act(
        'rerate',
        { blobId: 'withheld.png', nsfwLevel: 'r' },
        { 'user.generations.view': true }
      )
    ).toMatchObject({ status: 403 });
    expect(await act('rerate', { blobId: 'someone-elses.png', nsfwLevel: 'r' })).toMatchObject({
      status: 404,
    });
    blobMeta['withheld.png'] = { 'nsfw-level': 'PG', review: 'csam' };
    blobMeta['served-blocked.png'] = { 'blocked-reason': 'Child Sexual - Realistic' };
    try {
      for (const blobId of ['withheld.png', 'served-blocked.png'])
        expect(await act('rerate', { blobId, nsfwLevel: 'r' })).toMatchObject({ status: 409 });
    } finally {
      blobMeta['withheld.png'] = { 'nsfw-level': 'PG' };
      blobMeta['served-blocked.png'] = { 'nsfw-level': 'X', 'nsfw-ceiling': 'PG13' };
    }
    expect(writes()).toEqual([]);
  });

  const logged = async () =>
    (
      await db.query<{
        userId: number;
        entityType: string;
        entityId: number;
        activity: string;
        details: unknown;
      }>(
        `SELECT "userId", "entityType", "entityId", activity, details FROM "ModActivity" ORDER BY id`
      )
    ).rows;

  it('logs who re-rated an output, from what to what, filed against its owner', async () => {
    setReady(true);
    await act('rerate', { blobId: 'served-blocked.png', nsfwLevel: 'pg13' });
    expect(await logged()).toEqual([
      {
        userId: ACTOR,
        entityType: 'user',
        entityId: 990004821,
        activity: 'generationOutput:rerate',
        details: { workflowId: ID, blobId: 'served-blocked.png', from: 'x', to: 'pg13' },
      },
    ]);
  });

  it('logs nothing when the re-rate is refused, a no-op, or fails at the orchestrator', async () => {
    await act('rerate', { blobId: 'served-blocked.png', nsfwLevel: 'pg13' }); // switch off
    setReady(true);
    await act('rerate', { blobId: 'someone-elses.png', nsfwLevel: 'pg13' });
    await act('rerate', { blobId: 'served-blocked.png', nsfwLevel: 'x' });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === 'PUT' ? { ok: false, status: 500, body: null } : answer(url, init)
    );
    expect(await act('rerate', { blobId: 'served-blocked.png', nsfwLevel: 'pg13' })).toMatchObject({
      status: 500,
    });
    expect(await logged()).toEqual([]);
  });

  it('rates a served output too, so a moderator can correct it either way', async () => {
    setReady(true);
    expect(await act('rerate', { blobId: 'shown.png', nsfwLevel: 'x' })).toMatchObject({
      done: 'rerate:x',
    });
    const [[url, init]] = writes();
    expect(new URL(String(url)).pathname).toBe('/v1/manager/blobs/shown.png/nsfw-level');
    expect(JSON.parse(String(init?.body))).toEqual({ nsfwLevel: 'x' });
  });

  it('refuses a write on an output whose record came back without its metadata', async () => {
    setReady(true);
    blobMeta['shown.png'] = { 'Content-Type': 'image/png' };
    try {
      expect(await act('rerate', { blobId: 'shown.png', nsfwLevel: 'pg' })).toMatchObject({
        status: 409,
        data: { error: expect.stringMatching(/incomplete/i) },
      });
    } finally {
      blobMeta['shown.png'] = { 'nsfw-level': 'PG' };
    }
    expect(writes()).toEqual([]);
  });

  it('still refuses a served output whose own record says prohibited or CSAM-reviewed', async () => {
    setReady(true);
    for (const meta of [
      { 'blocked-reason': 'Child Sexual - Realistic' },
      { review: 'csam' },
    ] as Record<string, string>[]) {
      blobMeta['shown.png'] = meta;
      try {
        expect(await act('rerate', { blobId: 'shown.png', nsfwLevel: 'pg' })).toMatchObject({
          status: 409,
        });
      } finally {
        blobMeta['shown.png'] = { 'nsfw-level': 'PG' };
      }
    }
    expect(writes()).toEqual([]);
  });

  it('says a gone or unread output is that, not a child-safety matter', async () => {
    setReady(true);
    const answer = fetchMock.getMockImplementation()!;
    for (const [status, expected] of [
      [404, 404],
      [500, 502],
    ]) {
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
        new URL(String(url)).pathname === '/v1/manager/blobs/shown.png' && !init?.method
          ? { ok: false, status, body: null }
          : answer(url, init)
      );
      expect(await act('rerate', { blobId: 'shown.png', nsfwLevel: 'pg13' })).toMatchObject({
        status: expected,
      });
    }
    expect(writes()).toEqual([]);
  });

  it('keeps release and review to withheld outputs', async () => {
    setReady(true);
    expect(await act('review', { blobId: 'shown.png', verdict: 'notCsam' })).toMatchObject({
      status: 404,
    });
    expect(writes()).toEqual([]);
  });

  it('sends a moderator with no orchestrator sign-in to sign in, back to this page', async () => {
    setReady(true);
    // A moderator never signed in here: an exchanged token is cached in-process once one is.
    const thrown = await act(
      'rerate',
      { blobId: 'served-blocked.png', nsfwLevel: 'pg13' },
      undefined,
      990000072
    ).catch((e: unknown) => e);
    expect(thrown).toMatchObject({
      status: 303,
      location: signInPath(`/generation/${ID}`),
    });
    expect(writes()).toEqual([]);
  });

  it('refuses every write while the actions are off, and calls nothing', async () => {
    expect(await act('release', { blobId: 'served-blocked.png' })).toMatchObject({ status: 409 });
    expect(writes()).toEqual([]);
  });

  it('refuses a moderator without the moderate permission', async () => {
    setReady(true);
    const res = await act(
      'release',
      { blobId: 'served-blocked.png' },
      { 'user.generations.view': true }
    );
    expect(res).toMatchObject({ status: 403 });
    expect(writes()).toEqual([]);
  });

  it('releases a ceiling-held output as the moderator, clearing only the ceiling', async () => {
    setReady(true);
    expect(await act('release', { blobId: 'served-blocked.png' })).toMatchObject({
      done: 'release',
    });
    const [[url, init]] = writes();
    expect(new URL(String(url)).pathname).toBe('/v1/manager/blobs/served-blocked.png');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ nsfwCeiling: null });
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      `Bearer ${orchestratorJwt(ACTOR)}`
    );
  });

  it('refuses to release an output its ceiling does not hold back', async () => {
    setReady(true);
    expect(await act('release', { blobId: 'withheld.png' })).toMatchObject({ status: 409 });
    expect(writes()).toEqual([]);
  });

  it("refuses a blob that is not one of this request's withheld outputs", async () => {
    setReady(true);
    for (const blobId of ['shown.png', 'someone-elses.png'])
      expect(await act('review', { blobId, verdict: 'notCsam' })).toMatchObject({ status: 404 });
    expect(writes()).toEqual([]);
  });

  it('refuses a blob whose own record says CSAM-reviewed or prohibited, whatever the workflow said', async () => {
    setReady(true);
    blobMeta['withheld.png'] = { 'nsfw-level': 'PG', review: 'csam' };
    blobMeta['served-blocked.png'] = { 'blocked-reason': 'Child Sexual - Realistic' };
    try {
      for (const blobId of ['withheld.png', 'served-blocked.png'])
        expect(await act('review', { blobId, verdict: 'notCsam' })).toMatchObject({
          status: 409,
          data: { blobId },
        });
      expect(writes()).toEqual([]);
    } finally {
      blobMeta['withheld.png'] = { 'nsfw-level': 'PG' };
      blobMeta['served-blocked.png'] = { 'nsfw-level': 'X', 'nsfw-ceiling': 'PG13' };
    }
  });

  it('names the blob on every refusal, so its tile shows it', async () => {
    expect(await act('review', { blobId: 'withheld.png', verdict: 'flagged' })).toMatchObject({
      status: 409,
      data: { blobId: 'withheld.png' },
    });
  });

  it('records a review verdict as the moderator, and never a CSAM verdict', async () => {
    setReady(true);
    expect(await act('review', { blobId: 'withheld.png', verdict: 'csam' })).toMatchObject({
      status: 400,
    });
    expect(writes()).toEqual([]);
    expect(await act('review', { blobId: 'withheld.png', verdict: 'notCsam' })).toMatchObject({
      done: 'review:notCsam',
    });
    const [[url, init]] = writes();
    expect(new URL(String(url)).pathname).toBe('/v1/manager/blobs/withheld.png/review');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ verdict: 'notCsam' });
  });
});

describe('who rated an output', () => {
  it('names a moderator who rated it by hand, with when, and shows any other rater as recorded', async () => {
    await db.exec(`INSERT INTO "User" (id, username) VALUES (990000071, 'mod-rater')`);
    const meta: Record<string, Record<string, string>> = {
      'served-blocked.png': {
        'nsfw-level': 'PG13',
        'nsfw-level-rated-by': 'civitai-990000071',
        'nsfw-level-rated-at': String(RATED_AT / 1000),
      },
      'withheld.png': { 'nsfw-level': 'PG', 'nsfw-level-rated-by': 'svc:scanner' },
    };
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(String(url)).pathname;
      if (path.startsWith('/v1/manager/blobs/')) {
        const id = decodeURIComponent(path.slice('/v1/manager/blobs/'.length));
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: null, metadata: meta[id] ?? {} }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ items: [request], next: null }) };
    });

    const res = await getGenerationRequest(ID, asService);

    expect(res.kind === 'found' && res.originals).toMatchObject({
      'served-blocked.png': {
        ratedBy: {
          id: 'civitai-990000071',
          username: 'mod-rater',
          at: new Date(RATED_AT).toISOString(),
        },
      },
      'withheld.png': { ratedBy: { id: 'svc:scanner', username: null, at: null } },
    });
  });
});

describe("an output's history", () => {
  it("lists logged re-rates newest first, and the orchestrator's rater when no row covers it", async () => {
    await db.exec(`
      INSERT INTO "User" (id, username) VALUES (990000071, 'mod-a'), (990000072, 'mod-b');
      INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", details, "createdAt") VALUES
        (990000071, 'generationOutput:rerate', 'user', 990004821,
         '{"workflowId":"${ID}","blobId":"served-blocked.png","from":"x","to":"r"}', '2026-12-10T10:00:00Z'),
        (990000072, 'generationOutput:rerate', 'user', 990004821,
         '{"workflowId":"${ID}","blobId":"served-blocked.png","from":"r","to":"pg13"}', '2026-12-11T10:00:00Z'),
        (990000072, 'generationOutput:rerate', 'user', 990004821,
         '{"workflowId":"${ID}","blobId":"shown.png","from":"x","to":"pg"}', '2026-12-11T10:00:00Z'),
        (990000072, 'generationOutput:rerate', 'user', 990004821,
         '{"workflowId":"990004821-20261206183012345-zzzz","blobId":"served-blocked.png","from":"x","to":"pg"}', '2026-12-12T10:00:00Z'),
        (990000072, 'generationOutput:rerate', 'user', 990000999,
         '{"workflowId":"${ID}","blobId":"served-blocked.png","from":"x","to":"pg"}', '2026-12-12T10:00:00Z');
    `);
    const meta: Record<string, Record<string, string>> = {
      'served-blocked.png': {
        'nsfw-level': 'PG13',
        'nsfw-level-rated-by': 'civitai-990000072',
        // The orchestrator's clock ahead of the database's: still the same re-rate.
        'nsfw-level-rated-at': String(Date.parse('2026-12-11T10:05:00Z') / 1000),
      },
      // Re-rated since, by someone else, outside Mods Studio.
      'shown.png': {
        'nsfw-level': 'R',
        'nsfw-level-rated-by': 'civitai-990000071',
        'nsfw-level-rated-at': String(Date.parse('2026-12-12T08:00:00Z') / 1000),
      },
      'withheld.png': {
        'nsfw-level': 'PG13',
        'nsfw-level-rated-by': 'civitai-990000071',
        'nsfw-level-rated-at': String(Date.parse('2026-12-09T08:00:00Z') / 1000),
      },
    };
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(String(url)).pathname;
      if (path.startsWith('/v1/manager/blobs/')) {
        const id = decodeURIComponent(path.slice('/v1/manager/blobs/'.length));
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: null, metadata: meta[id] ?? {} }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ items: [request], next: null }) };
    });

    const res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);

    // Logged rows of this request and owner only; the orchestrator's rater is covered by the newer row.
    expect(res.history.unavailable).toBe(false);
    expect(res.history.entries['served-blocked.png']).toMatchObject([
      { moderator: 'mod-b', from: 'r', to: 'pg13', at: '2026-12-11T10:00:00.000Z' },
      { moderator: 'mod-a', from: 'x', to: 'r', at: '2026-12-10T10:00:00.000Z' },
    ]);
    expect(res.history.entries['shown.png']).toMatchObject([
      { moderator: 'mod-a', from: null, to: 'r', at: '2026-12-12T08:00:00.000Z' },
      { moderator: 'mod-b', from: 'x', to: 'pg', at: '2026-12-11T10:00:00.000Z' },
    ]);
    // Re-rated before the log existed: seeded from the orchestrator's own record.
    expect(res.history.entries['withheld.png']).toMatchObject([
      {
        key: 'rated:withheld.png',
        moderator: 'mod-a',
        from: null,
        to: 'pg13',
        at: '2026-12-09T08:00:00.000Z',
      },
    ]);
  });
});

describe("an output's history, edge cases", () => {
  const withMeta = (meta: Record<string, Record<string, string>>) =>
    fetchMock.mockImplementation(async (url: string) => {
      const path = new URL(String(url)).pathname;
      if (path.startsWith('/v1/manager/blobs/')) {
        const id = decodeURIComponent(path.slice('/v1/manager/blobs/'.length));
        return {
          ok: true,
          status: 200,
          json: async () => ({ url: null, metadata: meta[id] ?? {} }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ items: [request], next: null }) };
    });

  it("takes a caller that names no user here, stamped within the clocks' drift, as the logged row", async () => {
    await db.exec(`
      INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", details, "createdAt") VALUES
        (990000072, 'generationOutput:rerate', 'user', 990004821,
         '{"workflowId":"${ID}","blobId":"withheld.png","from":"x","to":"pg13"}', '2026-12-11T10:00:00Z');
    `);
    withMeta({
      'withheld.png': {
        'nsfw-level': 'PG13',
        'nsfw-level-rated-by': 'svc:mods-studio',
        'nsfw-level-rated-at': String(Date.parse('2026-12-11T10:00:30Z') / 1000),
      },
    });
    const res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.history.entries['withheld.png']).toHaveLength(1);
  });

  it('adds a second moderator who rated it after the logged row, however soon', async () => {
    await db.exec(`
      INSERT INTO "User" (id, username) VALUES (990000071, 'mod-a');
      INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", details, "createdAt") VALUES
        (990000072, 'generationOutput:rerate', 'user', 990004821,
         '{"workflowId":"${ID}","blobId":"withheld.png","from":"x","to":"pg13"}', '2026-12-11T10:00:00Z');
    `);
    withMeta({
      'withheld.png': {
        'nsfw-level': 'R',
        'nsfw-level-rated-by': 'civitai-990000071',
        'nsfw-level-rated-at': String(Date.parse('2026-12-11T10:00:30Z') / 1000),
      },
    });
    const res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.history.entries['withheld.png']).toMatchObject([
      { moderator: 'mod-a', from: null, to: 'r' },
      { from: 'x', to: 'pg13' },
    ]);
  });

  it('says the history is unavailable when the log cannot be read, and still shows the request', async () => {
    await db.exec(`DROP TABLE "ModActivity"`);
    withMeta({});
    const res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.history).toEqual({ entries: {}, request: [], unavailable: true });
  });
});

describe("refunding a request's Buzz", () => {
  const ACTOR = 990000080;
  const BLUE = '0193a27b-e800-7000-8000-000000000001';
  const YELLOW = '0193a27b-e800-7000-8000-000000000002';
  const legs = (list: unknown[]) => ({ ...request, transactions: { list } });
  let workflow: unknown;
  /** Ledger refunds by `refund-<id>`; a refund POST adds one unless `refuse` names its id. */
  let ledger: Map<string, { date: string; amount: number; details?: unknown }>;
  let refuse: Map<string, number>;
  beforeEach(() => {
    signIn(ACTOR);
    workflow = legs([
      { type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE },
      { type: 'Debit', amount: 50, accountType: 'Yellow', id: YELLOW },
    ]);
    ledger = new Map();
    refuse = new Map();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const hub = hubAnswer(String(url), ACTOR);
      if (hub) return hub;
      const u = new URL(String(url));
      if (u.origin === 'https://buzz.example') {
        // A credit: one row per external id, as the real ledger keeps.
        if (u.pathname === '/transaction' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          const status = refuse.get(String(body.externalTransactionId).split(':')[2]);
          if (status) return new Response('no', { status });
          if (ledger.has(body.externalTransactionId))
            return new Response('exists', { status: 409 });
          ledger.set(body.externalTransactionId, {
            date: '2026-12-15T12:00:00Z',
            amount: body.amount,
            details: body.details,
          });
          return Response.json({ transactionId: `t-${body.externalTransactionId}` });
        }
        const posted = /^\/transactions\/([^/]+)\/refund$/.exec(u.pathname)?.[1];
        if (posted && init?.method === 'POST') {
          const status = refuse.get(posted);
          if (status) return new Response('no', { status });
          // The ledger keeps the refund's details, as the real one does.
          if (!ledger.has(`refund-${posted}`))
            ledger.set(`refund-${posted}`, {
              date: '2026-12-15T12:00:00Z',
              amount: 1,
              details: JSON.parse(String(init.body)).details,
            });
          return Response.json({ transactionId: `r-${posted}` });
        }
        const row = ledger.get(decodeURIComponent(u.pathname.slice('/transactions/'.length)));
        return row ? Response.json(row) : new Response('', { status: 404 });
      }
      if (u.pathname.startsWith('/v1/manager/blobs/'))
        return { ok: true, status: 200, json: async () => ({ url: null, metadata: {} }) };
      return { ok: true, status: 200, json: async () => ({ items: [workflow], next: null }) };
    });
  });
  afterEach(() => {
    WORKFLOW_REFUND.ready = REFUND_ON_BY_DEFAULT;
  });

  const refund = (
    reason = 'Charged for outputs it never got',
    grants: Record<string, boolean> = { 'user.generations.view': true, 'generation.refund': true },
    actor = ACTOR,
    amount?: number,
    key: string = crypto.randomUUID()
  ) => {
    const body = new FormData();
    body.set('reason', reason);
    body.set('refundKey', key);
    if (amount !== undefined) {
      body.set('refundChoice', 'custom');
      body.set('refundAmount', String(amount));
    }
    return actions.refund({
      params: { workflowId: ID },
      locals: { user: { id: actor }, grants },
      url: new URL(`https://mods.example/generation/${ID}?/refund`),
      request: new Request('https://mods.example/x', { method: 'POST', body }),
    } as never) as Promise<{
      status?: number;
      data?: { error?: string };
      done?: string;
      refunded?: Record<string, number>;
      alreadyRefunded?: boolean;
    }>;
  };
  const refundPosts = () =>
    fetchMock.mock.calls
      .filter(
        ([url, init]) => String(url).startsWith('https://buzz.example') && init?.method === 'POST'
      )
      .map(([url, init]) => ({
        path: new URL(String(url)).pathname,
        body: JSON.parse(String(init?.body)),
      }));
  const logged = async () =>
    (
      await db.query<{ userId: number; entityId: number; details: unknown }>(
        `SELECT "userId", "entityId", details FROM "ModActivity" WHERE activity = 'generationWorkflow:refund'`
      )
    ).rows;

  it('refunds each account its own charge, once, as the moderator, and logs it', async () => {
    WORKFLOW_REFUND.ready = true;
    expect(await refund()).toMatchObject({ done: 'refund', refunded: { blue: 300, yellow: 50 } });
    expect(refundPosts()).toEqual([
      {
        path: '/transaction',
        body: expect.objectContaining({
          externalTransactionId: `generation-refund:${ID}:blue:1`,
          fromAccountId: 0,
          toAccountId: 990004821,
          amount: 300,
          type: 7,
          description: 'Refund: generation (moderator)',
          details: {
            workflowId: ID,
            moderatorRefund: true,
            moderatorId: ACTOR,
            reason: 'Charged for outputs it never got',
            refundAttemptId: expect.any(String),
            refundChoice: 'whole',
            refundRequest: { kind: 'whole' },
            idempotencyKey: expect.stringMatching(/^submission:/),
          },
        }),
      },
      expect.objectContaining({
        body: expect.objectContaining({
          externalTransactionId: `generation-refund:${ID}:yellow:1`,
          amount: 50,
        }),
      }),
    ]);
    expect(await logged()).toEqual([
      {
        userId: ACTOR,
        entityId: 990004821,
        details: {
          workflowId: ID,
          refunded: { blue: 300, yellow: 50 },
          reason: 'Charged for outputs it never got',
          choice: 'whole',
          idempotencyKey: expect.stringMatching(/^submission:/),
        },
      },
    ]);

    // A second refund changes nothing and logs nothing.
    expect(await refund()).toMatchObject({ done: 'refund', alreadyRefunded: true, refunded: {} });
    expect(refundPosts()).toHaveLength(2);
    expect(await logged()).toHaveLength(1);
  });

  it('refuses a request still running, which the orchestrator may yet credit back', async () => {
    WORKFLOW_REFUND.ready = true;
    workflow = { ...(workflow as object), status: 'Processing' };
    expect(await refund()).toMatchObject({
      status: 409,
      data: { error: expect.stringMatching(/still running/) },
    });
    expect(refundPosts()).toEqual([]);
    expect(await logged()).toEqual([]);
  });

  it('refunds a set amount split by each charge, then only what is left, never past the charge', async () => {
    WORKFLOW_REFUND.ready = true;
    // 70 of 350 charged: 300 blue and 50 yellow, so 60 blue and 10 yellow.
    expect(await refund(undefined, undefined, undefined, 70)).toMatchObject({
      done: 'refund',
      refunded: { blue: 60, yellow: 10 },
    });
    // More than is left is refused, not cut down.
    expect(await refund(undefined, undefined, undefined, 281)).toMatchObject({
      status: 400,
      data: { error: expect.stringMatching(/Only 280 Buzz is left/) },
    });
    // The whole refund now gives back the rest, under the next credit of each account.
    expect(await refund()).toMatchObject({ done: 'refund', refunded: { blue: 240, yellow: 40 } });
    expect(refundPosts().map((p) => p.body.externalTransactionId)).toEqual([
      `generation-refund:${ID}:blue:1`,
      `generation-refund:${ID}:yellow:1`,
      `generation-refund:${ID}:blue:2`,
      `generation-refund:${ID}:yellow:2`,
    ]);
    expect(await refund(undefined, undefined, undefined, 1)).toMatchObject({ status: 400 });
    expect(await refund()).toMatchObject({ alreadyRefunded: true, refunded: {} });
  });

  it('pays one submit once, even when its answer and its read-back were both lost', async () => {
    WORKFLOW_REFUND.ready = true;
    workflow = legs([{ type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE }]);
    const answer = fetchMock.getMockImplementation()!;
    let readBackDown = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = new URL(String(url));
      if (readBackDown && u.pathname.startsWith('/transactions/generation-refund') && !init?.method)
        return ledger.size ? new Response('down', { status: 503 }) : answer(url, init);
      return answer(url, init);
    });
    const key = crypto.randomUUID();
    expect(await refund(undefined, undefined, undefined, 100, key)).toMatchObject({
      status: 502,
      data: {
        error: expect.stringMatching(/could not confirm it\. Try again: it is not paid twice/),
      },
    });
    readBackDown = false;
    // The same submit again: the credit it already made is found, nothing more is sent.
    expect(await refund(undefined, undefined, undefined, 100, key)).toMatchObject({
      done: 'refund',
      alreadyRefunded: true,
    });
    expect(refundPosts()).toHaveLength(1);
    // The credit the first submit could not confirm is in the history once, from the retry.
    expect((await logged()).map((r) => (r.details as { refunded: object }).refunded)).toEqual([
      { blue: 100 },
    ]);
    // A new decision is a new submit, and may refund again within what is left.
    expect(await refund(undefined, undefined, undefined, 100)).toMatchObject({
      refunded: { blue: 100 },
    });
  });

  it('refuses to finish a submit with a different amount than it started with', async () => {
    WORKFLOW_REFUND.ready = true;
    refuse.set('yellow', 500);
    const key = crypto.randomUUID();
    expect(await refund(undefined, undefined, undefined, 70, key)).toMatchObject({ status: 502 });
    refuse.clear();
    expect(await refund(undefined, undefined, undefined, 80, key)).toMatchObject({
      status: 409,
      data: { error: expect.stringMatching(/already started as a set amount of 70 Buzz/) },
    });
    // The same amount finishes it: yellow's 10, nothing more for blue.
    expect(await refund(undefined, undefined, undefined, 70, key)).toMatchObject({
      refunded: { yellow: 10 },
    });
  });

  it('splits a set amount by what is left in each account, to the Buzz', async () => {
    WORKFLOW_REFUND.ready = true;
    // Blue fully back already; all 50 of a set amount of 50 go to yellow, not a share of it.
    ledger.set(`refund-${BLUE}`, { date: '2026-12-14T09:00:00Z', amount: 300 });
    expect(await refund(undefined, undefined, undefined, 50)).toMatchObject({
      refunded: { yellow: 50 },
    });
  });

  it('counts a reversal made before refunds were credits, and refunds only the rest', async () => {
    WORKFLOW_REFUND.ready = true;
    ledger.set(`refund-${BLUE}`, { date: '2026-12-14T09:00:00Z', amount: 300 });
    expect(await refund()).toMatchObject({ done: 'refund', refunded: { yellow: 50 } });
    expect(refundPosts()).toHaveLength(1);
  });
  it('refuses while off, without the permission, or without a reason, and moves no Buzz', async () => {
    WORKFLOW_REFUND.ready = false;
    expect(await refund()).toMatchObject({ status: 409 });
    WORKFLOW_REFUND.ready = true;
    expect(await refund('x', { 'user.generations.view': true })).toMatchObject({ status: 403 });
    expect(await refund('   ')).toMatchObject({ status: 400 });
    expect(refundPosts()).toEqual([]);
    expect(await logged()).toEqual([]);
  });

  it('leaves alone a request the orchestrator already gave back in part, or paid from a fund', async () => {
    WORKFLOW_REFUND.ready = true;
    workflow = legs([
      { type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE },
      { type: 'Credit', amount: 100, accountType: 'Blue', id: 'c1' },
    ]);
    expect(await refund()).toMatchObject({ status: 409 });
    workflow = legs([{ type: 'Debit', amount: 300, accountType: 'Blue', id: 'fund-12' }]);
    expect(await refund()).toMatchObject({ status: 409 });
    expect(refundPosts()).toEqual([]);
  });

  it('refunds nothing and logs nothing when another refund takes the same credit first', async () => {
    WORKFLOW_REFUND.ready = true;
    workflow = legs([{ type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE }]);
    // Both read no credit; the other's lands first under the same id, so this one is refused.
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && new URL(String(url)).pathname === '/transaction')
        ledger.set(`generation-refund:${ID}:blue:1`, {
          date: '2026-12-15T12:00:00Z',
          amount: 300,
          details: { refundAttemptId: 'the-other-call' },
        });
      return answer(url, init);
    });
    expect(await refund()).toMatchObject({
      status: 409,
      data: { error: expect.stringMatching(/same moment/), refunded: {} },
    });
    expect(await logged()).toEqual([]);
  });

  it('counts a credit that landed although its answer was lost, by its own attempt id', async () => {
    WORKFLOW_REFUND.ready = true;
    workflow = legs([{ type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE }]);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && new URL(String(url)).pathname === '/transaction') {
        await answer(url, init);
        return new Response('lost', { status: 504 });
      }
      return answer(url, init);
    });
    expect(await refund()).toMatchObject({ done: 'refund', refunded: { blue: 300 } });
    expect(await logged()).toMatchObject([{ details: { refunded: { blue: 300 } } }]);
  });

  it('shows a request it cannot refund as blocked, never as refunded', async () => {
    workflow = legs([{ type: 'Debit', amount: 300, accountType: 'Blue', id: 'fund-12' }]);
    let res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.refund).toMatchObject({
      kind: 'ready',
      refunded: false,
      blocked: expect.any(String),
    });
    workflow = legs([
      { type: 'Debit', amount: 100, accountType: 'Blue', id: BLUE },
      { type: 'Credit', amount: 30, accountType: 'Blue', id: 'c1' },
    ]);
    res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.refund).toMatchObject({
      refunded: false,
      blocked: expect.stringContaining('30 of the 100'),
      accounts: [{ accountType: 'blue', charged: 100, refunded: 30 }],
    });
    // More than it charged is no whole-leg picture either: blocked, as the App Blocks refund does.
    workflow = legs([
      { type: 'Debit', amount: 100, accountType: 'Blue', id: BLUE },
      { type: 'Credit', amount: 150, accountType: 'Blue', id: 'c1' },
    ]);
    res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.refund).toMatchObject({ refunded: false, blocked: expect.any(String) });
  });

  it('logs only what landed when one account fails, and says which failed', async () => {
    WORKFLOW_REFUND.ready = true;
    const KEY = crypto.randomUUID();
    refuse.set('yellow', 500);
    expect(await refund(undefined, undefined, undefined, undefined, KEY)).toMatchObject({
      status: 502,
      data: { refunded: { blue: 300 } },
    });
    expect(await logged()).toMatchObject([{ details: { refunded: { blue: 300 } } }]);
    // The decision paid one of its two parts: not finished until the retry sends the other.
    const decision = async () => {
      const res = await getGenerationRequest(ID, asService);
      if (res.kind !== 'found' || res.refund.kind !== 'ready') throw new Error(res.kind);
      return res.refund.byDecision[`submission:${KEY}`];
    };
    expect(await decision()).toEqual({
      paid: { blue: 300 },
      request: { kind: 'whole' },
      finished: false,
    });
    refuse.clear();
    expect(await refund(undefined, undefined, undefined, undefined, KEY)).toMatchObject({
      done: 'refund',
      refunded: { yellow: 50 },
    });
    expect(await decision()).toEqual({
      paid: { blue: 300, yellow: 50 },
      request: { kind: 'whole' },
      finished: true,
    });
  });

  it('sends a moderator with no orchestrator sign-in to sign in', async () => {
    WORKFLOW_REFUND.ready = true;
    const thrown = await refund(undefined, undefined, 990000081).catch((e: unknown) => e);
    expect(thrown).toMatchObject({ status: 303, location: signInPath(`/generation/${ID}`) });
    expect(refundPosts()).toEqual([]);
  });

  it('shows what is charged and already refunded, and the refunds in the history', async () => {
    ledger.set(`refund-${BLUE}`, { date: '2026-12-14T09:00:00Z', amount: 300 });
    let res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.refund).toEqual({
      kind: 'ready',
      refunded: false,
      blocked: null,
      accounts: [
        { accountType: 'blue', charged: 300, refunded: 300, refundedAt: '2026-12-14T09:00:00Z' },
        { accountType: 'yellow', charged: 50, refunded: 0, refundedAt: null },
      ],
      byDecision: {},
    });
    // The orchestrator's own refund (a failed step) counts as refunded, with nothing on the ledger.
    ledger.clear();
    workflow = legs([
      { type: 'Debit', amount: 300, accountType: 'Blue', id: BLUE },
      { type: 'Credit', amount: 300, accountType: 'Blue', id: 'c1' },
    ]);
    WORKFLOW_REFUND.ready = true;
    await db.exec(`INSERT INTO "User" (id, username) VALUES (${ACTOR}, 'mod-r')`);
    await db.exec(`INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", details)
      VALUES (${ACTOR}, 'generationWorkflow:refund', 'user', 990004821,
        '{"workflowId":"${ID}","refunded":{"blue":300},"reason":"never delivered"}')`);
    res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.refund).toEqual({
      kind: 'ready',
      refunded: true,
      blocked: null,
      accounts: [{ accountType: 'blue', charged: 300, refunded: 300, refundedAt: null }],
      byDecision: {},
    });
    expect(res.history.request).toMatchObject([
      { moderator: 'mod-r', refunded: { blue: 300 }, reason: 'never delivered' },
    ]);
    // No ledger id reaches the page.
    expect(JSON.stringify(res)).not.toContain(BLUE);
  });

  it('says the refund state is unknown when the ledger cannot be asked', async () => {
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      String(url).startsWith('https://buzz.example')
        ? new Response('down', { status: 503 })
        : answer(url, init)
    );
    const res = await getGenerationRequest(ID, asService);
    if (res.kind !== 'found') throw new Error(res.kind);
    expect(res.refund).toMatchObject({ kind: 'unknown' });
  });
});

describe('the request page when the auth hub fails', () => {
  // A fresh moderator per case: the exchanged token is cached in-process once a case succeeds.
  const loadAsModerator = (id: number) =>
    load({
      params: { workflowId: ID },
      locals: { user: { id }, grants: { 'user.generations.view': true } },
      url: new URL(`https://mods.example/generation/${ID}`),
      setHeaders: () => {},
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
