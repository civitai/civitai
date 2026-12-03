import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OrchestrationClient from '@civitai/orchestration-client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { encodeOwnedToken } from '~/server/orchestrator/orchestrator-token-identity';
import { isThisAiRouter } from '~/server/routers/is-this-ai.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import {
  getWatermarkCheckStatus,
  startWatermarkCheck,
  WATERMARK_CHECK_SCAN_TIMEOUT_MS,
} from '~/server/services/is-this-ai-watermark.service';

// Everything from the service down to the orchestrator client is real; the boundaries are the
// client package, fetch and the redis store.

const USER = 990000101;
const TOKEN = 'user-orchestrator-token';
const ORCH = 'http://localhost:8080';
const HASH = '0123456789abcdef0123456789abcdef';
// Upload URLs come back on the public orchestrator host, which is trusted.
const uploadUrl = (ext: string) =>
  `https://orchestration.civitai.com/v2/consumer/blobs/${HASH}.${ext}`;

type Route = (request: Request) => Response;
const routes = {
  head: undefined as (() => Response) | undefined,
  bytes: undefined as Route | undefined,
  submitStatus: undefined as number | undefined,
  submitDetail: undefined as string | undefined,
  // The orchestrator names a workflow `<owning userId>-<timestamp>`.
  workflowId: `${USER}-1700000000000`,
};
const submitted: Record<string, unknown>[] = [];
const workflow = { status: 'processing', output: undefined as unknown };

const verdictHeaders = {
  clean: { 'X-NSFW-Level': 'PG', 'X-Blocked-Reason': 'none', Location: `${ORCH}/content/x` },
  // The scan never rated it.
  unrated: { 'X-NSFW-Level': 'NA', 'X-Blocked-Reason': 'none', Location: `${ORCH}/content/x` },
  blocked: {
    'X-NSFW-Level': 'X',
    'X-Blocked-Reason': 'SomeReason',
    Location: `${ORCH}/v2/consumer/blobs/blocked/x`,
  },
};

const ID3_TAG = [0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 10]; // a 10-byte tag body follows
const FRAME = [0xff, 0xfb, 0x90, 0x64];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const audioBytes = (afterTag: number[]) =>
  new Uint8Array([...ID3_TAG, ...new Array(10).fill(0), ...afterTag, ...new Array(16).fill(0)]);

function rangeResponse(bytes: Uint8Array): Route {
  return (request) => {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(request.headers.get('Range') ?? '') ?? [];
    return new Response(bytes.slice(Number(from), Number(to) + 1), { status: 206 });
  };
}

// The orchestrator client package is the boundary (setup.ts mocks it for every test): these answer
// as the real client does, with the orchestrator's own response shapes.
vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestrationClient>()),
  createCivitaiClient: vi.fn(() => ({
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    getConfig: () => ({ baseUrl: ORCH }),
  })),
  handleError: vi.fn((error: { detail?: string } | undefined) => error?.detail ?? 'error'),
  headBlob: vi.fn(async () => ({
    response: routes.head ? await routes.head() : new Response(null, { status: 503 }),
  })),
  submitWorkflow: vi.fn(async ({ body }: { body: Record<string, unknown> }) => {
    submitted.push(body);
    if (routes.submitStatus)
      return {
        data: undefined,
        error: { status: routes.submitStatus, detail: routes.submitDetail },
        response: new Response(null, { status: routes.submitStatus }),
      };
    return {
      data: { id: routes.workflowId, status: 'unassigned', steps: [] },
      response: new Response(null, { status: 200 }),
    };
  }),
  deleteWorkflow: vi.fn(async () => ({
    data: undefined,
    response: new Response(null, { status: 204 }),
  })),
  getWorkflow: vi.fn(async () => ({
    data: {
      id: routes.workflowId,
      status: workflow.status,
      steps: [{ $type: 'watermarkDetection', name: '0', output: workflow.output }],
    },
    response: new Response(null, { status: 200 }),
  })),
}));

// Reading an MP3's first bytes is a plain fetch to the orchestrator.
vi.stubGlobal(
  'fetch',
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return routes.bytes ? routes.bytes(request) : new Response(null, { status: 404 });
  })
);

const store = new Map<string, unknown>();
beforeEach(() => {
  envMock.reset();
  store.clear();
  submitted.length = 0;
  routes.head = undefined;
  routes.bytes = undefined;
  routes.submitStatus = undefined;
  routes.submitDetail = undefined;
  routes.workflowId = `${USER}-1700000000000`;
  workflow.status = 'processing';
  workflow.output = undefined;
  redisMock.redis.packed.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.redis.packed.set.mockImplementation(async (key: string, value: unknown) => {
    store.set(key, value);
  });
  redisMock.redis.exists.mockImplementation(async (key: string) => (store.has(key) ? 1 : 0));
  redisMock.redis.del.mockImplementation(async (key: string) => (store.delete(key) ? 1 : 0));
  // The cache lock in front of the blob HEAD, and the HEAD backoff.
  redisMock.redis.setNxKeepTtlWithEx.mockImplementation(async (key: string) => {
    if (store.has(key)) return false;
    store.set(key, '1');
    return true;
  });
});

