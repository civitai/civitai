import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

const { authorEnabled, session } = vi.hoisted(() => ({
  authorEnabled: vi.fn(async () => false),
  session: { value: { user: { id: 7 } } as { user: { id: number }; impersonatedBy?: number } },
}));

vi.mock('~/server/utils/endpoint-helpers', () => ({
  AuthedEndpoint:
    (handler: (req: unknown, res: unknown, user: unknown, session: unknown) => Promise<unknown>) =>
    (req: unknown, res: unknown) =>
      handler(req, res, session.value.user, session.value),
}));
vi.mock('~/server/utils/require-full-scope-session', () => ({
  requireFullScopeSession: () => true,
}));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksAuthorEnabled: authorEnabled,
  isAppBlocksEnabled: vi.fn(async () => true),
}));

const handler = (await import('~/pages/api/blocks/submit-version')).default as unknown as (
  req: NextApiRequest,
  res: NextApiResponse
) => Promise<void>;

async function call() {
  let status = 200;
  let body: unknown;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(value: unknown) {
      body = value;
      return res;
    },
    setHeader: () => res,
  } as unknown as NextApiResponse;
  await handler({ method: 'POST', query: {}, headers: {} } as unknown as NextApiRequest, res);
  return { status, body };
}

beforeEach(() => {
  vi.clearAllMocks();
  session.value = { user: { id: 7 } };
});

describe('/api/blocks/submit-version under impersonation', () => {
  it('is refused before any author check, so no version is submitted in the user’s name', async () => {
    session.value = { user: { id: 7 }, impersonatedBy: 5 };
    expect(await call()).toEqual({
      status: 403,
      body: {
        error: 'impersonation_refused',
        message: "App versions can't be submitted while impersonating",
      },
    });
    expect(authorEnabled).not.toHaveBeenCalled();
  });

  it('control: the user’s own session goes on to the author check', async () => {
    const { status } = await call();
    expect(authorEnabled).toHaveBeenCalledTimes(1);
    expect(status).toBe(403); // the author check (mocked off) refuses next, not impersonation
  });
});
