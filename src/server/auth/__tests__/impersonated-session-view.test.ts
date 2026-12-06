import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CivitaiAuth from '@civitai/auth';

const h = vi.hoisted(() => ({ resolveSessionUser: vi.fn() }));
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  createSessionClient: () => ({ resolveSessionUser: h.resolveSessionUser }),
  readSessionToken: (cookies: Record<string, string>) =>
    cookies.t ? { value: cookies.t, slot: 'shared' } : null,
}));

import { getHubSession } from '~/server/auth/session-client';

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (claims: object) => `${b64({ alg: 'EdDSA' })}.${b64({ sub: '42', ...claims })}.sig`;
const read = (claims: object) =>
  getHubSession({ cookies: { t: token(claims) }, headers: { host: 'civitai.com' } });

// A moderator who also holds staff grants and two ordinary feature grants.
const MOD = {
  id: 42,
  username: 'mod-b',
  isModerator: true,
  permissions: ['csamReports', 'retoolToggleModerator', 'impersonation', 'crucible', 'storylines'],
};
const MEMBER = { ...MOD, isModerator: false, permissions: ['crucible', 'creatorsProgram'] };

beforeEach(() => h.resolveSessionUser.mockReset());

describe('getHubSession: an impersonation never carries moderator powers', () => {
  it('reads a moderator target as a non-moderator with only its ordinary feature grants', async () => {
    h.resolveSessionUser.mockResolvedValue({ user: MOD });
    const session = await read({ impersonatedBy: 5 });
    expect(session?.impersonatedBy).toBe(5);
    expect(session?.user.isModerator).toBe(false);
    expect(session?.user.permissions).toEqual(['crucible', 'storylines']);
  });

  it('keeps an ordinary target’s feature grants', async () => {
    h.resolveSessionUser.mockResolvedValue({ user: MEMBER });
    const session = await read({ impersonatedBy: 5 });
    expect(session?.user.permissions).toEqual(['crucible', 'creatorsProgram']);
    expect(session?.user.isModerator).toBe(false);
  });

  it('control: the same moderator signed in directly is unchanged', async () => {
    h.resolveSessionUser.mockResolvedValue({ user: MOD });
    const session = await read({});
    expect(session?.impersonatedBy).toBeUndefined();
    expect(session?.user).toEqual(MOD);
  });
});
