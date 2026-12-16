import Image from 'next/image';
import { NextLink } from '~/components/NextLink/NextLink';
import { getSupportUsImage } from '~/components/Ads/ads.utils';

// Rendered in place of an ad unit when ads are blocked. Deliberately carries no
// ad-slot structure, classes, ids, or dimensions in its markup so adblock cosmetic
// filters that strip ad containers leave it alone.
export function SupportUs({
  maxWidth = 300,
  maxHeight = 600,
  className = 'flex justify-center',
}: {
  maxWidth?: number;
  maxHeight?: number;
  className?: string;
}) {
  const image = getSupportUsImage(maxWidth, maxHeight);
  if (!image) return null;

  return (
    <div className={className}>
      <NextLink href="/pricing" className="block max-w-full">
        <Image
          src={image.src}
          alt="Support Civitai creators"
          width={image.width}
          height={image.height}
          // Eager, not lazy: in place of a blocked ad it is often on screen at first paint, and the
          // page's largest image. Not `priority`: it mounts only after client-side ad-block
          // detection, in every ad slot, so a high fetch priority would compete with the page's real
          // LCP image.
          loading="eager"
          className="h-auto max-w-full"
        />
      </NextLink>
    </div>
  );
}
