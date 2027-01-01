import { keepPreviousData } from '@tanstack/react-query';
import type { ProfileSectionProps } from '~/components/Profile/ProfileSection';
import { ProfileSection, ProfileSectionPreview } from '~/components/Profile/ProfileSection';
import { IconHeart, IconPin } from '@tabler/icons-react';
import React, { useMemo } from 'react';
import { MAX_ENTITIES_COVER_IMAGE } from '~/server/schema/image.schema';
import type { ShowcaseItemSchema } from '~/server/schema/user-profile.schema';
import { trpc } from '~/utils/trpc';
import { GenericImageCard } from '~/components/Cards/GenericImageCard';
import { TurfSummaryProvider } from '~/components/HatTurf/TurfSummaryProvider';
import {
  ShowcaseGrid,
  ShowcaseImageTile,
  useShowcaseViewAll,
} from '~/components/Profile/Sections/ShowcaseGrid';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import classes from '~/components/Profile/ProfileSection.module.css';
import clsx from 'clsx';

export const ShowcaseSection = ({
  user,
  pinnedItems,
}: ProfileSectionProps & {
  /** The About tab's "Pinned": the items the owner pinned, in one row, instead of the showcase. */
  pinnedItems?: ShowcaseItemSchema[];
}) => {
  const [ref, inView] = useInViewDynamic({ id: 'profile-showcase-section' });
  const pinned = !!pinnedItems;
  const allShowcaseItems = user.profile.showcaseItems as ShowcaseItemSchema[];
  const showcaseItems = useMemo(
    () => pinnedItems ?? allShowcaseItems,
    [allShowcaseItems, pinnedItems]
  );
  const rows = pinned ? 1 : 2;
  // Clamped to the schema's own bound rather than sent whole. `isNullState` below is
  // computed from `!coverImages.length`, so a refused query would take the entire
  // Showcase section off the profile — and it would stay off, since each render sends
  // the same list. Clamped, a showcase longer than the bound just shows its first
  // `MAX_ENTITIES_COVER_IMAGE` items. Both write paths now cap a showcase at 32, but one
  // stored before `userProfile.update` was bounded can still be longer.
  const entities = useMemo(() => showcaseItems.slice(0, MAX_ENTITIES_COVER_IMAGE), [showcaseItems]);
  const {
    data: _coverImages,
    isLoading,
    isRefetching,
  } = trpc.image.getEntitiesCoverImage.useQuery(
    { entities },
    {
      enabled: entities.length > 0 && inView,
      placeholderData: keepPreviousData,
      trpc: { context: { skipBatch: true } },
    }
  );

  const transformed = useMemo(
    () =>
      _coverImages?.map((image) => ({
        ...image,
        tagIds: image.tags?.map((x) => x.id),
      })) ?? [],
    [_coverImages]
  );

  const { items: coverImages } = useApplyHiddenPreferences({
    type: 'images',
    data: transformed,
  });

  // The images the showcase's image cards draw Hat Turf hats on (GenericImageCard).
  const hatImageIds = useMemo(
    () => coverImages.filter((image) => image.entityType === 'Image').map((image) => image.id),
    [coverImages]
  );

  const isNullState = showcaseItems.length === 0 || (!isLoading && !coverImages.length);
  const viewAll = useShowcaseViewAll({ rows, itemCount: coverImages.length });

  if (showcaseItems.length === 0 || (isNullState && inView)) {
    return null;
  }

  return (
    <div
      ref={ref}
      className={isNullState ? undefined : classes.profileSection}
      style={
        {
          '--count': showcaseItems.length,
          '--row-count': rows,
          '--width-grid': '280px',
        } as React.CSSProperties
      }
    >
      {inView &&
        (isLoading ? (
          <ProfileSectionPreview rowCount={rows} />
        ) : (
          <ProfileSection
            title={pinned ? 'Pinned' : 'Showcase'}
            icon={pinned ? <IconPin /> : <IconHeart />}
          >
            <TurfSummaryProvider imageIds={hatImageIds}>
              <ShowcaseGrid
                itemCount={showcaseItems.length}
                {...viewAll.gridProps}
                className={clsx({
                  [classes.nullState]: !coverImages.length,
                  [classes.loading]: isRefetching,
                })}
              >
                {coverImages.map((image) => (
                  <ShowcaseImageTile image={image} key={`${image.entityType}-${image.entityId}`}>
                    {(aspectRatio) => (
                      <GenericImageCard
                        image={image}
                        entityId={image.entityId}
                        entityType={image.entityType}
                        aspectRatio={aspectRatio}
                      />
                    )}
                  </ShowcaseImageTile>
                ))}
              </ShowcaseGrid>
              {viewAll.toggle}
            </TurfSummaryProvider>
          </ProfileSection>
        ))}
    </div>
  );
};
