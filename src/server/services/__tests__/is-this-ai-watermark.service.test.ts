import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as OrchestrationClient from '@civitai/orchestration-client';
import type { NextApiRequest } from 'next';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { logToAxiom } from '~/server/logging/client';
import { isThisAiRouter } from '~/server/routers/is-this-ai.router';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import {
  getWatermarkCheckStatus,
  startWatermarkCheck,
  WATERMARK_CHECK_DAILY_LIMIT,
  WATERMARK_CHECK_GLOBAL_DAILY_LIMIT,
  WATERMARK_CHECK_SCAN_TIMEOUT_MS,
} from '~/server/services/is-this-ai-watermark.service';

// Rate limits are off under test; the daily-cap tests turn them on.
const runtime = vi.hoisted(() => ({ isTest: true }));
vi.mock('~/env/other', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    get isTest() {
      return runtime.isTest;
    },
  };
});

// Everything from the service down to the orchestrator client is real; the boundaries are the
// client package, fetch and the redis store.

const USER = 990000101;
const req = { headers: {} } as NextApiRequest;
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
  submitThrows: false,
  workflowId: 'system-1700000000000',
};
const submitted: Record<string, unknown>[] = [];
const workflow = {
  status: 'processing',
  output: undefined as unknown,
  readStatus: undefined as number | undefined,
};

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
    if (routes.submitThrows) throw new TypeError('fetch failed');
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
  getWorkflow: vi.fn(async () =>
    workflow.readStatus
      ? {
          data: undefined,
          error: { status: workflow.readStatus, detail: 'about the system account' },
          response: new Response(null, { status: workflow.readStatus }),
        }
      : {
          data: {
            id: routes.workflowId,
            status: workflow.status,
            steps: [{ $type: 'watermarkDetection', name: '0', output: workflow.output }],
          },
          response: new Response(null, { status: 200 }),
        }
  ),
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
  runtime.isTest = true;
  store.clear();
  submitted.length = 0;
  routes.head = undefined;
  routes.bytes = undefined;
  routes.submitStatus = undefined;
  routes.submitDetail = undefined;
  routes.submitThrows = false;
  routes.workflowId = 'system-1700000000000';
  workflow.status = 'processing';
  workflow.output = undefined;
  workflow.readStatus = undefined;
  redisMock.redis.packed.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.redis.packed.set.mockImplementation(async (key: string, value: unknown) => {
    store.set(key, value);
  });
  redisMock.redis.exists.mockImplementation(async (key: string) => (store.has(key) ? 1 : 0));
  redisMock.redis.del.mockImplementation(async (key: string) => (store.delete(key) ? 1 : 0));
  // The submit lock's release (delete if still ours); any other script is an admitting claim.
  redisMock.redis.eval.mockImplementation((async (
    _script: string,
    opts?: { keys?: string[]; arguments?: string[] }
  ) => {
    const key = opts?.keys?.[0];
    if (key && store.has(key) && store.get(key) === opts?.arguments?.[0]) {
      store.delete(key);
      return 1;
    }
    return [1];
  }) as never);
  // The submit lock: SET NX.
  redisMock.redis.set.mockImplementation((async (
    key: string,
    value: unknown,
    opts?: { NX?: boolean }
  ) => {
    if (opts?.NX && store.has(key)) return null;
    store.set(key, value);
    return 'OK';
  }) as never);
  // The cache lock in front of the blob HEAD, and the HEAD backoff.
  redisMock.redis.setNxKeepTtlWithEx.mockImplementation(async (key: string) => {
    if (store.has(key)) return false;
    store.set(key, '1');
    return true;
  });
});

