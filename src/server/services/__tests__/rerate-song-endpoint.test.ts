import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { dbMock, redisMock } from '~/__tests__/mocks';
import type * as ClickhouseClient from '~/server/clickhouse/client';

// The wrapper and the session read are unmocked: only a moderator's session reaches the re-rate.
const { hubSession, rerateSong } = vi.hoisted(() => ({
  hubSession: { current: null as null | { user: Record<string, unknown> } },
  rerateSong: vi.fn(),
}));

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/auth/bearer-token', () => ({
  getSessionFromBearerToken: vi.fn(async () => null),
}));
vi.mock('~/server/auth/session-client', () => ({
  getHubSession: vi.fn(async () => hubSession.current),
  maybeRollHubCookie: vi.fn(async () => undefined),
  sessionClient: { getSessionUserById: vi.fn(async () => null) },
}));
vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseClient>()),
  Tracker: class {
    retoolAudit = vi.fn();
  },
}));
// The scan pipeline's re-rate reads verdicts, writes the level and signals the orchestrator.
vi.mock('~/server/services/image-scan-pipeline', () => ({ rerateSong }));

const { default: handler } = (await import('~/server/api-routes/mod/image/rerate-song')) as {
  default: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;
};

const MODERATOR = { id: 4242, username: 'mod', isModerator: true, bannedAt: null, permissions: [] };
const MEMBER = { ...MODERATOR, isModerator: false };
const SONG = 77;

async function call(body: Record<string, unknown>) {
  const req = {
    method: 'POST',
    url: '/api/mod/image/rerate-song',
    headers: { host: 'civitai.com' },
    query: {},
    body,
    cookies: {},
  } as unknown as NextApiRequest;
  let status = 200;
  let json: unknown;
  const headers = new Map<string, unknown>();
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(value: unknown) {
      json = value;
      return res;
    },
    send(value: unknown) {
      json = value;
      return res;
    },
    setHeader(name: string, value: unknown) {
      headers.set(name.toLowerCase(), value);
      return res;
    },
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    end: () => res,
    on: () => res,
    once: () => res,
  } as unknown as NextApiResponse;
  await handler(req, res);
  return { status, json };
}

const imageRow = dbMock.dbWrite.image.findUnique as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  hubSession.current = { user: MODERATOR };
  redisMock.sysRedis.multi.mockImplementation(() => ({
    set: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
    exec: vi.fn(async () => ['OK', 1]),
  }));
  imageRow.mockResolvedValue({ type: 'audio' });
  rerateSong.mockResolvedValue(undefined);
});

describe('/api/mod/image/rerate-song', () => {
  it('re-rates a song', async () => {
    const { status, json } = await call({ songId: SONG });
    expect(status).toBe(200);
    expect(rerateSong).toHaveBeenCalledExactlyOnceWith(SONG);
    expect(json).toEqual({ songId: SONG });
  });

  it.each([
    ['no session', null, 401],
    ['a non-moderator session', { user: MEMBER }, 403],
  ])('refuses %s without re-rating', async (_label, session, expected) => {
    hubSession.current = session;
    expect((await call({ songId: SONG })).status).toBe(expected);
    expect(rerateSong).not.toHaveBeenCalled();
  });

  it('refuses an image that is not a song', async () => {
    imageRow.mockResolvedValue({ type: 'image' });
    expect((await call({ songId: SONG })).status).toBe(400);
    expect(rerateSong).not.toHaveBeenCalled();
  });

  it('answers 404 for an image that does not exist', async () => {
    imageRow.mockResolvedValue(null);
    expect((await call({ songId: SONG })).status).toBe(404);
    expect(rerateSong).not.toHaveBeenCalled();
  });

  it('refuses a request without a song id', async () => {
    expect((await call({})).status).toBe(400);
    expect(rerateSong).not.toHaveBeenCalled();
  });
});
