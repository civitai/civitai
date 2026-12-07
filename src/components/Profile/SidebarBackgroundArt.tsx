import clsx from 'clsx';
import type { CSSProperties } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { constants } from '~/server/common/constants';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';

// Fixed by us, not the cosmetic: the art fades out at the bottom into whatever the sidebar's card
// colour is, so it reads the same on any card.
const bottomFade = 'linear-gradient(to bottom, black 45%, transparent)';
const fadeStyle: CSSProperties = { maskImage: bottomFade, WebkitMaskImage: bottomFade };

/** A `SidebarBackground` cosmetic's art; the caller positions and sizes it. */
export function SidebarBackgroundArt({
  data,
  className,
  style,
  loading,
}: {
  data: SidebarBackgroundCosmetic['data'];
  className?: string;
  style?: CSSProperties;
  loading?: 'lazy';
}) {
  if (!data.url) return null;

  return (
    <div
      aria-hidden
      className={clsx('pointer-events-none overflow-hidden', className)}
      style={{ ...style, ...fadeStyle }}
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

/** The art where the redesigned sidebar draws it: across the top, behind everything in the sidebar. */
export function SidebarBackgroundLayer({ data }: { data: SidebarBackgroundCosmetic['data'] }) {
  return (
    <SidebarBackgroundArt
      data={data}
      className="absolute inset-x-0 top-0 -z-10"
      style={{ height: constants.profile.sidebarArtHeight }}
    />
  );
}
