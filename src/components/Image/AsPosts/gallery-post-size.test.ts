import { describe, expect, test } from 'vitest';
import {
  galleryPostDimensions,
  galleryPostHeight,
} from '~/components/Image/AsPosts/gallery-post-size';
import { songCardHeightForWidth } from '~/components/Music/song-card.constants';

const COLUMN = 320;
const image = (width: number, height: number) => ({ type: 'image', width, height });
const song = { type: 'audio', width: null, height: null };

/** The height the masonry gives a post in a 320px column of a feed `feedWidth` wide. */
function cardHeight(
  images: { type: string; width: number | null; height: number | null }[],
  feedWidth = 1360
) {
  const post = { user: { id: 1 }, images };
  const { width, height } = galleryPostDimensions(post);
  return galleryPostHeight({ width: COLUMN, height: (height / width) * COLUMN }, post, feedWidth);
}

describe('gallery card heights', () => {
  test('a post of images keeps the image-card height: media, header, carousel dots', () => {
    expect(cardHeight([image(1000, 1500)])).toBe(480 + 58);
    expect(cardHeight([image(1600, 800), image(1000, 1500)])).toBe(480 + 58 + 8);
    expect(cardHeight([image(1600, 800), image(1600, 800)])).toBe(160 + 58 + 8);
  });

  test('a one-song post is as tall as the Song Card in every other feed, with no post header', () => {
    expect(cardHeight([song])).toBe(songCardHeightForWidth(COLUMN));
  });

  test('in one column the song is sized at the width it is drawn, not the column width', () => {
    expect(cardHeight([song], 358)).toBe(songCardHeightForWidth(358));
  });

  test('a song beside only landscape images still gets a square cover plus its text', () => {
    const songsOnly = cardHeight([song, song]);
    expect(songsOnly).toBeGreaterThan(COLUMN + 58 + 8);
    expect(cardHeight([image(1600, 800), song])).toBe(songsOnly);
  });

  test('a portrait image sets the height of a post it shares with a song', () => {
    expect(cardHeight([image(1000, 1500), song])).toBe(480 + 58 + 8);
  });
});