async function poll(ext: string) {
  const { checkId } = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl(ext), req });
  return { checkId, status: () => getWatermarkCheckStatus({ userId: USER, checkId }) };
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
      startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('wav'), req })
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

  it('submits as the system account, not on the free tier, with an externalId per check the orchestrator accepts', async () => {
    const check = await poll('mp4');
    await check.status();
    expect(submitted[0]).not.toHaveProperty('tier');
    workflow.status = 'succeeded';
    workflow.output = { detected: true };
    await check.status();
    expect(vi.mocked(OrchestrationClient.submitWorkflow).mock.lastCall?.[0]?.client).toBe(
      internalOrchestratorClient
    );
    expect(vi.mocked(OrchestrationClient.getWorkflow).mock.lastCall?.[0]?.client).toBe(
      internalOrchestratorClient
    );
    expect(submitted[0]).toMatchObject({
      metadata: { userId: USER },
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

  it('reports a refused submit as cannot_check', async () => {
    routes.submitStatus = 400;
    expect(await (await poll('jpg')).status()).toEqual({ status: 'cannot_check' });
  });

  it('submits once when polls overlap', async () => {
    const check = await poll('jpg');
    // A first poll that gets past the scan gate but finds the queue busy, so the next polls all
    // reach the submit together.
    routes.submitStatus = 429;
    await check.status();
    routes.submitStatus = undefined;
    submitted.length = 0;
    const results = await Promise.all([check.status(), check.status(), check.status()]);
    expect(results).toEqual([{ status: 'pending' }, { status: 'pending' }, { status: 'pending' }]);
    expect(submitted).toHaveLength(1);
    // Once the lock is free, a later poll reads the workflow rather than submitting again.
    await check.status();
    expect(submitted).toHaveLength(1);
  });

  it('ends a check whose workflow the orchestrator will not read', async () => {
    const check = await poll('jpg');
    await check.status();
    workflow.readStatus = 404;
    expect(await check.status()).toEqual({ status: 'cannot_check' });
  });

  it('submits again, with the same externalId, after a submit that got no response', async () => {
    routes.submitThrows = true;
    const check = await poll('jpg');
    expect(await check.status()).toEqual({ status: 'pending' });
    routes.submitThrows = false;
    expect(await check.status()).toEqual({ status: 'pending' });
    expect(submitted.length).toBeGreaterThan(1);
    expect(new Set(submitted.map((body) => body.externalId)).size).toBe(1);
  });

  it('ends a check whose submit is still busy at the scan timeout', async () => {
    routes.submitStatus = 429;
    const check = await poll('jpg');
    expect(await check.status()).toEqual({ status: 'pending' });
    vi.useFakeTimers({ now: Date.now() + WATERMARK_CHECK_SCAN_TIMEOUT_MS + 1000 });
    try {
      expect(await check.status()).toEqual({ status: 'cannot_check' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits again, with the same externalId, when the workflow exists but was not returned', async () => {
    routes.submitStatus = 409;
    const check = await poll('jpg');
    expect(await check.status()).toEqual({ status: 'pending' });
    routes.submitStatus = undefined;
    expect(await check.status()).toEqual({ status: 'pending' });
    expect(submitted).toHaveLength(2);
    expect(submitted[1].externalId).toBe(submitted[0].externalId);
  });

  it('submits again on the next poll when the queue is busy', async () => {
    routes.submitStatus = 429;
    const check = await poll('jpg');
    expect(await check.status()).toEqual({ status: 'pending' });
    routes.submitStatus = undefined;
    expect(await check.status()).toEqual({ status: 'pending' });
    expect(submitted).toHaveLength(2);
    expect(submitted[1].externalId).toBe(submitted[0].externalId);
  });

  it("keeps a failed read's error from the caller and asks again", async () => {
    const check = await poll('jpg');
    await check.status();
    workflow.readStatus = 503;
    expect(await check.status()).toEqual({ status: 'pending' });
    workflow.readStatus = undefined;
    workflow.status = 'succeeded';
    workflow.output = { detected: false };
    expect(await check.status()).toEqual({ status: 'done', found: false });
  });
});

describe('the daily cap', () => {
  beforeEach(() => {
    runtime.isTest = false;
    routes.head = headWith(verdictHeaders.clean);
  });
  const usedToday = (n: number) =>
    redisMock.redis.packed.hGet.mockResolvedValue(
      Array.from({ length: n }, () => Date.now() - 60_000) as never
    );

  it("answers quota past the user's cap, submits nothing and leaves the site's checks alone", async () => {
    const recent = (n: number) => Array.from({ length: n }, () => Date.now() - 60_000);
    redisMock.redis.packed.hGet.mockImplementation((async (key: string) =>
      key.includes('isThisAi:global') ? recent(0) : recent(WATERMARK_CHECK_DAILY_LIMIT)) as never);
    const siteClaims = () =>
      redisMock.redis.eval.mock.calls.filter(([, opts]) =>
        String((opts as { keys?: string[] })?.keys?.[0]).includes('isThisAi:global')
      ).length;
    const before = siteClaims();
    expect(await (await poll('jpg')).status()).toEqual({ status: 'quota' });
    expect(submitted).toHaveLength(0);
    expect(siteClaims()).toBe(before);
    expect(vi.mocked(logToAxiom)).toHaveBeenLastCalledWith(
      expect.objectContaining({ payload: { outcome: 'quota:user' } })
    );
  });

  it("answers quota once the site's cap is reached, though the user is under theirs", async () => {
    const recent = (n: number) => Array.from({ length: n }, () => Date.now() - 60_000);
    redisMock.redis.packed.hGet.mockImplementation((async (key: string) =>
      key.includes('isThisAi:global')
        ? recent(WATERMARK_CHECK_GLOBAL_DAILY_LIMIT)
        : recent(1)) as never);
    const userClaims = () =>
      redisMock.redis.eval.mock.calls.filter(([, opts]) =>
        String((opts as { keys?: string[] })?.keys?.[0]).includes('daily-check')
      ).length;
    const before = userClaims();
    expect(await (await poll('jpg')).status()).toEqual({ status: 'quota' });
    expect(submitted).toHaveLength(0);
    // A day the site's ceiling ran out is its own outcome, not the user's cap.
    expect(vi.mocked(logToAxiom)).toHaveBeenLastCalledWith(
      expect.objectContaining({ payload: { outcome: 'quota:site' } })
    );
    // The user's slot is claimed, then given back: the site's refusal costs the user nothing.
    expect(userClaims()).toBe(before + 2);
  });

  it('submits the last check under the cap (control)', async () => {
    usedToday(WATERMARK_CHECK_DAILY_LIMIT - 1);
    expect(await (await poll('jpg')).status()).toEqual({ status: 'pending' });
    expect(submitted).toHaveLength(1);
  });

  it('counts a repeat of an answered check only once', async () => {
    usedToday(0);
    const claims = () =>
      redisMock.redis.eval.mock.calls.filter(([, opts]) =>
        String((opts as { keys?: string[] })?.keys?.[0]).includes('daily-check')
      ).length;
    const before = claims();
    const check = await poll('jpg');
    await check.status();
    workflow.status = 'succeeded';
    workflow.output = { detected: true };
    await check.status();
    const counted = claims();
    expect(counted).toBe(before + 1);
    const again = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('jpg'), req });
    expect(again.checkId).toBe(check.checkId);
    expect(claims()).toBe(counted);
  });

  it('refuses when the count cannot be read, rather than admitting', async () => {
    redisMock.redis.packed.hGet.mockRejectedValue(new Error('cluster down'));
    await expect(poll('jpg')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(submitted).toHaveLength(0);
  });
});

describe('a check that could not answer', () => {
  beforeEach(() => {
    routes.head = headWith(verdictHeaders.clean);
  });

  it('is reused while open, and replaced by a new check once it fails', async () => {
    const check = await poll('jpg');
    await check.status();
    const again = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('jpg'), req });
    expect(again.checkId).toBe(check.checkId);

    workflow.status = 'failed';
    expect(await check.status()).toEqual({ status: 'cannot_check' });
    const retry = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('jpg'), req });
    expect(retry.checkId).not.toBe(check.checkId);
  });

  it('gives a retry a new check whether the scan refused the file or the check failed', async () => {
    routes.head = headWith(verdictHeaders.blocked);
    const refused = await poll('png');
    expect(await refused.status()).toEqual({ status: 'cannot_check' });
    const retry = await startWatermarkCheck({ userId: USER, uploadUrl: uploadUrl('png'), req });
    expect(retry.checkId).not.toBe(refused.checkId);
  });
});

describe('what the caller can tell apart', () => {
  // Through the real router, as the page calls it.
  const caller = (id = USER) =>
    isThisAiRouter.createCaller({
      acceptableOrigin: true,
      user: { id, username: 'Fox', isModerator: false, muted: false, onboarding: 0x1f },
      tokenScope: TokenScope.Full,
      req: { headers: {} },
      features: { trpcFlagGuardPerRequest: true, isThisAiWatermark: true },
      track: {},
    } as never);

  beforeEach(() => {
    dbMock.dbWrite.user.findUnique.mockResolvedValue({ muted: false, bannedAt: null } as never);
    // No user has an orchestrator token: the check runs on the system account alone.
    redisMock.sysRedis.hGet.mockResolvedValue(null as never);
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

  it('gives another user nothing for a check', async () => {
    routes.head = headWith(verdictHeaders.clean);
    const { checkId } = await caller().checkWatermark({ uploadUrl: uploadUrl('jpg') });
    await expect(caller(USER + 1).watermarkStatus({ checkId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // Control: the owner gets the check, and only the owner's poll submitted it.
    expect(await caller().watermarkStatus({ checkId })).toEqual({ status: 'pending' });
    expect(submitted).toHaveLength(1);
  });
});
