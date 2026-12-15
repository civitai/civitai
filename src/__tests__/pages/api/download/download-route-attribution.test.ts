import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The SEAM between the download route's session and the storage-resolver
 * attribution it hands `getFileForModelVersion`.
 *
 * The call-site ledger (`src/utils/__tests__/resolve-caller-seam.test.ts`) pins
 * that the route passes `caller: 'download-route'` and DERIVES the actor with
 * `resolveActorFor(...)`, but it reads source text and cannot see WHAT is
 * passed to it: `resolveActorFor(undefined)` would report every download as
 * `anon` and stay green there. These drive the real route with three distinct
 * sessions and assert the exact attribution each produces, so a hardcoded value
 * or the wrong variable fails at least two of them.
 */

const {
  mockGetServerAuthSession,
  mockGetFileForModelVersion,
  mockHasExceededLimit,
  mockIncrement,
  mockModelVersionEvent,
  mockBustUserDownloadsCache,
  mockGetWorkflow,
} = vi.hoisted(() => ({
  mockGetServerAuthSession: vi.fn(),
  mockGetFileForModelVersion: vi.fn(),
  mockHasExceededLimit: vi.fn(),
  mockIncrement: vi.fn(),
  mockModelVersionEvent: vi.fn(),
  mockBustUserDownloadsCache: vi.fn(),
  mockGetWorkflow: vi.fn(),
}));

vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: mockGetServerAuthSession,
}));

vi.mock('~/server/services/file.service', () => ({
  getFileForModelVersion: mockGetFileForModelVersion,
}));

vi.mock('~/server/services/user.service', () => ({
  bustUserDownloadsCache: mockBustUserDownloadsCache,
}));

vi.mock('~/server/clickhouse/client', () => ({
  clickhouse: undefined,
  Tracker: class {
    modelVersionEvent = mockModelVersionEvent;
  },
}));

vi.mock('~/server/utils/rate-limiting', () => ({
  createLimiter: () => ({
    hasExceededLimit: mockHasExceededLimit,
    increment: mockIncrement,
    getCount: vi.fn(),
  }),
}));

// The orchestrator, which holds a shared quant's file.
vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getWorkflow: mockGetWorkflow,
}));

vi.mock('~/server/utils/endpoint-helpers', () => ({
  PublicEndpoint: (handler: (req: NextApiRequest, res: NextApiResponse) => unknown) => handler,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { resetEnv } from '~/__tests__/mocks/env.mock';
import handler from '~/pages/api/download/models/[modelVersionId]';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
const mockLogToAxiom = loggingMock.logToAxiom;

const mockFindUnique = dbMock.dbRead.keyValue.findUnique;
const REDIRECT_URL = 'https://example.invalid/signed/model.safetensors';

function run(query: Record<string, string> = {}) {
  const req = {
    method: 'GET',
    url: '/api/download/models/123',
    query: { modelVersionId: '123', ...query },
    headers: { 'user-agent': 'test-agent/1.0' },
    socket: { remoteAddress: '203.0.113.7' },
  } as unknown as NextApiRequest;

  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    redirect: vi.fn().mockReturnThis(),
    setHeader: vi.fn().mockReturnThis(),
    headersSent: false,
  } as unknown as NextApiResponse;

  return { promise: handler(req, res), res };
}

const attributionArg = () => mockGetFileForModelVersion.mock.calls[0][0].attribution;

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  resetEnv();
  mockFindUnique.mockResolvedValue(null);
  mockHasExceededLimit.mockResolvedValue(false);
  mockIncrement.mockResolvedValue(undefined);
  mockLogToAxiom.mockResolvedValue(undefined);
  mockModelVersionEvent.mockResolvedValue(undefined);
  mockBustUserDownloadsCache.mockResolvedValue(undefined);
  mockGetFileForModelVersion.mockResolvedValue({
    status: 'success',
    url: REDIRECT_URL,
    // Read by the route's sampled url-expiry log before it redirects.
    urlExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
    sizeKB: 1024,
    fileId: 1,
    modelId: 1,
    nsfw: false,
    inEarlyAccess: false,
    isDownloadable: true,
    published: true,
    metadata: {},
  });
});

