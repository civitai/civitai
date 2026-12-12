import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModeratorClientError } from '@civitai/moderation';
import type { CaseActDeps } from '~/server/services/takedown-requests.service';
import '~/__tests__/mocks/logging.mock';
import { env } from '~/env/server';
import { actOnCaseAs } from '~/server/services/takedown-requests.service';

const setToken = (value: string | undefined) =>
  Object.assign(env as Record<string, unknown>, { MOD_CASE_ACT_TOKEN: value });

// `/api/mod/cases/{decide,reopen}`: pinned here are the page grant, who the action is made as, and
// which refusals reach the caller. The cases.act check and the write are the moderator app's
// (case-act.pglite.test.ts there).

const MOD = { id: 990000417, roles: ['moderator:cases'] };
const REF = 'TD-26-K0W91N';
const DECIDE = { action: 'decide', ref: REF, decision: 'removed' } as const;

const deps = {
  hasPageAccess: vi.fn<CaseActDeps['hasPageAccess']>(),
  act: vi.fn<CaseActDeps['act']>(),
};

beforeEach(() => {
  vi.clearAllMocks();
  setToken('set');
  deps.hasPageAccess.mockResolvedValue(true);
  deps.act.mockResolvedValue({ ref: REF, action: 'decide', decision: 'removed' });
});

afterAll(() => setToken(undefined));

describe('/api/mod/cases/decide and /reopen', () => {
  it('acts as the calling moderator, whatever the caller sent', async () => {
    const spoofed = { ...DECIDE, userId: 1 } as typeof DECIDE;
    await expect(actOnCaseAs(MOD, spoofed, deps)).resolves.toEqual({
      ref: REF,
      action: 'decide',
      decision: 'removed',
    });
    expect(deps.act).toHaveBeenCalledWith({ ...DECIDE, userId: MOD.id });
  });

  it('passes a reopen reason through', async () => {
    deps.act.mockResolvedValue({ ref: REF, action: 'reopen', partyNotified: false });
    await actOnCaseAs(MOD, { action: 'reopen', ref: REF, reason: 'wrong item' }, deps);
    expect(deps.act).toHaveBeenCalledWith({
      action: 'reopen',
      ref: REF,
      reason: 'wrong item',
      userId: MOD.id,
    });
  });

  it('needs the /cases page grant, and asks the moderator app nothing without it', async () => {
    deps.hasPageAccess.mockResolvedValue(false);
    await expect(actOnCaseAs(MOD, DECIDE, deps)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(deps.act).not.toHaveBeenCalled();
  });

  it.each([
    ['unset', undefined],
    ['whitespace only', ' \n'],
  ])('answers SERVICE_UNAVAILABLE when the credential is %s', async (_case, value) => {
    setToken(value);
    await expect(actOnCaseAs(MOD, DECIDE, deps)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(deps.act).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [409, 'CONFLICT'],
    [503, 'SERVICE_UNAVAILABLE'],
  ])('keeps a worded %s from the moderator app as %s', async (status, code) => {
    deps.act.mockRejectedValue(new ModeratorClientError('worded', status, undefined, true));
    await expect(actOnCaseAs(MOD, DECIDE, deps)).rejects.toMatchObject({ code, message: 'worded' });
  });

  it('treats a refused credential as a fault here, not a refusal for the moderator', async () => {
    const fault = new ModeratorClientError('Send a valid service token', 401);
    deps.act.mockRejectedValue(fault);
    await expect(actOnCaseAs(MOD, DECIDE, deps)).rejects.toBe(fault);
  });
});
