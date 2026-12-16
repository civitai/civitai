import { Button, Center, Container, Group, Loader, Paper, Stack, Text, Title } from '@mantine/core';
import { IconChristmasTree, IconUsers } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { NextLink } from '~/components/NextLink/NextLink';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { TreeFarmTreeImage } from './TreeFarmTreeImage';

const PRIVATE_TREES = '/events/treefarm2026#private-trees';

/**
 * Where a private tree's invite link lands: whose tree it is, and Accept or Decline. Only Accept
 * makes the viewer a member, and only then does the tree show in their Your private trees.
 */
export function TreeFarmTreeInvite({ code }: { code: string }) {
  const currentUser = useCurrentUser();
  return (
    <>
      <Container size={480} py="xl">
        {currentUser ? (
          <Invite code={code} />
        ) : (
          <Stack align="center" gap="md">
            <Title order={3}>You are invited to decorate a tree</Title>
            <LoginRedirect reason="perform-action">
              <Button radius="xl">Sign in to see the invite</Button>
            </LoginRedirect>
          </Stack>
        )}
      </Container>
    </>
  );
}

function Invite({ code }: { code: string }) {
  const router = useRouter();
  const browsingLevel = useBrowsingLevelDebounced();
  const utils = trpc.useUtils();
  const { data, isLoading, error } = trpc.treeFarm.getPrivate.useQuery({ code, browsingLevel });
  const accept = trpc.treeFarm.joinPrivate.useMutation({
    onError: (e) => showErrorNotification({ title: 'Could not join this tree', error: e }),
    onSuccess: async () => {
      await utils.treeFarm.getMyPrivate.invalidate();
      await router.push(PRIVATE_TREES);
    },
  });

  if (isLoading)
    return (
      <Center py="xl">
        <Loader />
      </Center>
    );
  if (!data) return <Text ta="center">{error?.message ?? 'That invite link is not valid'}</Text>;

  const ended = data.status === 'shipped' || data.status === 'failed';
  const full = data.memberIds.length >= data.memberCap;
  const canAccept = !ended && !data.isMember && !full;
  const note = ended
    ? data.status === 'shipped'
      ? 'This tree is decorated and has shipped to the feed.'
      : 'This tree is closed.'
    : data.isMember
    ? 'You are already decorating this tree.'
    : full
    ? 'This tree has all the friends it can take.'
    : null;

  return (
    <Paper withBorder radius="lg" className="overflow-hidden" data-testid="tree-farm-invite">
      {/* The invite reads over the tree's top edge, so the tree can take the full card width. */}
      <div className="relative bg-black/30">
        {data.tree ? (
          <TreeFarmTreeImage
            tree={data.tree}
            width={480}
            alt="Personal tree"
            className="block h-auto w-full"
          />
        ) : (
          <Center className="aspect-[2/3]">
            <IconChristmasTree size={64} />
          </Center>
        )}
        <InviteBanner sponsorId={data.sponsorId} isSponsor={data.isSponsor} />
        <Group gap="xs" className="absolute inset-x-0 bottom-0 p-3">
          <Group gap={4} className="rounded-full bg-black/60 px-2 py-1 text-white">
            <IconChristmasTree size={14} />
            <Text size="xs" fw={600}>
              {data.ornaments} / {data.capacity} ornaments
            </Text>
          </Group>
          <Group gap={4} className="rounded-full bg-black/60 px-2 py-1 text-white">
            <IconUsers size={14} />
            <Text size="xs" fw={600}>
              {data.memberIds.length} / {data.memberCap} members
            </Text>
          </Group>
        </Group>
      </div>
      <Stack gap="xs" p="md">
        {note && (
          <Text size="sm" c="dimmed" ta="center">
            {note}
          </Text>
        )}
        {data.shippedImageId && (
          <Button
            component={NextLink}
            href={`/images/${data.shippedImageId}?stickers=1`}
            variant="light"
            radius="xl"
            fullWidth
            data-testid="tree-farm-invite-shipped"
          >
            See the shipped tree
          </Button>
        )}
        {canAccept ? (
          <>
            <Button
              radius="xl"
              color="green"
              fullWidth
              loading={accept.isPending}
              onClick={() => accept.mutate({ code })}
              data-testid="tree-farm-accept"
            >
              Accept invite
            </Button>
            <Button component={NextLink} href="/events/treefarm2026" variant="subtle" color="gray">
              Decline
            </Button>
          </>
        ) : (
          <Button
            component={NextLink}
            href={data.isMember && !ended ? PRIVATE_TREES : '/events/treefarm2026'}
            radius="xl"
            fullWidth
          >
            {data.isMember && !ended ? 'Go to your personal trees' : 'Back to the Tree Farm'}
          </Button>
        )}
      </Stack>
    </Paper>
  );
}

function InviteBanner({ sponsorId, isSponsor }: { sponsorId: number; isSponsor: boolean }) {
  // Same query and options UserAvatar uses, so this reads its cache instead of fetching again.
  const { data: sponsor } = trpc.user.getById.useQuery(
    { id: sponsorId },
    { gcTime: Infinity, staleTime: Infinity }
  );
  return (
    <div className="absolute inset-x-0 top-0 bg-gradient-to-b from-black/80 to-transparent p-3 pb-6">
      <Group gap="xs" wrap="nowrap" align="center">
        <UserAvatar userId={sponsorId} size="md" linkToProfile />
        <Text fw={500} size="sm" c="white" lh={1.3}>
          {isSponsor ? (
            <b>Your personal tree</b>
          ) : (
            <>
              <b>{sponsor?.username ?? 'A friend'}</b> invited you to decorate their personal tree
            </>
          )}
        </Text>
      </Group>
    </div>
  );
}
