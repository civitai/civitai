import {
  Avatar,
  Badge,
  Button,
  CopyButton,
  Group,
  ScrollArea,
  Stack,
  Switch,
  Text,
  UnstyledButton,
} from '@mantine/core';
import { IconCheck, IconChristmasTree, IconLink } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { BuzzTransactionButton } from '~/components/Buzz/BuzzTransactionButton';
import { openDialog } from '~/components/Dialog/openDialog';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { Popover } from '~/components/MantineOverlays';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ProfileSectionSchema } from '~/server/schema/user-profile.schema';
import { showErrorNotification } from '~/utils/notifications';
import { PRIVATE_TREE_ACCOUNT_TYPES } from '~/shared/constants/treefarm2026.constants';
import type { RouterOutput } from '~/types/router';
import { trpc } from '~/utils/trpc';
import { TreeCard } from './TreeFarmLineSection';
import { fitListToScreen, LIST_SPACE } from './TreeFarmOrnamentTray';
import { useRefreshAfterHang } from './tree-farm.hang';
import { loadPlantAttemptId } from './tree-farm.plant-attempt';
import { useTreeFarmImagesStore } from './tree-farm.store';
import { privateTreePath } from './tree-farm.utils';

type MyPrivateTree = RouterOutput['treeFarm']['getMyPrivate'][number];

const MEMBER_AVATARS = 4;

/** Your personal trees: the ones you planted or joined, hung on right here. */
export function TreeFarmPrivateTreesSection() {
  const browsingLevel = useBrowsingLevelDebounced();
  const currentUser = useCurrentUser();
  // Read after mount: localStorage is not there on the server.
  const [resumable, setResumable] = useState(false);
  const userId = currentUser?.id;
  const openPlant = () =>
    openDialog(() => import('~/components/Events/TreeFarm/TreeFarmPlantDialog'), {});
  const { data = [] } = trpc.treeFarm.getMyPrivate.useQuery({ browsingLevel });
  const { data: price } = trpc.treeFarm.getPrivatePlantPrice.useQuery();
  const trees = data.map((t) => t.tree);
  // Re-read when the trees change: a finished plant clears the key and adds its tree.
  useEffect(() => {
    if (userId) setResumable(loadPlantAttemptId(userId, PRIVATE_TREE_ACCOUNT_TYPES).resumed);
  }, [userId, data.length]);
  useRefreshAfterHang(trees);
  // A tree is a draft until it ships; the placement space only accepts it once the client says so.
  const syncLine = useTreeFarmImagesStore((s) => s.syncLine);
  const key = trees.map((t) => `${t.imageId}:${t.status}`).join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => syncLine(trees, 'private'), [key, syncLine]);

  return (
    <section id="private-trees" className="flex scroll-mt-20 flex-col gap-4">
      <EventSectionHeading
        icon={IconChristmasTree}
        color="green"
        title="Your personal trees"
        subtitle="Grow them with your friends. Hang ornaments right here."
      >
        {resumable ? (
          // An earlier plant may have charged and not finished, spending the balance: the price
          // button's balance check would block the dialog that finishes it, so skip it.
          <Button
            onClick={openPlant}
            radius="xl"
            color="green"
            data-testid="tree-farm-open-plant-resume"
          >
            Finish planting
          </Button>
        ) : price?.price === 0 ? (
          <Button onClick={openPlant} radius="xl" color="green" data-testid="tree-farm-open-plant">
            Plant a free tree
          </Button>
        ) : (
          <BuzzTransactionButton
            buzzAmount={price?.price ?? 0}
            disabled={!price}
            exactAccountTypes={PRIVATE_TREE_ACCOUNT_TYPES}
            label="Plant a personal tree"
            onPerformTransaction={openPlant}
            radius="xl"
            data-testid="tree-farm-open-plant"
          />
        )}
      </EventSectionHeading>
      {userId != null && data.some((t) => t.sponsorId === userId) && <ShowOnProfileSwitch />}
      {data.length > 0 && (
        <StickerPlacementBatchProvider imageIds={trees.map((t) => t.imageId)} alwaysFetch>
          <div className="grid grid-cols-1 gap-4 @sm:grid-cols-3">
            {data.map((t) => (
              <PrivateTreeCard key={t.tree.treeId} item={t} />
            ))}
          </div>
        </StickerPlacementBatchProvider>
      )}
    </section>
  );
}

