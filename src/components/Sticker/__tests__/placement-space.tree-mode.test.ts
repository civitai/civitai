import { describe, expect, it } from 'vitest';
import { freeOfferFor } from '~/components/Sticker/free-offer';
import { placementReadsServer, placementSpaceFor } from '~/components/Sticker/placement.util';
import { stickerMaxScale } from '~/shared/utils/sticker-placement';

/**
 * Tree Farm trees skip the placement-space and free-standing reads and show a priceless space.
 * Every other image must keep making both requests and return the server's answer untouched: the
 * sticker tray, bar and draft layer all read through `useImagePlacementSpace` and
 * `useFreePlacementStanding`, which decide through these two functions.
 */
const server = { mode: 'review', price: 25, settings: { maxScale: 0.3 }, freeSlotsRemaining: 2 };

describe('placement reads', () => {
  it('leaves an ordinary image on the server path: request on, answer untouched', () => {
    expect(placementReadsServer(42, false)).toBe(true);
    expect(placementSpaceFor(false, server)).toBe(server);
  });

  it('answers a tree locally: request off, no price, no free offer', () => {
    expect(placementReadsServer(7, true)).toBe(false);
    const space = placementSpaceFor(true, server);
    expect(space).toMatchObject({ mode: 'auto', price: 0 });
    expect(freeOfferFor(space as never, { remaining: 3, usedHere: false } as never)).toBeNull();
  });

  it('closes a full or shipped tree, so no add menu is offered on it', () => {
    expect(placementSpaceFor(true, server, 0.12, false)).toMatchObject({ mode: 'off' });
  });

  it("caps a tree at the line's ornament ceiling, not the server space's", () => {
    expect(stickerMaxScale(placementSpaceFor(true, server, 0.12)?.settings)).toBe(0.12);
  });

  it('still waits for an image id before asking the server', () => {
    expect(placementReadsServer(undefined, false)).toBe(false);
  });
});
