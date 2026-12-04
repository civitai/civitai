import type * as CivitaiAuth from '@civitai/auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getProfileCustomizationHandler } from '~/server/controllers/user-profile.controller';

// The auth hub, a process boundary: no member tier for anyone.
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  createSessionClient: () => ({ getSessionUserById: async () => null }),
}));

type HandlerArgs = Parameters<typeof getProfileCustomizationHandler>[0];
const OWNER = 7;
const STAFF = 5;
const BACKGROUND = {
  id: 10,
  url: 'bg-key',
  type: 'image',
  hash: null,
  width: 1,
  height: 1,
  nsfwLevel: 1,
  ingestion: 'Scanned',
  blockedFor: null,
  needsReview: null,
  modelRestricted: false,
};

/**
 * The profile customization takes its moderator view from the credential (`actsAsModerator`),
 * never from `ctx.user.isModerator`: a moderator user on a credential that grants no moderator
 * view gets what a plain user gets, including the owner's block. `stored` (the customizer's
 * values) is the moderator-only part of the answer.
 */
async function get(subject?: unknown) {
  const ctx = { user: { id: STAFF, isModerator: true }, subject, domain: 'green' };
  return getProfileCustomizationHandler({
    input: { userId: OWNER },
    ctx,
  } as unknown as HandlerArgs);
}

const ownerBlocksStaff = (blocked: boolean) =>
  dbMock.dbWrite.$queryRaw.mockResolvedValue(
    (blocked ? [{ id: OWNER, username: 'owner' }] : []) as never
  );

beforeEach(() => {
  dbMock.dbRead.userProfile.findUnique.mockClear();
  dbMock.dbRead.userProfile.findUnique.mockResolvedValue({
    backgroundImageId: BACKGROUND.id,
    sfwBackgroundImageId: null,
    pageTheme: null,
    sfwPageTheme: null,
    backgroundImage: BACKGROUND,
    sfwBackgroundImage: null,
  } as never);
  ownerBlocksStaff(false);
});

describe('getProfileCustomizationHandler reads moderator rights from the credential', () => {
  it('🔴 gives a moderator on a scoped key no customizer values', async () => {
    expect((await get({ type: 'oauth' })).stored).toBeNull();
  });

  it('gives them to a moderator on a session (control)', async () => {
    expect((await get()).stored).toMatchObject({ backgroundImage: { id: BACKGROUND.id } });
  });

  it("🔴 applies the owner's block to a moderator on a scoped key", async () => {
    ownerBlocksStaff(true);
    expect(await get({ type: 'oauth' })).toEqual({
      background: null,
      pageTheme: null,
      stored: null,
    });
    expect(dbMock.dbRead.userProfile.findUnique).not.toHaveBeenCalled();
  });

  it('skips it for a moderator on a session (control)', async () => {
    ownerBlocksStaff(true);
    expect((await get()).stored).toMatchObject({ backgroundImage: { id: BACKGROUND.id } });
  });
});
