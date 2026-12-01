import clsx from 'clsx';
import type { CSSProperties } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';

// Fixed by us, not the cosmetic: the art fades out at the bottom into whatever the sidebar's card
// colour is, so it reads the same on any card.
const bottomFade = 'linear-gradient(to bottom, black 45%, transparent)';
const fadeStyle: CSSProperties = { maskImage: bottomFade, WebkitMaskImage: bottomFade };

/** Where the art sits behind the top of a profile sidebar; the shop preview uses it too so the crop matches. */
export const sidebarHeaderArtClassName = 'absolute inset-x-0 top-0 -z-10 h-60';

/** A `SidebarBackground` cosmetic's art; the caller positions and sizes it. */
export function SidebarBackgroundArt({
  data,
  className,
  loading,
}: {
  data: SidebarBackgroundCosmetic['data'];
  className?: string;
  loading?: 'lazy';
}) {
  if (!data.url) return null;

  return (
    <div
      aria-hidden
      className={clsx('pointer-events-none overflow-hidden', className)}
      style={fadeStyle}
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
