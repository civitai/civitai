/**
 * One model carousel, and the requests its first slide's `<img>` makes, WRITTEN OUT. Shared by the
 * two sides of the shell preload: `ModelCarousel.mainImageUrl.browser.test.tsx` renders the real
 * carousel over these images and reads its first `<img>`; `model-detail.endpoint.test.ts` runs the
 * page-data endpoint over the same images and reads its headers. Both compare against the literals
 * below, so neither side's expectation is derived from the code under test, and the two can only
 * pass together if the preload names exactly what the page requests.
 */

const stats = {
  likeCountAllTime: 0,
  laughCountAllTime: 0,
  heartCountAllTime: 0,
  cryCountAllTime: 0,
  commentCountAllTime: 0,
  collectedCountAllTime: 0,
  tippedAmountCountAllTime: 0,
  dislikeCountAllTime: 0,
  viewCountAllTime: 0,
};

export const CAROUSEL_CREATOR_ID = 77;

/** An `image.getInfinite` item, as the carousel's query returns it. */
export const carouselImage = (
  id: number,
  overrides: Partial<{
    url: string;
    name: string | null;
    type: 'image' | 'video';
    width: number;
    height: number;
    nsfwLevel: number;
    userId: number;
    tagIds: number[];
    metadata: Record<string, unknown>;
  }> = {}
) => {
  const userId = overrides.userId ?? CAROUSEL_CREATOR_ID;
  return {
    id,
    type: overrides.type ?? 'image',
    url: overrides.url ?? `c0ffee00-0000-4000-8000-0000000${id}`,
    name: overrides.name === undefined ? `Lantern Hero ${id}.png` : overrides.name,
    width: overrides.width ?? 2048,
    height: overrides.height ?? 3072,
    hash: null,
    nsfwLevel: overrides.nsfwLevel ?? 1,
    hasMeta: false,
    hasPositivePrompt: false,
    onSite: false,
    remixOfId: null,
    metadata: overrides.metadata ?? {},
    reactions: [],
    stats,
    user: {
      id: userId,
      username: 'lanternsmith',
      image: null,
      deletedAt: null,
      cosmetics: [],
      profilePicture: null,
    },
    userId,
    tagIds: overrides.tagIds ?? [],
    postId: 100_000 + id,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    publishedAt: new Date('2026-01-01T00:00:00Z'),
    availability: 'Public',
    poi: false,
    minor: false,
    acceptableMinor: false,
    needsReview: null,
    ingestion: 'Scanned',
    eventDecoration: null,
  };
};

/** The carousel: 4101 first (wider than two ladder rungs above 800), then 4102 and 4103. */
export const CAROUSEL_IMAGES = [carouselImage(4101), carouselImage(4102), carouselImage(4103)];

/** The image CDN's origin in this environment, as `getEdgeUrl` prefixes it (none when unset). */
const edge = (location: string | undefined, path: string) =>
  [location, path].filter(Boolean).join('/');

/**
 * The first slide's `<img src>`: the 800-wide variant, a still (`anim=false`: a plain image never
 * animates), under its own name with a `.jpeg` extension.
 */
export const firstSlideSrc = (location: string | undefined) =>
  edge(
    location,
    'c0ffee00-0000-4000-8000-00000004101/anim=false,width=800,optimized=true/Lantern Hero 4101.jpeg'
  );

/**
 * The first slide's `<img srcset>` under `hiDpiPreviews`: the 800 variant at 1x and the 1600 one
 * at 2x (the source is 2048 wide, so the 2x rung fits), spaces escaped as a `srcset` needs.
 */
export const firstSlideSrcSet = (location: string | undefined) =>
  [
    `${edge(
      location,
      'c0ffee00-0000-4000-8000-00000004101/anim=false,width=800,optimized=true/Lantern%20Hero%204101.jpeg'
    )} 1x`,
    `${edge(
      location,
      'c0ffee00-0000-4000-8000-00000004101/anim=false,width=1600,optimized=true/Lantern%20Hero%204101.jpeg'
    )} 2x`,
  ].join(', ');

/** The second slide's `<img src>` (for a viewer who hid the first image). */
export const secondSlideSrc = (location: string | undefined) =>
  edge(
    location,
    'c0ffee00-0000-4000-8000-00000004102/anim=false,width=800,optimized=true/Lantern Hero 4102.jpeg'
  );

/** `hiddenPreferences.getHidden` for a viewer who hides nothing. */
export const NOTHING_HIDDEN = {
  hiddenImages: [] as { id: number; hidden?: boolean; tagId?: number }[],
  hiddenTags: [] as { id: number; name: string; hidden: boolean; nsfwLevel?: number }[],
  hiddenModels: [],
  hiddenModel3Ds: [],
  hiddenUsers: [] as { id: number; username: string }[],
  blockedUsers: [] as { id: number; username: string }[],
  blockedByUsers: [] as { id: number; username: string }[],
};
