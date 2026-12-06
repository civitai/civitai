import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A muted or banned account cannot make a placement, on any surface, paid or
 * free.
 *
 * Placing a sticker or submitting a remix publishes content onto someone else's
 * image, so it is a posting channel aimed at a specific person — the thing a
 * mute exists to close. `protectedProcedure` refuses a ban and says nothing about a mute, so the
 * create procedures are built from `guardedProcedure`. So is the start of a sticker auto-track run:
 * it places nothing, but it spends system-account Buzz, and the email-verified check is what keeps
 * throwaway accounts from multiplying the free daily runs.
 *
 * Asserted at the ROUTER rather than on the services, because the refusal is a
 * property of the procedure the mutation is built from: nothing inside the services would change if
 * the wrapper were swapped back.
 */

import type * as StickerPlacementService from '~/server/services/sticker-placement.service';
import type * as RemixGalleryService from '~/server/services/remix-gallery.service';
import type * as StorylinePlacementService from '~/server/services/storyline-placement.service';

const { createStickerPlacement, createRemixGallerySubmission, createStorylinePlacement } =
  vi.hoisted(() => ({
    createStickerPlacement: vi.fn(async () => ({ id: 1 })),
    createRemixGallerySubmission: vi.fn(async () => ({ id: 2 })),
    createStorylinePlacement: vi.fn(async () => ({ id: 3 })),
  }));

// Spread the real modules and override only the writers: a hand-listed mock would couple this test
// to every export the router happens to import today.
vi.mock('~/server/services/sticker-placement.service', async (importOriginal) => ({
  ...(await importOriginal<typeof StickerPlacementService>()),
  // Image visibility for a sticker target is pinned in placement.router.sticker-track.test.ts.
  assertStickerTargetVisible: vi.fn(async () => undefined),
  createStickerPlacement,
}));
vi.mock('~/server/services/remix-gallery.service', async (importOriginal) => ({
  ...(await importOriginal<typeof RemixGalleryService>()),
  createRemixGallerySubmission,
}));
vi.mock('~/server/services/storyline-placement.service', async (importOriginal) => ({
  ...(await importOriginal<typeof StorylinePlacementService>()),
  createStorylinePlacement,
}));

import { placementRouter } from '~/server/routers/placement.router';
import { guardedProcedure } from '~/server/trpc';
import {
  PLACER,
  STICKER_DATA,
  placementCaller,
} from '~/server/routers/__tests__/placement.router.test-utils';

/**
 * The procedures that write a placement — one case each, and deliberately no
 * `free: true` twin.
 *
 * The free tier is covered, but not by a second call here: the guard is
 * middleware, so it refuses before the payload is looked at and cannot behave
 * differently for an offer it never sees. A free twin would run the identical
 * path: the create services are replaced above, so `free: true` reaches a mock
 * argument and `createFreePlacement` is never entered — and no mutation of the
 * guard distinguishes the two. What covers the free tier is that both offers go
 * through these procedures and nothing else, which `guards exactly the
 * placement-writing mutations` below asserts against the router itself;
 * `free-placement.service.test.ts` covers the free service's own guard.
 */
const CREATE_CALLS = [
  {
    name: 'createSticker',
    label: 'sticker',
    writer: createStickerPlacement,
    input: { imageId: 99, data: STICKER_DATA },
  },
  {
    name: 'submitToRemixGallery',
    label: 'remix gallery',
    writer: createRemixGallerySubmission,
    input: { hostImageId: 11, imageId: 12, expectedPrice: 100 },
  },
  {
    name: 'submitStorylineContinuation',
    label: 'storyline',
    writer: createStorylinePlacement,
    input: { parentPostId: 11, postId: 12, expectedPrice: 0 },
  },
] as const;

/** Guarded too, though it writes no placement: it spends system-account Buzz. */
const GUARDED_NAMES = [...CREATE_CALLS.map((call) => call.name), 'startStickerAutoTrack'];

type ProcedureDef = { _def: { type: string; middlewares: unknown[] } };

const procedures = (placementRouter as unknown as { _def: { procedures: Record<string, unknown> } })
  ._def.procedures as Record<string, ProcedureDef>;

const guardedMiddlewares = (guardedProcedure as unknown as ProcedureDef)._def.middlewares;

/** Whether a procedure is built from `guardedProcedure` — its chain, not its name. */
const isGuarded = (procedure: ProcedureDef) =>
  guardedMiddlewares.every((middleware, index) => procedure._def.middlewares[index] === middleware);

