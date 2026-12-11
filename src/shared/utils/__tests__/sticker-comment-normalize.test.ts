import { describe, expect, it } from 'vitest';
import {
  normalizeStickerComment,
  STICKER_COMMENT_MAX_LENGTH,
} from '~/shared/utils/sticker-placement';

const TREE = '\u{1F384}'; // two UTF-16 units
const hasLoneSurrogate = (s: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

// hq:tree_farm_notes_55j4: a note cut through an emoji kept half of it, and Postgres refused
// the jsonb, so the hang failed and the note never saved.
describe('normalizeStickerComment at the 300 limit', () => {
  it('keeps a 300-character note whole and cuts the 301st', () => {
    expect(normalizeStickerComment('a'.repeat(300))).toHaveLength(300);
    expect(normalizeStickerComment('a'.repeat(301))).toBe('a'.repeat(300));
  });

  it('never splits an emoji at the cut', () => {
    const atLimit = normalizeStickerComment('a'.repeat(299) + TREE + 'b')!;
    expect(atLimit).toBe('a'.repeat(299) + TREE);
    expect(hasLoneSurrogate(atLimit)).toBe(false);

    const pastLimit = normalizeStickerComment('a'.repeat(300) + TREE)!;
    expect(pastLimit).toBe('a'.repeat(300));

    const allEmoji = normalizeStickerComment(TREE.repeat(STICKER_COMMENT_MAX_LENGTH + 1))!;
    expect([...allEmoji]).toHaveLength(STICKER_COMMENT_MAX_LENGTH);
    expect(hasLoneSurrogate(allEmoji)).toBe(false);
  });
});
