import { useReducedMotion } from '@mantine/hooks';
import { useState } from 'react';
import type { CSSProperties, FocusEvent } from 'react';
import { EdgeVideo } from '~/components/EdgeMedia/EdgeVideo';
import { coverMotionAllowed, showsCoverVideo } from '~/components/Apps/listingCoverMotion';
import { useAutoplayGifs } from '~/providers/BrowserSettingsProvider';

/**
 * May a listing's VIDEO cover move for this viewer?
 *
 * Both of the site's existing switches have to allow it: the viewer's own "autoplay animated
 * media" setting (`autoplayGifs`, the same one `EdgeMedia2` honours) and the OS-level
 * `prefers-reduced-motion`. When either says no, a video cover is shown as its still poster
 * everywhere — on hover and on the app page too, not merely without autoplay.
 *
 * `useReducedMotion(true)` starts from "reduced" until the media query is read, so the first
 * render never starts a video it would then have to stop.
 */
export function useListingCoverMotion(): boolean {
  const autoplayGifs = useAutoplayGifs();
  // Unknown (before the media query is read) counts as reduced, so nothing starts moving early.
  const reducedMotion = useReducedMotion(true) ?? true;
  return coverMotionAllowed({ autoplayGifs, reducedMotion });
}

export { showsCoverVideo };

/**
 * Hover OR keyboard focus anywhere inside a card: the store card's "engaged" state, which plays
 * its video cover. Spread `handlers` on the card root; React's focus events bubble, so focus on
 * the stretched title link or any control counts, and moving focus between two controls of the
 * same card does not stop it.
 */
export function useCoverEngagement() {
  const [engaged, setEngaged] = useState(false);
  return {
    engaged,
    handlers: {
      onMouseEnter: () => setEngaged(true),
      onMouseLeave: () => setEngaged(false),
      onFocus: () => setEngaged(true),
      onBlur: (e: FocusEvent<HTMLElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setEngaged(false);
      },
    },
  };
}

/**
 * A listing's video cover, muted and looping, its still frame as the poster.
 *
 *   - `active` false holds it paused on the poster (the store card between hovers);
 *   - `active` true plays it while it is on screen (EdgeVideo's own in-view rule).
 *
 * Callers render it ONLY when {@link useListingCoverMotion} allows motion; otherwise they show
 * `posterUrl` as an image, so a viewer who opted out never gets a `<video>` at all.
 *
 * Pointer events pass through to whatever the cover sits in (the card's link), and EdgeVideo's
 * own hover-to-play is off: the caller decides when it plays.
 */
export function ListingCoverVideo({
  videoUrl,
  posterUrl,
  active,
  style,
  testId,
}: {
  videoUrl: string;
  posterUrl: string | null;
  active: boolean;
  style?: CSSProperties;
  testId?: string;
}) {
  return (
    <EdgeVideo
      src={videoUrl}
      thumbnailUrl={posterUrl}
      options={{ anim: true }}
      standby={!active}
      hoverPlay={false}
      muted
      disableWebm
      wrapperProps={{ style: { position: 'absolute', inset: 0 } }}
      style={{ width: '100%', height: '100%', objectFit: 'cover', pointerEvents: 'none', ...style }}
      data-testid={testId}
      aria-hidden
    />
  );
}
