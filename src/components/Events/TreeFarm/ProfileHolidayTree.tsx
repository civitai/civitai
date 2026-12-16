import { Anchor, Text } from '@mantine/core';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { useEffect } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { Stat } from '~/components/Events/ScoredEvent/roster/RosterStat';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import type { RouterOutput } from '~/types/router';
import { numberWithCommas } from '~/utils/number-helpers';
import { trpc } from '~/utils/trpc';
import { OrnamentShelf } from './TreeFarmCheerBoard';
import { TreeCard } from './TreeFarmLineSection';
import { useTreeFarmAccess } from './tree-farm.data';
import { linePollMs, useTreeFarmLive, useTreeFarmLiveSurface } from './tree-farm-live';
import { useRefreshAfterHang } from './tree-farm.hang';
import { useTreeFarmImagesStore } from './tree-farm.store';
import { TREE_FARM_EVENT } from './tree-farm.types';

/**
 * A player's personal tree on their profile: a visitor with the profile-tree flag hangs on it, and others' hangs land
 * live while it is on screen. Renders nothing while the owner has the section off or has no tree.
 */
export function ProfileHolidayTree({
  userId,
  username,
  isOwner,
}: {
  userId: number;
  username: string | null | undefined;
  isOwner: boolean;
}) {
  const { canRead } = useTreeFarmAccess();
  const browsingLevel = useBrowsingLevelDebounced();
  const signedIn = !!useCurrentUser();
  const { data } = trpc.treeFarm.getProfileTree.useQuery(
    { userId, browsingLevel },
    {
      enabled: canRead,
      // Only a full tree changes without a hang: it ships. The push's re-read can hit a lagging
      // replica, so poll at the unpushed rate while full (normally just the load-in).
      refetchInterval: (query) =>
        query.state.data?.tree.status === 'full'
          ? linePollMs({ onScreen: true, live: false, signedIn })
          : false,
    }
  );
  if (!data) return null;
  return <ProfileTreeCard read={data} username={username} isOwner={isOwner} />;
}

type ProfileTreeRead = NonNullable<RouterOutput['treeFarm']['getProfileTree']>;

function ProfileTreeCard({
  read,
  username,
  isOwner,
}: {
  read: ProfileTreeRead;
  username: string | null | undefined;
  isOwner: boolean;
}) {
  const { tree } = read;
  const surfaceRef = useTreeFarmLiveSurface<HTMLElement>();
  useTreeFarmLive({ topic: read.liveTopic });
  useRefreshAfterHang([tree]);
  // A tree is a draft; the placement space only accepts it once the client says so.
  const syncLine = useTreeFarmImagesStore((s) => s.syncLine);
  useEffect(() => syncLine([tree], 'private'), [tree.imageId, tree.status, syncLine]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section ref={surfaceRef} className="flex flex-col gap-2" aria-label="Holiday Tree Farm">
      <Anchor
        component={Link}
        href={`/events/${TREE_FARM_EVENT}`}
        size="sm"
        c="dimmed"
        fw={590}
        underline="never"
      >
        Holiday Tree Farm
      </Anchor>
      <StickerPlacementBatchProvider imageIds={[tree.imageId]} alwaysFetch>
        <TreeCard
          tree={tree}
          title={isOwner ? 'Your personal tree' : 'Personal tree'}
          byline={
            read.ornaments.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <Text size="xs" c="gray.3" fw={600}>
                  {isOwner ? 'Your ornaments' : 'Their ornaments'}
                </Text>
                <OrnamentShelf shelf={read.ornaments} username={username} />
              </div>
            )
          }
          // Under the owner's shelf, the visitor's own tray otherwise reads as more of the owner's ornaments.
          trayLabel={isOwner ? 'Tap one to hang it' : 'Your ornaments: tap one to hang it here'}
          footer={
            (read.ornamentsHung > 0 || read.treesHelpedShip > 0) && (
              <div className="grid grid-cols-2 rounded-md bg-white/10 [&_p]:!text-white/70">
                <Stat label="ornaments hung" active={false}>
                  {numberWithCommas(read.ornamentsHung)}
                </Stat>
                <Stat label="trees helped ship" active={false}>
                  {numberWithCommas(read.treesHelpedShip)}
                </Stat>
              </div>
            )
          }
        />
      </StickerPlacementBatchProvider>
    </section>
  );
}
