import clsx from 'clsx';
import { BrowsingLevelBadge } from '~/components/BrowsingLevel/BrowsingLevelBadge';
import { openSetBrowsingLevelModal } from '~/components/Dialog/triggers/set-browsing-level';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { getBrowsingLevelLabel } from '~/shared/constants/browsingLevel.constants';
import { useImageStore } from '~/store/image.store';
import { isViewer } from '~/utils/is-viewer';

/** Moderators and the song's owner: the song's own level (not its cover's), and a click rates it. */
export function SongLevelBadge({
  song,
  compact,
  className,
}: {
  song: { id: number; nsfwLevel?: number; user: { id: number } };
  compact?: boolean;
  className?: string;
}) {
  const currentUser = useCurrentUser();
  const { nsfwLevel } = useImageStore(song);
  const isOwner = isViewer(currentUser, song.user.id);
  if (!nsfwLevel || !(currentUser?.isModerator || isOwner)) return null;

  return (
    <button
      type="button"
      aria-label={`Set song rating (${getBrowsingLevelLabel(nsfwLevel)})`}
      // Compact keeps a 24px target around its smaller pill.
      className={clsx('pointer-events-auto flex h-6 shrink-0 items-center', className)}
      onClick={() =>
        openSetBrowsingLevelModal({ imageId: song.id, nsfwLevel, isOwner, subject: 'song' })
      }
    >
      <BrowsingLevelBadge
        browsingLevel={nsfwLevel}
        radius="xl"
        h={compact ? 18 : 24}
        size={compact ? 'sm' : undefined}
        className="cursor-pointer"
      />
    </button>
  );
}
