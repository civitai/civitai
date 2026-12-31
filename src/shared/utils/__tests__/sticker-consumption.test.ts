import { describe, expect, it } from 'vitest';
import {
  countStickerPlacements,
  netNewStickerPlacements,
  STICKER_SURFACES,
  surfaceMayContainStickers,
} from '~/shared/utils/sticker-token';

const span = (id: number) => `<span data-type="sticker" data-id="${id}"></span>`;

describe('countStickerPlacements', () => {
  it('counts a use per placement, not per message', () => {
    expect(countStickerPlacements(':sticker:1: :sticker:2: :sticker:3:', 'token')).toEqual(
      new Map([
        [1, 1],
        [2, 1],
        [3, 1],
      ])
    );
  });

  it('counts the same sticker twice as two uses', () => {
    expect(countStickerPlacements(':sticker:1: hey :sticker:1:', 'token')).toEqual(
      new Map([[1, 2]])
    );
  });

  it('counts comment spans as well as chat tokens', () => {
    expect(countStickerPlacements(`<p>${span(4)}${span(4)}${span(5)}</p>`, 'span')).toEqual(
      new Map([
        [4, 2],
        [5, 1],
      ])
    );
  });

  it('counts legacy :emoji: placements in chat', () => {
    expect(countStickerPlacements(':emoji:7: :sticker:7:', 'token')).toEqual(new Map([[7, 2]]));
  });

  // Comments render spans and nothing else, so token-shaped TEXT in a comment
  // is just text. Counting it would charge a use for something invisible, or —
  // for an id the user doesn't own — block the comment naming stickers they
  // never used. Pasting a chat message into a comment is the realistic vector.
  it('ignores token-shaped text in comment content', () => {
    expect(countStickerPlacements('<p>look: :sticker:12: is the code</p>', 'span').size).toBe(0);
  });

  it('ignores span markup in chat content', () => {
    expect(countStickerPlacements(`<p>${span(3)}</p>`, 'token').size).toBe(0);
  });

  it('returns nothing for content without stickers', () => {
    expect(countStickerPlacements('<p>just words</p>', 'span').size).toBe(0);
  });
});

describe('netNewStickerPlacements', () => {
  it('defaults to the comment form and ignores token text', () => {
    expect(netNewStickerPlacements('<p>:sticker:1:</p>', '<p></p>').size).toBe(0);
  });

  it('charges everything on create', () => {
    expect(netNewStickerPlacements(`<p>${span(1)}${span(1)}</p>`)).toEqual(new Map([[1, 2]]));
  });

  it('charges only what an edit added — the empty-then-edit bypass', () => {
    expect(netNewStickerPlacements(`<p>${span(1)}${span(1)}</p>`, '<p></p>')).toEqual(
      new Map([[1, 2]])
    );
  });

  it('charges nothing when an edit changes only text', () => {
    expect(
      netNewStickerPlacements(`<p>after ${span(1)}</p>`, `<p>before ${span(1)}</p>`).size
    ).toBe(0);
  });

  it('charges the difference when an edit adds one more of the same sticker', () => {
    expect(netNewStickerPlacements(`<p>${span(1)}${span(1)}</p>`, `<p>${span(1)}</p>`)).toEqual(
      new Map([[1, 1]])
    );
  });

  it('refunds nothing when an edit removes a sticker', () => {
    expect(netNewStickerPlacements(`<p>${span(1)}</p>`, `<p>${span(1)}${span(1)}</p>`).size).toBe(
      0
    );
  });

  it('handles a swap: charges the new one, refunds nothing for the old', () => {
    expect(netNewStickerPlacements(`<p>${span(2)}</p>`, `<p>${span(1)}</p>`)).toEqual(
      new Map([[2, 1]])
    );
  });
});

// The containment half and the charging half read from this one table. Keeping
// them together is the point: a surface that may hold sticker markup but never
// charges is exactly the shape that made stickers free on ~30 surfaces.
describe('STICKER_SURFACES', () => {
  it('denies any surface not listed', () => {
    expect(surfaceMayContainStickers('modelVersionDescription')).toBe(false);
    expect(surfaceMayContainStickers('bounty')).toBe(false);
  });

  it('allows the ones that gate ownership', () => {
    expect(surfaceMayContainStickers('article')).toBe(true);
    expect(surfaceMayContainStickers('chat')).toBe(true);
    expect(surfaceMayContainStickers('comment')).toBe(true);
    expect(surfaceMayContainStickers('modelDescription')).toBe(true);
  });

  it('pairs each surface with the form it actually renders', () => {
    expect(STICKER_SURFACES.chat.form).toBe('token');
    expect(STICKER_SURFACES.comment.form).toBe('span');
    expect(STICKER_SURFACES.article.form).toBe('span');
  });

  it('keeps DMs, articles and model descriptions free and comments charged', () => {
    expect(STICKER_SURFACES.article.consumes).toBe(false);
    expect(STICKER_SURFACES.modelDescription.consumes).toBe(false);
    expect(STICKER_SURFACES.chat.consumes).toBe(false);
    expect(STICKER_SURFACES.comment.consumes).toBe(true);
  });
});
