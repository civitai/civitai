import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type { SessionUser } from '~/types/session';

/**
 * `checkPreviewAccess` reads the `preview-site-access` flag through the shared Flipt client
 * (`isFliptOnForTesters`). Its rollout is the `testers` segment, which matches on `userId` and
 * `isModerator` only. The client's own fail-closed behaviour (false before init, on an init failure
 * and on an evaluation error) is tested in packages/civitai-flipt (client.test.ts).
 */

const isFlipt = vi.hoisted(() => vi.fn());
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt,
}));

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

  it('denies a non-moderator when isFlipt answers false', async () => {
    isFlipt.mockResolvedValue(false);
    expect(await checkPreviewAccess(user(8))).toBe(false);
  });
});
