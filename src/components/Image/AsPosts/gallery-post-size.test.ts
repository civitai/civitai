import { describe, expect, test } from 'vitest';
import {
  galleryPostDimensions,
  galleryPostHeight,
} from '~/components/Image/AsPosts/gallery-post-size';
import { SONG_SLIDE_TEXT_HEIGHT } from '~/components/Music/song-card.constants';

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

  test('a one-song post has a square cover and its text under the post header', () => {
    expect(cardHeight([song])).toBe(COLUMN + SONG_SLIDE_TEXT_HEIGHT + 58);
  });

  test('in one column the song is sized at the width it is drawn, not the column width', () => {
    expect(cardHeight([song], 358)).toBe(358 + SONG_SLIDE_TEXT_HEIGHT + 58);
  });

  test('a song beside only landscape images still gets a square cover plus its text', () => {
    const songsOnly = cardHeight([song, song]);
    expect(songsOnly).toBeGreaterThan(COLUMN + 58 + 8);
    expect(cardHeight([image(1600, 800), song])).toBe(songsOnly);
    expect(cardHeight([image(1000, 1000), song])).toBe(songsOnly);
  });

  test('laying out a post with a song leaves its slides in the order they were posted', () => {
    const images = [song, image(1600, 900), { ...song }];
    const posted = [...images];
    for (let layout = 0; layout < 3; layout++) {
      cardHeight(images);
      expect(images.map((x) => posted.indexOf(x))).toEqual([0, 1, 2]);
    }
  });

  test('a portrait image sets the height of a post it shares with a song', () => {
    expect(cardHeight([image(1000, 1500), song])).toBe(480 + 58 + 8);
    expect(cardHeight([song, image(1000, 1500)])).toBe(480 + 58 + 8);
  });

  test('an image only slightly taller than it is wide leaves the song its square cover and text', () => {
    const songsOnly = cardHeight([song, song]);
    expect(cardHeight([image(1000, 1100), song])).toBe(songsOnly);
    expect(cardHeight([song, image(1000, 1100)])).toBe(songsOnly);
  });
});
