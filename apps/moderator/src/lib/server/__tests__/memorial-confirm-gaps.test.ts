import { beforeEach, describe, expect, it, vi } from 'vitest';

// What the moderator is told after confirming a memorialization: each part the server reports as not
// done becomes a line of the warning, so it is not read as complete.

vi.mock('$lib/server/db', async () => {
  const { capturingDb } = await import('../../../test/capture-sql');
  return { dbRead: capturingDb([]), dbWrite: capturingDb([]) };
});
vi.mock('$env/dynamic/private', () => ({
  env: { CIVITAI_APP_URL: 'https://civitai.com', WEBHOOK_TOKEN: 'shared-secret' },
}));
vi.mock('$app/server', () => ({
  getRequestEvent: () => ({
    locals: {},
    request: { headers: new Headers({ cookie: 'civ-token=the-moderators-session' }) },
  }),
}));

const { confirmMemorial } = await import('../user-actions.service');

const COMPLETE = {
  status: 'active',
  sessionsRevoked: true,
  keysRevoked: true,
  runnerAuthorizationsRevoked: true,
  orchestratorConfirmed: true,
};

const confirmWith = (body: Record<string, unknown>) => {
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )
  );
  return confirmMemorial(8, '2026-12-01T00:00:00.000Z');
};

beforeEach(() => vi.unstubAllGlobals());

describe('confirmMemorial', () => {
  it('reports runner authorizations left unrevoked', async () => {
    expect(await confirmWith({ ...COMPLETE, runnerAuthorizationsRevoked: false })).toEqual({
      ok: true,
      warning: 'Memorialized, but its recipe runner authorizations were not revoked.',
    });
  });

  it('has no warning when every part completed', async () => {
    expect(await confirmWith(COMPLETE)).toEqual({ ok: true });
  });
});
