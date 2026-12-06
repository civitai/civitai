import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';

// The REST twin of creatorProgram.joinCreatorsProgram (used by the Creator Studio /join page)
// refuses an impersonated session the same way. AuthedEndpoint is replaced by a pass-through that
// hands the handler the session under test; its own checks are covered elsewhere.
const m = vi.hoisted(() => ({
  join: vi.fn(),
  session: undefined as unknown,
}));

vi.mock('~/server/services/creator-program.service', () => ({ joinCreatorsProgram: m.join }));
vi.mock('~/server/utils/endpoint-helpers', () => ({
  AuthedEndpoint:
    (handler: (...args: unknown[]) => unknown) => (req: NextApiRequest, res: NextApiResponse) =>
      handler(req, res, (m.session as { user: unknown }).user, m.session),
}));

const route = (await import('~/pages/api/v1/creator-program/join')).default as unknown as (
  req: NextApiRequest,
  res: NextApiResponse
) => Promise<unknown>;

async function call(impersonatedBy: number | undefined) {
  m.session = { user: { id: 42 }, impersonatedBy };
  let status = 200;
  let body: Record<string, unknown> | undefined;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(value: Record<string, unknown>) {
      body = value;
      return res;
    },
  } as unknown as NextApiResponse;
  await route({ method: 'POST', headers: {}, query: {} } as unknown as NextApiRequest, res);
  return { status, body };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.join.mockResolvedValue(undefined);
});

describe('POST /api/v1/creator-program/join', () => {
  it('refuses an impersonated session and joins nothing', async () => {
    const { status, body } = await call(1);

    expect(status).toBe(403);
    expect(body).toMatchObject({ message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING });
    expect(m.join).not.toHaveBeenCalled();
  });

  it('control: the user signed in directly joins', async () => {
    const { status } = await call(undefined);

    expect(status).toBe(200);
    expect(m.join).toHaveBeenCalledWith(42);
  });
});
