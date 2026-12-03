import { Button, Text } from '@mantine/core';
import { IconArrowRight, IconMusic } from '@tabler/icons-react';
import React, { useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { SongListProviders } from '~/components/Music/FeedSongList';
import { SongCard } from '~/components/Music/SongCard';
import { profileSongColumns, songCardHeightForWidth } from '~/components/Music/song-card.constants';
import { useSongList } from '~/components/Music/useSongList';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import type { ProfileSectionProps } from '~/components/Profile/ProfileSection';
import { ProfileSection, ProfileSectionPreview } from '~/components/Profile/ProfileSection';
import classes from '~/components/Profile/ProfileSection.module.css';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { ImageSort } from '~/server/common/enums';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { trpc } from '~/utils/trpc';

// The most columns SongRow fills; raise it if the profile body widens or the column minimum shrinks.
const MUSIC_SECTION_LIMIT = 8;
const GAP = 16;

// Mounted only once the row exists: useResizeObserver attaches on mount.
function SongRow({ songs }: { songs: ImagesInfiniteModel[] }) {
  const [width, setWidth] = useState(0);
  const ref = useResizeObserver<HTMLDivElement>((entry) => setWidth(entry.contentRect.width));
  const { count: columns, width: columnWidth } = profileSongColumns(width, GAP);

  return (
    <div
      ref={ref}
      className="grid"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap: GAP }}
    >
      {songs.slice(0, columns).map((song) => (
        <SongCard key={song.id} data={song} height={songCardHeightForWidth(columnWidth)} />
      ))}
    </div>
  );
}

/** The creator's newest songs, one row, playing as the Music tab's list does. */
export const MusicSection = ({ user }: ProfileSectionProps) => {
  const features = useFeatureFlags();
  const [ref, inView] = useInViewDynamic({ id: 'profile-music-section' });
  const { data: overview } = trpc.userProfile.overview.useQuery({ username: user.username });
  const hasSongs = (overview?.audioCount ?? 0) > 0;
  const browsingLevel = useBrowsingLevelDebounced();
  const { songs, isLoading: songsLoading } = useSongList(
    { userId: user.id, sort: ImageSort.Newest, limit: MUSIC_SECTION_LIMIT, browsingLevel },
    { enabled: inView && !!features.music && hasSongs }
  );

  if (!features.music || (overview && !hasSongs)) return null;
  // Until the overview says whether there are songs, the list query is off but not empty.
  const isLoading = !overview || songsLoading;
  const isNullState = !isLoading && !songs.length;
  if (isNullState && inView) return null;

  return (
    <div
      ref={ref}
      className={isNullState ? undefined : classes.profileSection}
      style={{ '--count': songs.length, '--row-count': 1 } as React.CSSProperties}
    >
      {inView &&
        (isLoading ? (
          <ProfileSectionPreview rowCount={1} />
        ) : (
          <ProfileSection
            title="Music"
            icon={<IconMusic />}
            action={
              <Link legacyBehavior href={`/user/${user.username}/music`} passHref>
                <Button
                  h={34}
                  component="a"
                  variant="subtle"
                  rightSection={<IconArrowRight size={16} />}
                >
                  <Text inherit>View all songs</Text>
                </Button>
              </Link>
            }
          >
            <SongListProviders name={user.username} songs={songs as ImagesInfiniteModel[]}>
              <SongRow songs={songs as ImagesInfiniteModel[]} />
            </SongListProviders>
          </ProfileSection>
        ))}
    </div>
  );
};
