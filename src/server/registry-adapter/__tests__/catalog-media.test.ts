import { describe, expect, it } from 'vitest';
import { NsfwLevel } from '~/server/common/enums';
import { registryIconUrl, registryListingMedia } from '~/server/registry-adapter/catalog-media';
import type { ListingMediaImage } from '~/server/services/blocks/listing-media-audience';
import {
  listingCoverUrl,
  listingCoverVideoUrl,
  listingIconUrl,
} from '~/server/services/blocks/listing-media-url';

/** A scanned, unflagged image at `nsfwLevel`, stored at `url`. */
const icon = (
  url: string,
  nsfwLevel: number,
  type: 'image' | 'video' = 'image'
): ListingMediaImage => ({
  url,
  type,
  nsfwLevel,
  ingestion: 'Scanned',
  needsReview: null,
  poi: false,
  minor: false,
  tosViolation: false,
  acceptableMinor: false,
  blockedFor: null,
  modelRestricted: false,
});

describe('registryIconUrl — an app entity carries no icon rated above its rating tag', () => {
  it('a PG listing publishes its own PG icon', () => {
    expect(
      registryIconUrl({ contentRating: 'pg', icon: icon('icons/pg-own-a1', NsfwLevel.PG) })
    ).toBe(listingIconUrl({ url: 'icons/pg-own-a1' }));
  });

  it('🔴 a PG listing whose icon is rated R publishes no icon', () => {
    expect(
      registryIconUrl({ contentRating: 'pg', icon: icon('icons/pg-r-b2', NsfwLevel.R) })
    ).toBeNull();
  });

  it('🔴 an X listing still publishes its X icon', () => {
    expect(registryIconUrl({ contentRating: 'x', icon: icon('icons/x-own-c3', NsfwLevel.X) })).toBe(
      listingIconUrl({ url: 'icons/x-own-c3' })
    );
  });

  it('🔴 an icon re-rated above its listing after go-live stops being published', () => {
    const before = registryIconUrl({
      contentRating: 'pg13',
      icon: icon('icons/rerated-d4', NsfwLevel.PG13),
    });
    const after = registryIconUrl({
      contentRating: 'pg13',
      icon: icon('icons/rerated-d4', NsfwLevel.R),
    });
    expect([before === null, after]).toEqual([false, null]);
  });

  it('a flagged or missing icon publishes nothing, whatever the rating', () => {
    expect(
      registryIconUrl({
        contentRating: 'x',
        icon: { ...icon('icons/flag-e5', NsfwLevel.PG), poi: true },
      })
    ).toBeNull();
    expect(registryIconUrl({ contentRating: 'x', icon: null })).toBeNull();
  });
});

describe('registryListingMedia — a video cover carries its playable rendition', () => {
  const media = (cover: ListingMediaImage, redCover: ListingMediaImage | null = null) =>
    registryListingMedia({
      icon: null,
      cover,
      screenshots: [],
      red: redCover ? { icon: null, cover: { ...redCover, id: 2 } } : null,
    });

  it('🔴 an image cover item is byte-for-byte what it was before the field: no videoUrl key', () => {
    const still = listingCoverUrl({ url: 'covers/image-d4', type: 'image' }, null);
    expect(JSON.stringify(media(icon('covers/image-d4', NsfwLevel.PG13)))).toBe(
      `[{"slot":"cover","host":"any","url":${JSON.stringify(still)},"nsfwLevel":2,"rating":"pg13"}]`
    );
  });

  it('a video cover item carries its still as url and its rendition as videoUrl', () => {
    const [item] = media(icon('covers/video-e5', NsfwLevel.PG, 'video'));
    const still = listingCoverUrl({ url: 'covers/video-e5', type: 'video' }, null);
    const play = listingCoverVideoUrl({ url: 'covers/video-e5', type: 'video' });
    expect(play).not.toBeNull();
    expect(play).not.toBe(still);
    expect(item).toStrictEqual({
      slot: 'cover',
      host: 'any',
      url: still,
      nsfwLevel: NsfwLevel.PG,
      rating: 'pg',
      videoUrl: play,
    });
  });

  it('each cover item carries its own rendition: a red video override beside an own image', () => {
    const items = media(
      icon('covers/own-image-f6', NsfwLevel.PG),
      icon('covers/red-video-g7', NsfwLevel.PG13, 'video')
    );
    expect(items.map((m) => [m.host, m.videoUrl])).toEqual([
      ['any', undefined],
      ['red', listingCoverVideoUrl({ url: 'covers/red-video-g7', type: 'video' })],
    ]);
    expect('videoUrl' in items[0]).toBe(false);
  });
});