describe('the download route attributes its resolve to the session behind it', () => {
  it.each([
    ['no session', 'anon', null],
    ['a signed-in user', 'user', { user: { id: 42 } }],
    ['the system account an internal service authenticates as', 'internal', { user: { id: -1 } }],
  ] as const)('%s -> actor %s', async (_label, actor, session) => {
    mockGetServerAuthSession.mockResolvedValue(session);
    const { promise, res } = run();
    await promise;

    expect(mockGetFileForModelVersion).toHaveBeenCalledTimes(1);
    expect(attributionArg()).toStrictEqual({ caller: 'download-route', actor });
    expect(res.redirect).toHaveBeenCalledWith(REDIRECT_URL);
  });
});

describe('a shared quant', () => {
  const QUANT_URL = 'https://orchestration.example.invalid/blobs/quant-fp8?sig=x';
  const workflow = (available: boolean) => ({
    data: {
      id: 'wf-q',
      steps: [
        {
          $type: 'modelQuantization',
          status: 'succeeded',
          input: { model: 'urn:air:flux1:checkpoint:civitai:1@123', format: 'fp8' },
          output: { model: { id: 'blob-q', available, url: QUANT_URL } },
        },
      ],
    },
    response: { status: 200 },
  });

  beforeEach(() => {
    mockGetServerAuthSession.mockResolvedValue({ user: { id: 42 } });
    dbMock.dbRead.quantShare.findFirst.mockResolvedValue({
      id: 5,
      sourceFileId: 77,
      workflowId: 'wf-q',
      format: 'fp8',
      status: 'available',
    } as never);
    mockGetWorkflow.mockResolvedValue(workflow(true));
  });
  const cacheControl = (res: NextApiResponse) =>
    (res.setHeader as ReturnType<typeof vi.fn>).mock.calls
      .filter(([name]) => name === 'Cache-Control')
      .at(-1)?.[1];

  it('counts a source file download as a download of the version', async () => {
    const { promise, res } = run();
    await promise;

    expect(res.redirect).toHaveBeenCalledWith(REDIRECT_URL);
    expect(mockModelVersionEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'Download' })
    );
    expect(mockBustUserDownloadsCache).toHaveBeenCalledWith(42);
  });

  it("serves the quant's file once its source file passes the gate, without counting a download", async () => {
    const { promise, res } = run({ quantId: '5' });
    await promise;

    expect(mockGetFileForModelVersion.mock.calls[0][0]).toMatchObject({
      modelVersionId: 123,
      fileId: 77,
    });
    expect(res.redirect).toHaveBeenCalledWith(QUANT_URL);
    expect(mockModelVersionEvent).not.toHaveBeenCalled();
    expect(mockBustUserDownloadsCache).not.toHaveBeenCalled();
  });

  it('answers 410, uncached, once the orchestrator no longer holds the file', async () => {
    mockGetWorkflow.mockResolvedValue(workflow(false));
    const { promise, res } = run({ quantId: '5' });
    await promise;

    expect(res.status).toHaveBeenCalledWith(410);
    expect(cacheControl(res)).toBe('private, no-store');
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('answers 503, uncached, when the orchestrator does not answer', async () => {
    mockGetWorkflow.mockRejectedValue(new Error('unreachable'));
    const { promise, res } = run({ quantId: '5' });
    await promise;

    expect(res.status).toHaveBeenCalledWith(503);
    expect(cacheControl(res)).toBe('private, no-store');
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('answers 404 for a quant that is not shared on this version', async () => {
    dbMock.dbRead.quantShare.findFirst.mockResolvedValue(null as never);
    const { promise, res } = run({ quantId: '6' });
    await promise;

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockGetFileForModelVersion).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });
});
