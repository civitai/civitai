/**
 * The two decisions behind a listing's VIDEO cover, kept free of React and the DOM so they are
 * pinned by a plain unit test (`listingCoverMotion.test.ts`); `ListingCoverMedia` wires them to
 * the viewer's settings and to the rendered `<video>`.
 */

/**
 * May a video cover move for this viewer? Both of the site's switches must allow it: the
 * viewer's "autoplay animated media" setting (`autoplayGifs`, the one `EdgeMedia2` honours) and
 * the OS `prefers-reduced-motion`. An unset `autoplayGifs` is the site default (on).
 */
export function coverMotionAllowed(viewer: {
  autoplayGifs: boolean | null | undefined;
  reducedMotion: boolean;
}): boolean {
  return viewer.autoplayGifs !== false && !viewer.reducedMotion;
}

/**
 * Does a cover render as its playing video (vs. its still image)? Only when there IS a playable
 * rendition, a still to poster it, the still has not failed to load, and motion is allowed. The
 * one decision the store card and the app page share.
 */
export function showsCoverVideo(cover: {
  coverUrl: string | null;
  coverVideoUrl: string | null | undefined;
  broken: boolean;
  motion: boolean;
}): boolean {
  return !!cover.coverUrl && !!cover.coverVideoUrl && !cover.broken && cover.motion;
}
