import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it, vi } from 'vitest';

/**
 * The CDN url every listing icon, cover and screenshot is served from, pinned as LITERAL strings
 * through the REAL `getEdgeUrl` (only the client env is stubbed).
 *
 * Pins `optimized=true` (WebP keeps alpha; JPEG flattens a transparent icon to black) and
 * `anim=false` (no animated WebP for animated sources). Rationale: see `listingMediaEdgeUrl`.
 * Other blocks tests mock `getEdgeUrl` and drop its options, so none can see these flags (the
 * call-site tests in `listing-media-url.call-sites.test.ts` excepted). Keys are pairwise distinct
 * and distinct from every width constant.
 */

vi.hoisted(() => {
  process.env.SERVER_DOMAIN_BLUE = 'civitai.com';
  process.env.SERVER_DOMAIN_RED = 'civitai.red';
});
vi.mock('~/env/client', () => ({ env: { NEXT_PUBLIC_IMAGE_LOCATION: 'https://image.test' } }));

import { NsfwLevel } from '~/server/common/enums';
import {
  gatedListingCover,
  gatedListingCoverUrl,
  gatedListingIconUrl,
  gatedListingScreenshots,
  listingSocialImage,
  MODERATOR_REVIEW_MEDIA,
  projectListingMedia,
  SFW_PUBLIC_MEDIA,
  type ListingMediaImage,
} from '~/server/services/blocks/listing-media-audience';
import {
  listingCoverUrl,
  listingCoverVideoUrl,
  listingIconUrl,
} from '~/server/services/blocks/listing-media-url';

const { PG } = NsfwLevel;

function img(url: string, type: 'image' | 'video' = 'image') {
  return {
    url,
    type,
    nsfwLevel: PG,
    ingestion: 'Scanned',
    needsReview: null,
    poi: false,
    minor: false,
    tosViolation: false,
    acceptableMinor: false,
    blockedFor: null,
    modelRestricted: false,
  } satisfies ListingMediaImage;
}

describe('listingIconUrl', () => {
  it('asks the CDN for the optimized (WebP, alpha-preserving) variant', () => {
    expect(listingIconUrl({ url: 'icon-key-a1' })).toBe(
      'https://image.test/icon-key-a1/anim=false,width=320,optimized=true/icon-key-a1.jpeg'
    );
  });

  it('asks for a single frame, so an animated source does not play', () => {
    const params = listingIconUrl({ url: 'icon-key-j0' })!.split('/')[4].split(',');
    expect(params).toContain('anim=false');
    expect(params).toContain('optimized=true');
  });

  it('is null for a missing icon', () => {
    expect(listingIconUrl(null)).toBeNull();
    expect(listingIconUrl(undefined)).toBeNull();
    expect(listingIconUrl({ url: null })).toBeNull();
  });
});

describe('listingCoverUrl', () => {
  it('asks the CDN for the optimized variant', () => {
    expect(listingCoverUrl({ url: 'cover-key-b2', type: 'image' }, null)).toBe(
      'https://image.test/cover-key-b2/anim=false,width=1200,optimized=true/cover-key-b2.jpeg'
    );
  });

  it('asks for a single frame, so an animated cover does not play', () => {
    const params = listingCoverUrl({ url: 'cover-key-k1', type: 'image' }, null)!
      .split('/')[4]
      .split(',');
    expect(params).toContain('anim=false');
    expect(params).toContain('optimized=true');
  });

  it('returns the fallback url unchanged when there is no cover', () => {
    expect(listingCoverUrl(null, 'fallback-url-c3')).toBe('fallback-url-c3');
  });
});

describe('the gated public projections use the optimized variant', () => {
  const ceiling = PG;

  it('icon', () => {
    expect(gatedListingIconUrl(img('icon-key-d4'), ceiling)).toBe(
      'https://image.test/icon-key-d4/anim=false,width=320,optimized=true/icon-key-d4.jpeg'
    );
  });

  it('screenshots', () => {
    expect(
      gatedListingScreenshots([{ caption: 'cap-e5', image: img('shot-key-e5') }], ceiling)
    ).toEqual([
      {
        url: 'https://image.test/shot-key-e5/anim=false,width=1200,optimized=true/shot-key-e5.jpeg',
        caption: 'cap-e5',
      },
    ]);
  });

  it('cover falling back to the first screenshot', () => {
    expect(gatedListingCoverUrl(null, [{ image: img('shot-key-f6') }], ceiling)).toBe(
      'https://image.test/shot-key-f6/anim=false,width=1200,optimized=true/shot-key-f6.jpeg'
    );
  });

  it('projectListingMedia, public and moderator-review', () => {
    const row = {
      contentRating: 'g',
      icon: img('icon-key-g7'),
      cover: null,
      screenshots: [{ caption: null, image: img('shot-key-h8') }],
    };
    const expected = {
      iconUrl:
        'https://image.test/icon-key-g7/anim=false,width=320,optimized=true/icon-key-g7.jpeg',
      coverUrl:
        'https://image.test/shot-key-h8/anim=false,width=1200,optimized=true/shot-key-h8.jpeg',
      // A screenshot standing in for the cover never plays.
      coverVideoUrl: null,
      screenshots: [
        {
          url: 'https://image.test/shot-key-h8/anim=false,width=1200,optimized=true/shot-key-h8.jpeg',
          caption: null,
        },
      ],
    };
    expect(projectListingMedia(row, SFW_PUBLIC_MEDIA)).toEqual(expected);
    expect(projectListingMedia(row, MODERATOR_REVIEW_MEDIA)).toEqual(expected);
  });
});

