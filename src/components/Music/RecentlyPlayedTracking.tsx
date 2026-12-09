import { useEffect } from 'react';
import { useHiddenMusicSections } from '~/components/Music/useHiddenMusicSections';
import { useMusicPlayerStore } from '~/store/music-player.store';

/** Stops recording plays into Recently played while the viewer hides it on /music. */
export function RecentlyPlayedTracking() {
  const { isResolved, isShown } = useHiddenMusicSections();
  const records = isShown('recent');
  const setRecords = useMusicPlayerStore((s) => s.setRecordsRecentlyPlayed);
  useEffect(() => {
    if (isResolved) setRecords(records);
  }, [isResolved, records, setRecords]);
  return null;
}
