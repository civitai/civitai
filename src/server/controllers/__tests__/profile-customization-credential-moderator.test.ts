import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ProfileCustomizationService from '~/server/services/profile-customization.service';
import type * as UserService from '~/server/services/user.service';
import '~/__tests__/mocks/db.mock';

const { customization, blockedBy } = vi.hoisted(() => ({
  customization: vi.fn(),
  blockedBy: vi.fn(),
}));
vi.mock('~/server/services/profile-customization.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ProfileCustomizationService>()),
  getProfileCustomization: customization,
}));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  amIBlockedByUser: blockedBy,
}));

const { getProfileCustomizationHandler } = await import(
  '~/server/controllers/user-profile.controller'
);

type HandlerCtx = Parameters<typeof getProfileCustomizationHandler>[0]['ctx'];
const OWNER = 7;
const STAFF = 5;
const BLOCKED_STUB = { background: null, pageTheme: null, stored: null };

/**
 * The profile customization takes its moderator view from the credential (`actsAsModerator`),
 * never from `ctx.user.isModerator`: a moderator user on a credential that grants no moderator
 * view gets what a plain user gets, including the owner's block.
 */
async function get(subject?: unknown) {
  const ctx = {
    user: { id: STAFF, isModerator: true },
    subject,
    domain: 'green',
  } as unknown as HandlerCtx;
  return getProfileCustomizationHandler({ input: { userId: OWNER }, ctx } as Parameters<
    typeof getProfileCustomizationHandler
  >[0]);
}

beforeEach(() => {
  customization.mockReset();
  customization.mockResolvedValue({ background: 'bg', pageTheme: null, stored: null });
  blockedBy.mockReset();
  blockedBy.mockResolvedValue(false);
});

describe('getProfileCustomizationHandler reads moderator rights from the credential', () => {
  it('🔴 asks for a non-moderator view on a scoped key', async () => {
    await get({ type: 'oauth' });
    expect(customization).toHaveBeenCalledTimes(1);
    expect(customization.mock.calls[0][0].isModerator).toBe(false);
  });

  it('asks for the moderator view on a session (control)', async () => {
    await get();
    expect(customization).toHaveBeenCalledTimes(1);
    expect(customization.mock.calls[0][0].isModerator).toBe(true);
  });

  it("🔴 applies the owner's block to a moderator on a scoped key", async () => {
    blockedBy.mockResolvedValue(true);
    const result = await get({ type: 'oauth' });
    expect(blockedBy).toHaveBeenCalledWith({ userId: STAFF, targetUserId: OWNER });
    expect(result).toEqual(BLOCKED_STUB);
    expect(customization).not.toHaveBeenCalled();
  });

  it('skips it for a moderator on a session (control)', async () => {
    blockedBy.mockResolvedValue(true);
    const result = await get();
    expect(blockedBy).not.toHaveBeenCalled();
    expect(result).toEqual({ background: 'bg', pageTheme: null, stored: null });
  });
});
