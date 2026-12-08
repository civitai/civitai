import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModeratorClientError } from '@civitai/moderation';
import type { CaseReadDeps } from '~/server/services/takedown-requests.service';
import '~/__tests__/mocks/logging.mock';
import { env } from '~/env/server';
import { readCaseAs } from '~/server/services/takedown-requests.service';

const setToken = (value: string | undefined) =>
  Object.assign(env as Record<string, unknown>, { MOD_CASE_DETAIL_TOKEN: value });

// `/api/mod/cases/case`: a moderator's key reading one case through the moderator app. What that app
// shows is its own concern (and tested there); pinned here are the page grant, who the read is made
// as, and which refusals reach the caller.

const MOD = { id: 990000417, roles: ['moderator:cases'] };
const REF = 'TD-26-K0W91N';

const deps = {
  hasPageAccess: vi.fn<CaseReadDeps['hasPageAccess']>(),
  read: vi.fn<CaseReadDeps['read']>(),
};

beforeEach(() => {
  vi.clearAllMocks();
  setToken('set');
  deps.hasPageAccess.mockResolvedValue(true);
  deps.read.mockResolvedValue({ ref: REF, pii: false, targets: [] });
});

afterAll(() => setToken(undefined));

describe('/api/mod/cases/case', () => {
  it('reads as the calling moderator and passes the case through', async () => {
    await expect(readCaseAs(MOD, REF, deps)).resolves.toEqual({
      ref: REF,
      pii: false,
      targets: [],
    });
    expect(deps.read).toHaveBeenCalledWith({ ref: REF, userId: MOD.id });
  });

  it('needs the /cases page grant, and asks the moderator app nothing without it', async () => {
    deps.hasPageAccess.mockResolvedValue(false);
    await expect(readCaseAs(MOD, REF, deps)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(deps.read).not.toHaveBeenCalled();
  });

  it('answers SERVICE_UNAVAILABLE when the credential is not configured', async () => {
    setToken(undefined);
    await expect(readCaseAs(MOD, REF, deps)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(deps.read).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [503, 'SERVICE_UNAVAILABLE'],
  ])('keeps a worded %s from the moderator app as %s', async (status, code) => {
    deps.read.mockRejectedValue(new ModeratorClientError('worded', status, undefined, true));
    await expect(readCaseAs(MOD, REF, deps)).rejects.toMatchObject({ code, message: 'worded' });
  });

  it('treats a refused credential as a fault here, not a refusal for the moderator', async () => {
    const fault = new ModeratorClientError('Send a valid service token', 401);
    deps.read.mockRejectedValue(fault);
    await expect(readCaseAs(MOD, REF, deps)).rejects.toBe(fault);
  });
});
