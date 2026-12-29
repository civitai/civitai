import { BrowsingLevelBadge } from '~/components/BrowsingLevel/BrowsingLevelBadge';
import { openSetBrowsingLevelModal } from '~/components/Dialog/triggers/set-browsing-level';
import { setSongCoverLevel } from '~/components/MusicPlayer/useMusicPlayerCover';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { getBrowsingLevelLabel } from '~/shared/constants/browsingLevel.constants';
import type { PlayerSongCover } from '~/server/services/post.service';

/**
 * Moderators only: the cover's rating, at the cover's top left, and a click sets it. The server
 * re-rates the song from its cover's new level.
 */
export function SongCoverLevelBadge({ cover }: { cover: PlayerSongCover }) {
  const currentUser = useCurrentUser();
  if (!currentUser?.isModerator) return null;

  return (
    <button
      type="button"
      aria-label={`Set cover rating (${getBrowsingLevelLabel(cover.nsfwLevel)})`}
      // Placed and sized as the image feed cards' level badge (`ImagesCard`).
      className="absolute left-2 top-2 z-[1] flex cursor-pointer"
      onClick={() =>
        openSetBrowsingLevelModal({
          imageId: cover.id,
          nsfwLevel: cover.nsfwLevel,
          subject: 'cover',
          // The player reads covers from its own query, not the image store the modal updates.
          onSubmit: ({ level }) => setSongCoverLevel(cover.id, level),
        })
      }
    >
      <BrowsingLevelBadge
        browsingLevel={cover.nsfwLevel}
        radius="xl"
        h={24}
        tt="none"
        leftSection="Cover ·"
        styles={{ section: { marginInlineEnd: 4 } }}
      />
    </button>
  );
}
