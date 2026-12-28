import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';

/**
 * The currency a placement is charged in comes from the REQUEST'S DOMAIN, and
 * from nowhere else.
 *
 * Everything below the router is typed to require it, so an omission is a
 * compile error — but a hardcoded `'yellow'` compiles perfectly and silently
 * reverts the whole green path. Only a test at this boundary distinguishes
 * "derived from the domain" from "a literal that happens to be right on .red".
 */

import type * as StickerPlacementService from '~/server/services/sticker-placement.service';
import type * as RemixGalleryService from '~/server/services/remix-gallery.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const {
  assertImageMediaVisible,
  createStickerPlacement,
  createRemixGallerySubmission,
  getRemixGalleryVisibility,
  getRemixSourcesForImage,
} = vi.hoisted(() => ({
  assertImageMediaVisible: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
  createStickerPlacement: vi.fn(async () => ({ id: 1 })),
  createRemixGallerySubmission: vi.fn(async () => ({ id: 2 })),
  getRemixGalleryVisibility: vi.fn(async (..._a: unknown[]) => ({ open: true, price: 700 })),
  getRemixSourcesForImage: vi.fn(async (..._a: unknown[]) => []),
}));

// Spread the real modules and override only the two writers: a hand-listed mock
// would couple this test to every export the router happens to import today.
vi.mock('~/server/services/sticker-placement.service', async (importOriginal) => ({
  ...(await importOriginal<typeof StickerPlacementService>()),
  // Image visibility for a sticker target is pinned in placement.router.sticker-track.test.ts.
  assertImageMediaVisible,
  createStickerPlacement,
}));
vi.mock('~/server/services/remix-gallery.service', async (importOriginal) => ({
  ...(await importOriginal<typeof RemixGalleryService>()),
  createRemixGallerySubmission,
  getRemixGalleryVisibility,
  getRemixSourcesForImage,
}));

import {
  PLACER,
  STICKER_DATA,
  placementCaller,
} from '~/server/routers/__tests__/placement.router.test-utils';

const callerOn = (isGreen: boolean) => placementCaller({ features: { isGreen } });

beforeEach(() => vi.clearAllMocks());