async function poll(ext: string) {
  const { checkId } = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl(ext) });
  return {
    checkId,
    status: () => getWatermarkCheckStatus({ userId: USER, checkId, token: TOKEN }),
  };
}

const headWith = (headers: Record<string, string>) => () =>
  new Response(null, { status: 204, headers });

describe('the scan gate', () => {
  it('refuses a blocked blob without submitting, and says nothing of why', async () => {
    routes.head = headWith(verdictHeaders.blocked);
    const check = await poll('jpg');
    expect(await check.status()).toEqual({ status: 'cannot_check' });
    expect(submitted).toHaveLength(0);
  });

  it('submits a clean blob (control for the refusal above)', async () => {
    routes.head = headWith(verdictHeaders.clean);
    const check = await poll('jpg');
    expect(await check.status()).toEqual({ status: 'pending' });
    expect(submitted).toHaveLength(1);
  });

  it('waits on a blob still being scanned, and refuses it once the scan times out', async () => {
    const check = await poll('png');
    expect(await check.status()).toEqual({ status: 'pending' });
    expect(submitted).toHaveLength(0);

    vi.useFakeTimers({ now: Date.now() + WATERMARK_CHECK_SCAN_TIMEOUT_MS + 1000 });
    try {
      store.clear(); // the HEAD backoff
      const fresh = await poll('png');
      vi.setSystemTime(Date.now() + WATERMARK_CHECK_SCAN_TIMEOUT_MS + 1000);
      expect(await fresh.status()).toEqual({ status: 'cannot_check' });
    } finally {
      vi.useRealTimers();
    }
    expect(submitted).toHaveLength(0);
  });

  it('never submits a blob the scan did not rate, and refuses it once the scan times out', async () => {
    routes.head = headWith(verdictHeaders.unrated);
    const check = await poll('jpg');
    expect(await check.status()).toEqual({ status: 'pending' });

    vi.useFakeTimers({ now: Date.now() + WATERMARK_CHECK_SCAN_TIMEOUT_MS + 1000 });
    try {
      expect(await check.status()).toEqual({ status: 'cannot_check' });
    } finally {
      vi.useRealTimers();
    }
    expect(submitted).toHaveLength(0);
  });

  it('refuses a file the check does not offer before reading anything', async () => {
    await expect(
      startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('wav') })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('MP3, which is never scanned', () => {
  it('refuses a JPEG uploaded as audio/mpeg', async () => {
    routes.bytes = rangeResponse(new Uint8Array([...JPEG, ...new Array(32).fill(0)]));
    const check = await poll('mp3');
    expect(await check.status()).toEqual({ status: 'cannot_check' });
    expect(submitted).toHaveLength(0);
  });

  it('refuses an ID3 tag followed by something that is not audio', async () => {
    routes.bytes = rangeResponse(audioBytes(JPEG));
    const check = await poll('mp3');
    expect(await check.status()).toEqual({ status: 'cannot_check' });
    expect(submitted).toHaveLength(0);
  });

  it('refuses, rather than failing, when the bytes stop mid-read', async () => {
    routes.bytes = () =>
      new Response(
        new ReadableStream({
          pull: (controller) => controller.error(new Error('connection reset')),
        }),
        { status: 206 }
      );
    const check = await poll('mp3');
    expect(await check.status()).toEqual({ status: 'cannot_check' });
    expect(submitted).toHaveLength(0);
  });

  it('reads past the tag when the server ignores Range and sends the whole file', async () => {
    const bytes = audioBytes(FRAME);
    routes.bytes = () => new Response(bytes, { status: 200 });
    const check = await poll('mp3');
    expect(await check.status()).toEqual({ status: 'pending' });
    expect(submitted).toHaveLength(1);
  });

  it('refuses an ID3 tag too large to read past', async () => {
    // Synchsafe 0x02 0x00 0x00 0x01: a body just over 4 MB, with an audio frame after it.
    const tag = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0x02, 0x00, 0x00, 0x01]);
    routes.bytes = (request) =>
      new Response(
        /bytes=0-/.test(request.headers.get('Range') ?? '') ? tag : new Uint8Array(FRAME),
        { status: 206 }
      );
    const check = await poll('mp3');
    expect(await check.status()).toEqual({ status: 'cannot_check' });
    expect(submitted).toHaveLength(0);
  });

  it('submits a real MP3: an ID3 tag, then an audio frame', async () => {
    routes.bytes = rangeResponse(audioBytes(FRAME));
    const check = await poll('mp3');
    expect(await check.status()).toEqual({ status: 'pending' });
    expect(submitted).toHaveLength(1);
  });
});

describe('the submit', () => {
  beforeEach(() => {
    routes.head = headWith(verdictHeaders.clean);
  });

  it('submits on the free tier, with an externalId per check the orchestrator accepts', async () => {
    const check = await poll('mp4');
    await check.status();
    expect(submitted[0]).toMatchObject({
      tier: 'free',
      externalId: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/),
      tags: expect.arrayContaining(['is-this-ai']),
      steps: [
        {
          $type: 'watermarkDetection',
          input: { mediaUrl: `urn:air:other:other:orchestrator:blob@${HASH}.mp4` },
        },
      ],
    });
    expect(submitted[0].externalId).toContain(check.checkId);
  });

  it.each([
    ['found', true],
    ['not found', false],
  ])('reports the mark as %s', async (_label, detected) => {
    const check = await poll('webp');
    await check.status();
    workflow.status = 'succeeded';
    workflow.output = { detected, visual: { detected, score: 9.9 } };
    expect(await check.status()).toEqual({ status: 'done', found: detected });
  });

  it('tells an exhausted free quota from a full queue', async () => {
    routes.submitStatus = 429;
    routes.submitDetail = "Free tier quota for 'watermark-detection' is exhausted";
    expect(await (await poll('jpg')).status()).toEqual({ status: 'quota' });

    store.clear();
    routes.submitDetail = 'Too many unfinished jobs for this account.';
    expect(await (await poll('jpg')).status()).toEqual({ status: 'busy' });
  });

  it("refuses another user's check", async () => {
    const { checkId } = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('jpg') });
    await expect(
      getWatermarkCheckStatus({ userId: USER + 1, checkId, token: TOKEN })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reports a workflow the orchestrator gave to another account as unavailable', async () => {
    // Dev mode shares one token across users, so the owner check runs only outside it.
    envMock.set({ ORCHESTRATOR_MODE: 'prod' });
    routes.workflowId = `${USER + 1}-1700000000000`;
    expect(await (await poll('jpg')).status()).toEqual({ status: 'cannot_check' });
  });
});

