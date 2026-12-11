import clsx from 'clsx';
import type { CSSProperties } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { constants } from '~/server/common/constants';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';

// Fixed by us, not the cosmetic: the art fades out at the bottom into whatever the sidebar's card
// colour is, so it reads the same on any card.
const bottomFade = 'linear-gradient(to bottom, black 45%, transparent)';

/** A `SidebarBackground` cosmetic's art; the caller positions and sizes it. */
export function SidebarBackgroundArt({
  data,
  className,
  style,
  loading,
  fade = bottomFade,
}: {
  data: SidebarBackgroundCosmetic['data'];
  className?: string;
  style?: CSSProperties;
  loading?: 'lazy';
  /** A CSS mask gradient; the default fades the bottom out. */
  fade?: string;
}) {
  if (!data.url) return null;

  return (
    <div
      aria-hidden
      className={clsx('pointer-events-none overflow-hidden', className)}
      style={{ ...style, maskImage: fade, WebkitMaskImage: fade }}
    >
      <EdgeMedia
        src={data.url}
        type={data.type ?? 'image'}
        alt=""
        anim
        // Twice the 320px sidebar, for high-density screens: art is made at 640×480.
        width={640}
        optimized
        loading={loading}
        wrapperProps={{ style: { height: '100%' } }}
        style={{ width: '100%', maxWidth: '100%', height: '100%', objectFit: 'cover' }}
      />
    </div>
  );
}

/**
 * The art where the redesigned sidebar draws it: across the top, behind everything in the sidebar.
 * `top` moves it down with the picture when a hat or large frame pushes the picture down
 * (`sidebarArtTop`); its top edge then fades into the sidebar colour instead of ending in a line.
 * `phoneWidth` sizes it 4:3 to a phone's profile block, fading out lower down the taller art.
 */
export function SidebarBackgroundLayer({
  data,
  top = 0,
  phoneWidth,
}: {
  data: SidebarBackgroundCosmetic['data'];
  top?: number;
  phoneWidth?: number;
}) {
  const fadeIn = top > 0 ? 'transparent 0, black 20%, ' : '';
  const fade = phoneWidth
    ? `linear-gradient(to bottom, ${fadeIn}black 50%, transparent 97%)`
    : top > 0
    ? `linear-gradient(to bottom, ${fadeIn}black 45%, transparent 100%)`
    : undefined;
  return (
    <SidebarBackgroundArt
      data={data}
      className="absolute inset-x-0 -z-10"
      style={{
        top,
        height: phoneWidth ? Math.round(phoneWidth * 0.75) : constants.profile.sidebarArtHeight,
      }}
      fade={fade}
    />
  );
}
