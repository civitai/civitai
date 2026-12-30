import type { MediaType } from '~/shared/utils/prisma/enums';
import React from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { profileBannerEdgeOptions } from '~/components/Profile/profile.utils';
import { constants } from '~/server/common/constants';
import classes from './ProfileHeader.module.scss';

type CoverImage = {
  id: number;
  url: string;
  name?: string | null;
  type: MediaType;
  width?: number | null;
  metadata?: unknown;
};

const coverEdgeOptions = (image: CoverImage) =>
  profileBannerEdgeOptions(image, Math.min(image.width ?? 1920, 1920));

/** The cover's 4:1 box, bled to the screen edges on phones. */
export function ProfileCoverFrame({ children }: { children: React.ReactNode }) {
  return (
    <div
      className={classes.coverImageWrapper}
      style={
        {
          '--cover-image-size': `${constants.profile.coverImageAspectRatio * 100}%`,
        } as React.CSSProperties
      }
    >
      <div className={classes.coverImage}>{children}</div>
    </div>
  );
}

/** The redesign cover: fills its box, cropping a cover wider than it rather than leaving bands. */
export function ProfileCoverFill({ image }: { image: CoverImage }) {
  return (
    // EdgeVideo ignores className, so the fill goes through style and wrapperProps.
    // transform-none undoes the `.coverImage > div` centring translate.
    <div className="absolute inset-0 transform-none">
      <EdgeMedia
        src={image.url}
        name={image.name ?? image.id.toString()}
        alt={image.name ?? undefined}
        type={image.type}
        {...coverEdgeOptions(image)}
        // The cover heads the profile and is usually its largest paint: load it at once.
        priority
        // EdgeMedia caps the media at its requested width with an inline max-width; lift it so the
        // cover still spans the column on screens wider than that.
        style={{ width: '100%', height: '100%', maxWidth: 'none', objectFit: 'cover' }}
        wrapperProps={{ className: 'size-full' }}
      />
    </div>
  );
}

/** The classic cover: centred in its box at up to its own width. */
export function ProfileCoverImage({ image }: { image: CoverImage }) {
  return (
    <EdgeMedia
      src={image.url}
      name={image.name ?? image.id.toString()}
      alt={image.name ?? undefined}
      type={image.type}
      {...coverEdgeOptions(image)}
      // The cover heads the profile and is usually its largest paint: load it at once.
      priority
      style={{ maxWidth: '100%' }}
      className="w-full max-w-full absolute-center"
    />
  );
}