/**
 * A VIDEO cover (`Image.type === 'video'`). Every surface that gets only `coverUrl` must get a
 * STILL frame; only `coverVideoUrl` plays, and only for a cover the viewer may see. Keys are
 * distinct from the image-cover keys above, so a mutant that ignores `type` produces a URL these
 * literals cannot match.
 */
describe('a video cover: a still everywhere, plus a playable rendition', () => {
  const STILL = (key: string) =>
    `https://image.test/${key}/anim=false,transcode=true,width=1200,optimized=true/${key}.jpeg`;
  const VIDEO = (key: string) =>
    `https://image.test/${key}/transcode=true,width=1200,optimized=true/${key}.mp4`;

  it("listingCoverUrl is the video's still frame, never the video key as an image", () => {
    expect(listingCoverUrl({ url: 'vid-key-n1', type: 'video' }, null)).toBe(STILL('vid-key-n1'));
  });

  it('listingCoverVideoUrl is the MP4 rendition for a video, null for an image or none', () => {
    expect(listingCoverVideoUrl({ url: 'vid-key-p2', type: 'video' })).toBe(VIDEO('vid-key-p2'));
    expect(listingCoverVideoUrl({ url: 'img-key-q3', type: 'image' })).toBeNull();
    expect(listingCoverVideoUrl(null)).toBeNull();
    expect(listingCoverVideoUrl({ url: null, type: 'video' })).toBeNull();
  });

  it('the public projection carries both for a visible video cover', () => {
    const row = {
      contentRating: 'g',
      icon: null,
      cover: img('vid-key-r4', 'video'),
      screenshots: [{ caption: null, image: img('shot-key-s5') }],
    };
    expect(projectListingMedia(row, SFW_PUBLIC_MEDIA, { gallery: false })).toEqual({
      iconUrl: null,
      coverUrl: STILL('vid-key-r4'),
      coverVideoUrl: VIDEO('vid-key-r4'),
      screenshots: [],
    });
  });

  it('a video cover the viewer may not see neither shows nor plays; the screenshot stands in', () => {
    const hidden = { ...img('vid-key-t6', 'video'), nsfwLevel: NsfwLevel.R };
    expect(gatedListingCover(hidden, [{ image: img('shot-key-u7') }], PG)).toEqual({
      coverUrl:
        'https://image.test/shot-key-u7/anim=false,width=1200,optimized=true/shot-key-u7.jpeg',
      coverVideoUrl: null,
    });
  });

  it('a hidden video OVERRIDE never plays when the visible own cover stands in for it', () => {
    const hiddenOverride = { ...img('vid-key-x1', 'video'), nsfwLevel: NsfwLevel.R };
    expect(gatedListingCover(hiddenOverride, [], PG, img('img-key-y2'))).toEqual({
      coverUrl:
        'https://image.test/img-key-y2/anim=false,width=1200,optimized=true/img-key-y2.jpeg',
      coverVideoUrl: null,
    });
  });

  it('the moderator review projection plays it too (the reviewer must see the motion)', () => {
    const row = {
      contentRating: 'g',
      icon: null,
      cover: { ...img('vid-key-v8', 'video'), nsfwLevel: NsfwLevel.X },
      screenshots: [],
    };
    expect(projectListingMedia(row, MODERATOR_REVIEW_MEDIA)).toMatchObject({
      coverUrl: STILL('vid-key-v8'),
      coverVideoUrl: VIDEO('vid-key-v8'),
    });
  });

  it('the link preview is a still JPEG frame of a video cover', () => {
    const row = {
      contentRating: 'g',
      icon: null,
      cover: img('vid-key-w9', 'video'),
      screenshots: [],
    };
    expect(listingSocialImage(row, { redCapable: false })?.url).toBe(
      'https://image.test/vid-key-w9/anim=false,transcode=true,width=1200/vid-key-w9.jpeg'
    );
  });
});

/** INVARIANT GUARD: the `og:image` must stay JPEG (see `listingSocialImage`). */
describe('listingSocialImage stays JPEG', () => {
  it('builds its icon url without optimized', () => {
    const row = { contentRating: 'g', icon: img('icon-key-i9'), cover: null, screenshots: [] };
    const url = listingSocialImage(row, { redCapable: false })?.url;
    expect(url).toBe('https://image.test/icon-key-i9/width=320/icon-key-i9.jpeg');
    expect(url).not.toContain('optimized');
  });

  it('builds its cover url without optimized', () => {
    const row = {
      contentRating: 'g',
      icon: img('icon-key-l2'),
      cover: img('cover-key-m3'),
      screenshots: [],
    };
    const url = listingSocialImage(row, { redCapable: false })?.url;
    expect(url).toBe('https://image.test/cover-key-m3/width=1200/cover-key-m3.jpeg');
    expect(url).not.toContain('optimized');
  });
});

/**
 * TRIPWIRE ONLY, not coverage: it greps the spelling `getEdgeUrl(`, so an aliased import walks
 * past it, and it cannot see a wrong width. The URL each of these sites actually builds (the
 * moderator review screenshots, the sub-listing card cover, the author's edit prefill) is pinned
 * by `listing-media-url.call-sites.test.ts`.
 */
describe('listing-media modules build CDN urls only through listing-media-url', () => {
  const SRC = resolve(__dirname, '../../../..');
  const read = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');

  it.each([
    'server/services/blocks/app-listing.service.ts',
    'server/services/blocks/app-sub-listing-store.service.ts',
    'server/services/blocks/offsite-listing.service.ts',
  ])('%s never calls getEdgeUrl', (rel) => {
    const code = read(rel);
    // Positive control: the file was read, so a no-match below is a fact about its contents.
    expect(code.length).toBeGreaterThan(1000);
    expect(code).not.toMatch(/\bgetEdgeUrl\s*\(/);
    expect(code).toMatch(/\blistingMediaEdgeUrl\s*\(/);
  });
});
