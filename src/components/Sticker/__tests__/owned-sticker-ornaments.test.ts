import { describe, expect, it } from 'vitest';
import { resolveOwnedStickers } from '~/components/Sticker/sticker.util';

/**
 * A seeded ornament is `data: { event: 'treefarm2026', ornament: true }`. Chat and comments read
 * the owned stickers through `resolveOwnedStickers`, so this is the layer that keeps an ornament
 * out of them. A caller opts in with `includeOrnaments`.
 */
const sticker = (id: number, extra: Record<string, unknown> = {}) =>
  ({
    id,
    name: `Sticker ${id}`,
    data: { slug: `s-${id}`, url: `https://example.test/${id}.png`, ...extra },
    obtainedAt: new Date('2026-12-01'),
  } as never);

const owned = [
  sticker(1),
  sticker(2, { event: 'treefarm2026', ornament: true }),
  // Flagged but not this event's: not an ornament, stays a normal sticker.
  sticker(3, { ornament: true }),
];
const ids = (includeOrnaments: boolean) =>
  resolveOwnedStickers(owned, includeOrnaments)
    .map((s) => s.id)
    .sort();

describe('resolveOwnedStickers and ornaments', () => {
  it('keeps a Tree Farm ornament out of every ordinary picker', () => {
    expect(ids(false)).toEqual([1, 3]);
  });
  it('returns it when the caller asks for ornaments', () => {
    expect(ids(true)).toEqual([1, 2, 3]);
  });
});

describe('resolveOwnedStickers and anchors', () => {
  it("carries a sticker's anchor through to its tile, so the draft pins by it", () => {
    const [tile] = resolveOwnedStickers([sticker(4, { anchor: { x: 0, y: -0.4 } })], false);
    expect(tile.anchor).toEqual({ x: 0, y: -0.4 });
  });
});
