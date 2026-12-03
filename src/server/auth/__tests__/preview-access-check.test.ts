import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '~/types/session';

/**
 * `checkPreviewAccess` reads the `preview-site-access` flag through the shared Flipt client
 * (`isFliptOnForTesters`). Its rollout is the `testers` segment, which matches on `userId` and
 * `isModerator` only. `isFlipt` answers false when the client is not initialised or the
 * evaluation fails, so the check fails closed.
 */

const isFlipt = vi.hoisted(() => vi.fn());
vi.mock('~/server/flipt/client', () => ({ isFlipt }));

const { checkPreviewAccess } = await import('../preview-access');
const user = (id: number, isModerator = false) => ({ id, isModerator } as SessionUser);

beforeEach(() => isFlipt.mockReset());

describe('checkPreviewAccess', () => {
  it('admits a moderator without asking Flipt', async () => {
    expect(await checkPreviewAccess(user(5, true))).toBe(true);
    expect(isFlipt).not.toHaveBeenCalled();
  });

  it('asks preview-site-access with the two properties the testers segment matches on', async () => {
    isFlipt.mockResolvedValue(true);
    expect(await checkPreviewAccess(user(7))).toBe(true);
    expect(isFlipt).toHaveBeenCalledWith('preview-site-access', '7', {
      userId: '7',
      isModerator: 'false',
    });
  });

  it("denies when Flipt does not enable the user, or cannot answer (isFlipt's false)", async () => {
    isFlipt.mockResolvedValue(false);
    expect(await checkPreviewAccess(user(8))).toBe(false);
  });
});