function PrivateTreeCard({ item }: { item: MyPrivateTree }) {
  const currentUser = useCurrentUser();
  const { tree, sponsorId, memberIds, memberCap, inviteCode } = item;
  const extra = memberIds.length - MEMBER_AVATARS;
  const isSponsor = sponsorId === currentUser?.id;
  return (
    <TreeCard
      tree={tree}
      title="Personal tree"
      byline={
        <Group justify="space-between" wrap="nowrap" gap={6}>
          <Group gap={6} wrap="nowrap" data-testid="tree-farm-planted-by">
            <Text size="xs" c="dimmed">
              Planted by
            </Text>
            <UserAvatar userId={sponsorId} withUsername size="xs" linkToProfile />
            {isSponsor && (
              <Badge size="xs" variant="light" radius="sm">
                You
              </Badge>
            )}
          </Group>
          {inviteCode && memberIds.length < memberCap && (
            <CopyButton
              value={`${
                typeof window === 'undefined' ? '' : window.location.origin
              }${privateTreePath(inviteCode)}`}
            >
              {({ copied, copy }) => (
                <Button
                  onClick={copy}
                  variant="subtle"
                  color={copied ? 'green' : 'gray'}
                  size="compact-xs"
                  leftSection={copied ? <IconCheck size={12} /> : <IconLink size={12} />}
                  data-testid="tree-farm-invite-link"
                >
                  {copied ? 'Copied' : 'Copy invite link'}
                </Button>
              )}
            </CopyButton>
          )}
        </Group>
      }
      footer={
        <Group justify="space-between" wrap="nowrap">
          <Text size="xs" c="dimmed">
            Members · {memberIds.length} / {memberCap}
          </Text>
          <div className="flex items-center gap-1">
            {memberIds.slice(0, MEMBER_AVATARS).map((id) => (
              <UserAvatar key={id} userId={id} size="sm" />
            ))}
            {extra > 0 && (
              <Popover
                position="top-end"
                // Portalled: the card clips overflow, and a 20-member list can be taller than it.
                withinPortal
                withArrow
                shadow="md"
                middlewares={{
                  flip: true,
                  shift: true,
                  size: { padding: 8, apply: fitListToScreen },
                }}
              >
                <Popover.Target>
                  <UnstyledButton aria-label={`Show all ${memberIds.length} members`}>
                    <Avatar size="sm" radius="xl">{`+${extra}`}</Avatar>
                  </UnstyledButton>
                </Popover.Target>
                <Popover.Dropdown p="xs" data-testid="tree-farm-members">
                  <ScrollArea.Autosize
                    mah={`min(calc(var(${LIST_SPACE}, 50vh) - 2rem), 22rem)`}
                    type="auto"
                    offsetScrollbars
                  >
                    <Stack gap={6}>
                      {memberIds.map((id) => (
                        <MemberRow key={id} userId={id} />
                      ))}
                    </Stack>
                  </ScrollArea.Autosize>
                </Popover.Dropdown>
              </Popover>
            )}
          </div>
        </Group>
      }
    />
  );
}

/** The profile's Holiday section, which shows the player's newest tree that is still taking ornaments. */
function ShowOnProfileSwitch() {
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const utils = trpc.useUtils();
  const username = currentUser?.username ?? '';
  const { data: profile } = trpc.userProfile.get.useQuery(
    { username },
    { enabled: !!features.treeFarm2026Profile && !!username }
  );
  const set = trpc.treeFarm.setProfileTree.useMutation({
    onSuccess: () =>
      Promise.all([utils.userProfile.get.invalidate(), utils.treeFarm.getProfileTree.invalidate()]),
    onError: (error) => showErrorNotification({ title: 'Could not save', error }),
  });
  if (!features.treeFarm2026Profile || !profile) return null;
  const on = ((profile.profile?.profileSectionsSettings ?? []) as ProfileSectionSchema[]).some(
    (s) => s.key === 'holiday' && s.enabled
  );
  return (
    <Switch
      checked={set.isPending ? !!set.variables?.on : on}
      disabled={set.isPending}
      onChange={(e) => set.mutate({ on: e.currentTarget.checked })}
      label="Show my personal tree on my profile"
      description="Your newest tree that is still taking ornaments. Anyone can hang one on it there."
      data-testid="tree-farm-show-on-profile"
    />
  );
}

function MemberRow({ userId }: { userId: number }) {
  const { data } = trpc.user.getById.useQuery(
    { id: userId },
    { gcTime: Infinity, staleTime: Infinity }
  );
  // A bare userId renders a spinner and "Loading user..." until it loads, which resizes the popover.
  if (!data) return <Avatar size="xs" radius="xl" />;
  // No hover card: it portals outside the dropdown, so a click in it would close the popover.
  return <UserAvatar user={data} size="xs" withUsername linkToProfile withHoverCard={false} />;
}
