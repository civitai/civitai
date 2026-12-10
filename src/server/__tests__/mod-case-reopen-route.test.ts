import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as ClickhouseModule from '~/server/clickhouse/client';

const { session, mockAudit } = vi.hoisted(() => ({
  session: { current: null as null | { user: Record<string, unknown> } },
  mockAudit: vi.fn(),
}));

vi.mock('~/server/auth/bearer-token', () => ({ getSessionFromBearerToken: vi.fn() }));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () => session.current),
}));
vi.mock('~/server/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseModule>()),
  Tracker: class {
    retoolAudit = mockAudit;
  },
}));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));

const { env } = await import('~/env/server');
const handler = (await import('~/server/api-routes/mod/cases/reopen')).default;

// The route's own guards: the reopen reason stays out of the audit row and the query string. The case
// write itself is covered in mod-case-act-endpoint.test.ts and the moderator app.

const REASON = 'zqvox-reopen-reason-canary';
const REF = 'TD-26-K0W91N';

function call(body: Record<string, string>, query: Record<string, string> = {}) {
  const req = { method: 'POST', query, headers: {}, body };
  let statusCode = 200;
  let payload: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(data: unknown) {
      payload = data;
      return res;
    },
    setHeader: vi.fn(),
    end: () => res,
  };
  return Promise.resolve(handler(req as never, res as never)).then(() => ({
    status: statusCode,
    body: payload as Record<string, unknown>,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  // Unset, the call stops at "not configured" after the audit payload is built, before any I/O.
  Object.assign(env as Record<string, unknown>, { MOD_CASE_ACT_TOKEN: undefined });
  session.current = { user: { id: 990000418, isModerator: true, bannedAt: null, permissions: [] } };
  redisMock.sysRedis.multi.mockImplementation(() => ({
    set: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(['OK', 1]),
  }));
  redisMock.sysRedis.ttl.mockResolvedValue(60);
});

describe('/api/mod/cases/reopen', () => {
  it('keeps the reason out of the audit row', async () => {
    const { status } = await call({ ref: REF, reason: REASON });
    expect(status).toBe(503);
    expect(mockAudit).toHaveBeenCalled();
    expect(JSON.stringify(mockAudit.mock.calls)).toContain(REF);
    expect(JSON.stringify(mockAudit.mock.calls)).not.toContain(REASON);
  });

  it('refuses a reason sent in the query string, which access logs keep', async () => {
    const { status } = await call({ ref: REF }, { reason: REASON });
    expect(status).toBe(400);
  });
});
