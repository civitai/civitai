import clsx from 'clsx';
import type { CSSProperties } from 'react';
import { constants } from '~/server/common/constants';

const { sidebarWidth, sidebarArtHeight, sidebarAvatarSize, sidebarAvatarTop } = constants.profile;

/** Where the profile picture sits on the sidebar art, as shares of the art box. */
export const sidebarAvatarSpot: CSSProperties = {
  top: `${(sidebarAvatarTop / sidebarArtHeight) * 100}%`,
  width: `${(sidebarAvatarSize / sidebarWidth) * 100}%`,
};

/**
 * The Creator Shop review stage's guide line: solid black under dashed white, so it reads on light
 * and dark art alike. The caller positions it.
 */
export function GuideOutline({
  round,
  className,
  style,
  testId,
}: {
  round?: boolean;
  className?: string;
  style?: CSSProperties;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      className={clsx(
        'pointer-events-none absolute border-2 border-black',
        round && 'rounded-full',
        className
      )}
      style={style}
    >
      <div
        className={clsx(
          'absolute -inset-0.5 border-2 border-dashed border-white',
          round && 'rounded-full'
        )}
      />
    </div>
  );
}

/**
 * Outlines the sidebar art's 320×240 box and the profile picture on it. The caller places this over
 * the art box; everything inside is a share of it, so it fits any scale.
 */
export function SidebarArtOutlines({
  className,
  style,
}: {
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div aria-hidden className={clsx('pointer-events-none', className)} style={style}>
      <GuideOutline testId="sidebar-outline-art" className="inset-0" />
      <GuideOutline
        testId="sidebar-outline-avatar"
        round
        className="left-1/2 aspect-square -translate-x-1/2"
        style={sidebarAvatarSpot}
      />
    </div>
  );
}
