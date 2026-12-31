import type { RequestEvent } from '@sveltejs/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const service = vi.hoisted(() => ({
  listRequestsFor: vi.fn(),
  answerRequest: vi.fn(),
  listAgentRequests: vi.fn(),
  createRequest: vi.fn(),
  withdrawRequest: vi.fn(),
}));
vi.mock('../mod-requests.service', async (original) => ({
  ...(await original<typeof import('../mod-requests.service')>()),
  ...service,
}));
vi.mock('../moderator-db', () => ({ getModeratorDb: () => ({}) }));
vi.mock('../db', () => ({ dbRead: {}, dbWrite: {} }));

import { GET, POST } from '../../../routes/api/mod-requests/+server';
import { POST as WITHDRAW } from '../../../routes/api/mod-requests/withdraw/+server';
import { actions, load } from '../../../routes/requests/+page.server';

const ORIGIN = 'https://moderator.example.test';
const TOKEN = { tokenClient: 'mod-requests', tokenCredential: 'MOD_REQUESTS_TOKEN' } as const;
const MODERATOR = { id: 7, username: 'alex', roles: ['moderator:image'] };
const ADMIN = { ...MODERATOR, roles: ['moderator:admin'] };

const apiEvent = (path: string, method: string, locals: object) => {
  const url = new URL(path, ORIGIN);
  return {
    url,
    request: new Request(url, { method }),
    params: {},
    locals,
  } as unknown as RequestEvent;
};

const pageEvent = (user: object | undefined, form?: Record<string, string>) => {
  const url = new URL('/requests', ORIGIN);
  const body = new FormData();
  for (const [k, v] of Object.entries(form ?? {})) body.set(k, v);
  return { url, request: new Request(url, { method: 'POST', body }), locals: { user } } as never;
};

const statusOf = async (run: () => unknown) => {
  try {
    return ((await run()) as { status: number }).status;
  } catch (err) {
    return (err as { status: number }).status;
  }
};

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset();
});

describe('the endpoint', () => {
  const calls = [
    ['GET', (locals: object) => GET(apiEvent('/api/mod-requests', 'GET', locals) as never)],
    ['POST', (locals: object) => POST(apiEvent('/api/mod-requests', 'POST', locals) as never)],
    [
      'withdraw',
      (locals: object) => WITHDRAW(apiEvent('/api/mod-requests/withdraw', 'POST', locals) as never),
    ],
  ] as const;

  // An empty call that gets past the guard fails the schema with 400, so 401 is the guard's own answer.
  it.each(calls)('%s lets its own credential through to the schema', async (_, call) => {
    expect(await statusOf(() => call(TOKEN))).toBe(400);
  });

  it.each(calls)('%s refuses a session and every other credential', async (_, call) => {
    expect(await statusOf(() => call({ user: ADMIN }))).toBe(401);
    expect(await statusOf(() => call({}))).toBe(401);
    expect(
      await statusOf(() => call({ tokenClient: 'webhook', tokenCredential: 'MOD_INBOUND_TOKEN' }))
    ).toBe(401);
  });
});

describe('the page', () => {
  it('shows nothing to a moderator without the grant, and takes no answer', async () => {
    expect(await statusOf(() => load(pageEvent(MODERATOR)))).toBe(403);
    expect(
      await statusOf(() => actions.answer(pageEvent(MODERATOR, { requestId: '1', option: 'yes' })))
    ).toBe(403);
    expect(service.listRequestsFor).not.toHaveBeenCalled();
    expect(service.answerRequest).not.toHaveBeenCalled();
  });

  it('answers as the signed-in user, whatever the form says', async () => {
    service.answerRequest.mockResolvedValue({ ok: true });
    await actions.answer(
      pageEvent(ADMIN, { requestId: '1', option: 'yes', userId: '99', username: 'sam' })
    );
    expect(service.answerRequest).toHaveBeenCalledWith({
      requestId: '1',
      option: 'yes',
      note: '',
      user: { id: 7, username: 'alex' },
    });
  });

  it('says so when the tables are missing, and passes on any other failure', async () => {
    service.listRequestsFor.mockRejectedValueOnce({ code: '42P01' });
    expect(await load(pageEvent(ADMIN))).toEqual({ available: false, open: [], answered: [] });
    service.listRequestsFor.mockRejectedValueOnce(new Error('connection lost'));
    await expect(load(pageEvent(ADMIN))).rejects.toThrow('connection lost');
  });
});