describe('placement router — the charged currency is the domain’s', () => {
  it.each([
    [true, 'green'],
    [false, 'yellow'],
  ] as const)('charges a sticker placement in %s Buzz', async (isGreen, expected) => {
    await callerOn(isGreen).createSticker({
      imageId: 99,
      data: STICKER_DATA,
    } as never);

    expect(createStickerPlacement).toHaveBeenCalledWith(
      expect.objectContaining({ spendType: expected, placerId: PLACER })
    );
  });

  it.each([
    [true, 'green'],
    [false, 'yellow'],
  ] as const)('charges a remix gallery submission in %s Buzz', async (isGreen, expected) => {
    await callerOn(isGreen).submitToRemixGallery({
      hostImageId: 11,
      imageId: 12,
      expectedPrice: 100,
    } as never);

    expect(createRemixGallerySubmission).toHaveBeenCalledWith(
      expect.objectContaining({
        spendType: expected,
        placerId: PLACER,
        // The request itself, so the host is checked against what this session may see.
        viewer: expect.objectContaining({ user: expect.objectContaining({ id: PLACER }) }),
      })
    );
  });

  // The one a schema change could silently undo: `...input` spreads BEFORE
  // `spendType`, and the zod schemas strip unknown keys, so a client sending its
  // own currency is ignored twice over. Asserted because "the schema strips it"
  // is a property of a file this one does not own.
  it('ignores a client-supplied currency on both surfaces', async () => {
    await callerOn(true).createSticker({
      imageId: 99,
      data: STICKER_DATA,
      spendType: 'yellow',
    } as never);
    await callerOn(true).submitToRemixGallery({
      hostImageId: 11,
      imageId: 12,
      expectedPrice: 100,
      spendType: 'yellow',
    } as never);

    expect(createStickerPlacement).toHaveBeenCalledWith(
      expect.objectContaining({ spendType: 'green' })
    );
    expect(createRemixGallerySubmission).toHaveBeenCalledWith(
      expect.objectContaining({ spendType: 'green' })
    );
  });

  /**
   * The same shape as the currency above, and higher stakes.
   *
   * `createFreePlacement` takes `placerId` as a plain number and cannot tell
   * where it came from, and every check below it — the daily allowance, the
   * never-twice rule, self-placement — is *about* that id rather than a check
   * *of* it. So a router reading it off the payload would let anyone spend
   * someone else's free placement and submit under their account, with nothing
   * downstream raising.
   *
   * Two independent things keep that true — the schema has no `placerId`, so zod
   * strips it, and `...input` spreads before the session id — and this asserts
   * the outcome rather than either mechanism. Measured: breaking one alone does
   * not fail it, because the other still holds; adding `placerId` to the schema
   * AND flipping the spread order does.
   */
  it('takes placerId from the session even when the client sends its own', async () => {
    await callerOn(false).submitToRemixGallery({
      hostImageId: 11,
      imageId: 12,
      free: true,
      placerId: PLACER + 1,
    } as never);

    expect(createRemixGallerySubmission).toHaveBeenCalledWith(
      expect.objectContaining({ placerId: PLACER, free: true })
    );
  });

  it('defaults a submission to paid when the client says nothing', async () => {
    // The free path is asked for, never assumed: a client cached from before the
    // free tier existed must keep paying rather than start spending an allowance
    // it does not know it has.
    await callerOn(false).submitToRemixGallery({
      hostImageId: 11,
      imageId: 12,
      expectedPrice: 100,
    } as never);

    expect(createRemixGallerySubmission).toHaveBeenCalledWith(
      expect.objectContaining({ free: false })
    );
  });
});

// A moderator places as one only on a session or a full-access personal key (eventViewerOf).
describe('placement router — placerIsModerator is the event viewer’s', () => {
  const oauth = { subject: { type: 'oauth', id: 'client' }, tokenScope: TokenScope.Full };
  it.each([
    ['a session', {}, true],
    ['an OAuth token', oauth, false],
  ])('is a moderator only on a session (%s)', async (_label, credential, placerIsModerator) => {
    await placementCaller({ user: { isModerator: true }, credential }).createSticker({
      imageId: 99,
      data: STICKER_DATA,
    });
    expect(createStickerPlacement).toHaveBeenCalledWith(
      expect.objectContaining({ placerId: PLACER, placerIsModerator })
    );
  });
});

// Kept here because this file already stands in for both services.
describe('placement.getRemixGalleryVisibility checks the host image', () => {
  it('answers NOT_FOUND, with no gallery state, for a host the viewer could not open', async () => {
    assertImageMediaVisible.mockRejectedValueOnce(new TRPCError({ code: 'NOT_FOUND' }));

    await expect(
      placementCaller().getRemixGalleryVisibility({ imageId: 99 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Before the read: a missing image's own error would otherwise race the NOT_FOUND.
    expect(getRemixGalleryVisibility).not.toHaveBeenCalled();
  });

  it('returns the gallery state for a host the viewer can open, checked with the request', async () => {
    await expect(placementCaller().getRemixGalleryVisibility({ imageId: 99 })).resolves.toEqual({
      open: true,
      price: 700,
    });
    expect(assertImageMediaVisible).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: PLACER }) }),
      99
    );
  });
});

describe('placement.getRemixSourcesForImage', () => {
  it('judges the source hosts as the request sees them', async () => {
    await placementCaller().getRemixSourcesForImage({ imageId: 99 });
    expect(getRemixSourcesForImage).toHaveBeenCalledWith(
      expect.objectContaining({
        placerId: PLACER,
        viewer: expect.objectContaining({ user: expect.objectContaining({ id: PLACER }) }),
      })
    );
  });
});
