import { Button, Text } from '@mantine/core';
import { IconArrowRight, IconMusic } from '@tabler/icons-react';
import React, { useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { SongListProviders } from '~/components/Music/FeedSongList';
import { SongCard } from '~/components/Music/SongCard';
import { songCardHeightForWidth } from '~/components/Music/song-card.constants';
import { useSongList } from '~/components/Music/useSongList';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import type { ProfileSectionProps } from '~/components/Profile/ProfileSection';
import { ProfileSection, ProfileSectionPreview } from '~/components/Profile/ProfileSection';
import classes from '~/components/Profile/ProfileSection.module.css';
import { ShowcaseGrid } from '~/components/Profile/Sections/ShowcaseGrid';
import { useResizeObserver } from '~/hooks/useResizeObserver';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { ImageSort } from '~/server/common/enums';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { trpc } from '~/utils/trpc';

const MUSIC_SECTION_LIMIT = 8;
const SONG_MIN_COLUMN_WIDTH = 240;

// ShowcaseGrid's columns, so cards line up with the sibling sections and swipe on a phone. Every
// cell has the same width, so the first one sizes all the cards.
function SongRow({ songs }: { songs: ImagesInfiniteModel[] }) {
  const [cardWidth, setCardWidth] = useState(SONG_MIN_COLUMN_WIDTH);
  const firstRef = useResizeObserver<HTMLDivElement>((entry) => {
    if (entry.contentRect.width > 0) setCardWidth(entry.contentRect.width);
  });
  const height = songCardHeightForWidth(cardWidth);

  return (
    <ShowcaseGrid itemCount={songs.length} rows={1} minWidth={SONG_MIN_COLUMN_WIDTH}>
      {songs.map((song, index) => (
        <div key={song.id} ref={index === 0 ? firstRef : undefined} data-song-cell>
          <SongCard data={song} height={height} />
        </div>
      ))}
    </ShowcaseGrid>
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
