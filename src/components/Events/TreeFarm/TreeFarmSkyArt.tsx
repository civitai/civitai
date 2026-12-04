import clsx from 'clsx';
import { useReducedMotion } from '@mantine/hooks';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import type { SkyBlend } from './tree-farm.types';
import { SKY_ART } from './tree-farm.types';

/**
 * One piece of key art that follows the North Pole sky: the earlier band underneath, the later one
 * fading in over it. With reduced motion it swaps instantly at the halfway point instead.
 */
export function TreeFarmSkyArt({
  art,
  sky,
  width,
  className,
}: {
  art: 'hero' | 'home';
  sky: SkyBlend;
  width: number;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const layer = 'absolute inset-0 size-full object-cover';
  if (reduced || sky.from === sky.to) {
    const band = reduced && sky.blend >= 0.5 ? sky.to : sky.from;
    return (
      <EdgeMedia
        src={SKY_ART[band][art]}
        width={width}
        className={clsx(layer, className)}
        fetchPriority="high"
        alt=""
      />
    );
  }
  return (
    <div className="absolute inset-0 isolate" data-testid="sky-art" data-blend={sky.blend}>
      <EdgeMedia
        src={SKY_ART[sky.from][art]}
        width={width}
        className={clsx(layer, className)}
        alt=""
      />
      <EdgeMedia
        src={SKY_ART[sky.to][art]}
        width={width}
        className={clsx(layer, className, 'transition-opacity duration-1000')}
        style={{ opacity: sky.blend }}
        alt=""
      />
    </div>
  );
}