describe('a check that could not answer', () => {
  beforeEach(() => {
    routes.head = headWith(verdictHeaders.clean);
  });

  it('is reused while open, and replaced by a new check once it fails', async () => {
    const check = await poll('jpg');
    await check.status();
    const again = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('jpg') });
    expect(again.checkId).toBe(check.checkId);

    workflow.status = 'failed';
    expect(await check.status()).toEqual({ status: 'cannot_check' });
    const retry = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('jpg') });
    expect(retry.checkId).not.toBe(check.checkId);
  });

  it('gives a retry a new check whether the scan refused the file or the check failed', async () => {
    routes.head = headWith(verdictHeaders.blocked);
    const refused = await poll('png');
    expect(await refused.status()).toEqual({ status: 'cannot_check' });
    const retry = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('png') });
    expect(retry.checkId).not.toBe(refused.checkId);
  });
});

describe('what the caller can tell apart', () => {
  // Through the real router and token lookup, as the page calls it.
  const caller = () =>
    isThisAiRouter.createCaller({
      acceptableOrigin: true,
      user: { id: USER, username: 'Fox', isModerator: false, muted: false, onboarding: 0x1f },
      tokenScope: TokenScope.Full,
      req: { headers: {} },
      features: { trpcFlagGuardPerRequest: true, isThisAiWatermark: true },
      track: {},
    } as never);

  beforeEach(() => {
    dbMock.dbWrite.user.findUnique.mockResolvedValue({ muted: false, bannedAt: null } as never);
    redisMock.sysRedis.hGet.mockResolvedValue(encodeOwnedToken(USER, TOKEN) as never);
  });

  async function check() {
    const { checkId } = await caller().checkWatermark({ uploadUrl: uploadUrl('jpg') });
    return () => caller().watermarkStatus({ checkId });
  }

  it('gets the same response for a file the scan blocked as for a check that failed', async () => {
    routes.head = headWith(verdictHeaders.blocked);
    const blocked = await (await check())();

    store.clear();
    routes.head = headWith(verdictHeaders.clean);
    const failing = await check();
    expect(await failing()).toEqual({ status: 'pending' });
    workflow.status = 'failed';
    const failed = await failing();

    expect(JSON.stringify(blocked)).toBe(JSON.stringify(failed));
  });
});
