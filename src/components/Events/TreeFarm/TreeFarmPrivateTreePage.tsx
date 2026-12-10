import { Button, Center, Container, Loader, SimpleGrid, Stack, Text, Title } from '@mantine/core';
import { useEffect } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { CollectionInviteLink } from '~/components/Collections/CollectionInviteLink';
import { CreatorCardV2 } from '~/components/CreatorCard/CreatorCard';
import { LoginRedirect } from '~/components/LoginRedirect/LoginRedirect';
import { Meta } from '~/components/Meta/Meta';
import { NextLink } from '~/components/NextLink/NextLink';
import { StickerPlacementBatchProvider } from '~/components/Sticker/StickerPlacementBatchProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { TreeCard } from './TreeFarmLineSection';
import { useTreeFarmImagesStore } from './tree-farm.store';
import { privateTreePath } from './tree-farm.utils';

/** A private tree's invite page: its card to hang on, the invite link, and who has joined. */
export function TreeFarmPrivateTreePage({ code }: { code: string }) {
  const currentUser = useCurrentUser();
  return (
    <>
      <Meta title="A private tree | Holiday Tree Farm | Civitai" deIndex />
      <Container size="sm" py="xl">
        {currentUser ? (
          <PrivateTree code={code} />
        ) : (
          <Stack align="center" gap="md">
            <Title order={2}>You are invited to decorate a tree</Title>
            <LoginRedirect reason="perform-action">
              <Button radius="xl">Sign in to join</Button>
            </LoginRedirect>
          </Stack>
        )}
      </Container>
    </>
  );
}

function PrivateTree({ code }: { code: string }) {
  const browsingLevel = useBrowsingLevelDebounced();
  const utils = trpc.useUtils();
  const { data, isLoading, error } = trpc.treeFarm.getPrivate.useQuery({ code, browsingLevel });
  const join = trpc.treeFarm.joinPrivate.useMutation({
    onError: (e) => showErrorNotification({ title: 'Could not join this tree', error: e }),
    onSuccess: () => utils.treeFarm.getPrivate.invalidate({ code }),
  });
  const tree = data?.tree;
  // A tree is a draft until it ships; the placement space only accepts it once the client says so.
  const syncLine = useTreeFarmImagesStore((s) => s.syncLine);
  useEffect(() => syncLine(tree ? [tree] : []), [tree, syncLine]);

  if (isLoading)
    return (
      <Center py="xl">
        <Loader />
      </Center>
    );
  if (!data) return <Text ta="center">{error?.message ?? 'That invite link is not valid'}</Text>;

  const ended = data.status === 'shipped' || data.status === 'failed';
  const full = data.memberIds.length >= data.memberCap;
  return (
    <Stack gap="lg">
      <Title order={2}>{data.isSponsor ? 'Your private tree' : 'A private tree'}</Title>
      {ended ? (
        <Text>
          {data.status === 'shipped'
            ? 'This tree is decorated and has shipped to the feed.'
            : 'This tree is closed.'}
        </Text>
      ) : !data.isMember ? (
        <Stack gap="sm" align="flex-start">
          <Text>
            {full
              ? 'This tree has all the friends it can take.'
              : `Join to hang one of your ornaments. ${data.memberIds.length} of ${data.memberCap} have joined.`}
          </Text>
          {!full && (
            <Button
              radius="xl"
              loading={join.isPending}
              onClick={() => join.mutate({ code })}
              data-testid="tree-farm-join"
            >
              Join this tree
            </Button>
          )}
        </Stack>
      ) : (
        <Stack gap={4}>
          <Text size="sm" c="dimmed">
            Invite friends with this link ({data.memberIds.length} of {data.memberCap} joined)
          </Text>
          <CollectionInviteLink
            joinUrl={`${window.location.origin}${privateTreePath(code)}`}
            ariaLabel="Copy this tree's invite link"
            testId="tree-farm-invite-link"
          />
        </Stack>
      )}
      {tree && (
        <StickerPlacementBatchProvider imageIds={[tree.imageId]} alwaysFetch>
          <TreeCard tree={tree} title="Private tree" />
        </StickerPlacementBatchProvider>
      )}
      <Stack gap="sm">
        <Title order={4}>Decorating this tree</Title>
        <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
          {data.memberIds.map((id) => (
            <CreatorCardV2
              key={id}
              user={{ id }}
              subText={id === data.sponsorId ? 'Planted this tree' : undefined}
              withActions={false}
            />
          ))}
        </SimpleGrid>
      </Stack>
      <Button component={NextLink} href="/events/treefarm2026" variant="default" radius="xl">
        Back to the Tree Farm
      </Button>
    </Stack>
  );
}