const mutationNames = Object.entries(procedures)
  .filter(([, procedure]) => procedure._def.type === 'mutation')
  .map(([name]) => name);

// Each state names the middleware that refuses it. All three throw FORBIDDEN, so
// the code alone cannot say which gate fired — and a call refused for the wrong
// reason (an unset onboarding bit, say) would otherwise read as a working mute.
const REFUSED_STATES = [
  { state: 'muted', user: { muted: true }, message: /restricted/i },
  { state: 'banned', user: { bannedAt: new Date('2026-01-01') }, message: /banned/i },
] as const;

beforeEach(() => vi.clearAllMocks());

describe('placement router — account state refuses a placement', () => {
  /**
   * The load-bearing case, and the one that does not lean on the caller tests
   * below: exactly the placement-writing mutations are built from
   * `guardedProcedure`, read off each procedure's middleware chain.
   *
   * A list of names would have been silenced by pasting the new name into it,
   * and would have churned on every unrelated query added to the router. This
   * fails on what matters: a new create mutation added without the guard, or one of these quietly
   * reverted.
   */
  it('guards exactly the placement-writing and Buzz-spending mutations', () => {
    expect(guardedMiddlewares.length).toBeGreaterThan(0);
    expect(mutationNames.length).toBeGreaterThan(GUARDED_NAMES.length);

    const guarded = mutationNames.filter((name) => isGuarded(procedures[name]));

    expect(guarded.sort()).toEqual([...GUARDED_NAMES].sort());
  });

  for (const { label, name, writer, input } of CREATE_CALLS) {
    for (const { state, user, message } of REFUSED_STATES) {
      it(`refuses a ${state} user on ${label}`, async () => {
        await expect(placementCaller({ user })[name](input)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: expect.stringMatching(message),
        });

        // The half that matters. A refusal thrown after the service already ran
        // would be a message rather than a guard, and on the paid path the
        // service is where the Buzz is taken.
        expect(writer).not.toHaveBeenCalled();
      });
    }

    // The control. The refusals prove nothing unless the same call succeeds for
    // an account in none of those states — a broken input shape refuses
    // everywhere and reads as a working guard.
    it(`lets an ordinary user through on ${label}`, async () => {
      await expect(placementCaller()[name](input)).resolves.toBeDefined();
      expect(writer).toHaveBeenCalledTimes(1);
      expect(writer).toHaveBeenCalledWith(expect.objectContaining({ placerId: PLACER }));
    });
  }

  const AUTO_TRACK_FLAGS = { stickerVideoTracks: true, stickerAutoTrack: true };
  const AUTO_TRACK_INPUT = {
    imageId: 99,
    pose: { x: STICKER_DATA.x, y: STICKER_DATA.y, scale: STICKER_DATA.scale, rotation: 0 },
    startMs: 0,
  };

  for (const { state, user, message } of REFUSED_STATES) {
    it(`refuses a ${state} user on sticker auto-track`, async () => {
      await expect(
        placementCaller({ user, features: AUTO_TRACK_FLAGS }).startStickerAutoTrack(
          AUTO_TRACK_INPUT
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(message) });
    });
  }

  for (const flag of Object.keys(AUTO_TRACK_FLAGS)) {
    it(`refuses sticker auto-track start and poll without ${flag}`, async () => {
      const caller = placementCaller({ features: { ...AUTO_TRACK_FLAGS, [flag]: false } });
      const refused = { message: expect.stringMatching(/auto-track is not available/) };
      await expect(caller.startStickerAutoTrack(AUTO_TRACK_INPUT)).rejects.toMatchObject(refused);
      await expect(caller.getStickerAutoTrack({ workflowId: 'wf-1' })).rejects.toMatchObject(
        refused
      );
    });
  }

  /**
   * The onboarding half of `guardedProcedure`, pinned because it is the only
   * behaviour the swap added beyond the mute and every case above completes the
   * wizard, so nothing else here would notice it.
   *
   * Measured before shipping: of the 227 users who have ever placed, zero lack
   * this bit, and the wizard shields the whole site until it is set — so it
   * refuses a request that cannot currently be made. If that stops being true,
   * this is the test that names what changed.
   */
  it('refuses a user who has not finished onboarding', async () => {
    await expect(
      placementCaller({ user: { onboarding: 0 } }).createSticker({
        imageId: 99,
        data: STICKER_DATA,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/onboarding/i) });

    expect(createStickerPlacement).not.toHaveBeenCalled();
  });
});
