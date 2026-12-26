import { Anchor, Button, Group, Loader, Modal, ScrollArea, Stack, Text } from '@mantine/core';
import Link from 'next/link';
import { useState } from 'react';
import { trpc } from '~/utils/trpc';

export function CollectionFollowers({ collectionId }: { collectionId: number }) {
  const [opened, setOpened] = useState(false);
  const count = trpc.collection.getFollowerCount.useQuery(
    { id: collectionId },
    { staleTime: 0, refetchOnWindowFocus: true }
  );
  const list = trpc.collection.getFollowers.useInfiniteQuery(
    { id: collectionId },
    { enabled: opened, staleTime: 0, getNextPageParam: (page) => page.nextCursor }
  );
  const followers = list.data?.pages.flatMap((page) => page.items) ?? [];
  const someNamesHidden =
    list.isSuccess &&
    !list.hasNextPage &&
    count.data !== undefined &&
    followers.length < count.data;

  return (
    <>
      <Button
        variant="subtle"
        color="gray"
        size="compact-sm"
        loading={count.isPending}
        onClick={() => setOpened(true)}
      >
        {count.data === undefined
          ? 'Followers'
          : `${count.data.toLocaleString()} ${count.data === 1 ? 'follower' : 'followers'}`}
      </Button>
      <Modal opened={opened} onClose={() => setOpened(false)} title="Followers">
        <Stack>
          {list.isPending && <Loader size="sm" aria-label="Loading followers" />}
          <ScrollArea.Autosize mah="55vh">
            <Stack gap="xs">
              {followers.map(({ id, username }) => (
                <Anchor key={id} component={Link} href={`/user/${encodeURIComponent(username)}`}>
                  {username}
                </Anchor>
              ))}
            </Stack>
          </ScrollArea.Autosize>
          {list.data?.pages[0]?.items.length === 0 && (
            <Text c="dimmed" size="sm">
              {count.data === 0 ? 'No followers yet.' : 'No followers to show.'}
            </Text>
          )}
          {someNamesHidden && (
            <Text c="dimmed" size="sm">
              Some follower names may be hidden.
            </Text>
          )}
          {list.isError && (
            <Group justify="space-between">
              <Text size="sm">Couldn’t load followers.</Text>
              <Button variant="light" onClick={() => list.refetch()}>
                Retry
              </Button>
            </Group>
          )}
          {list.hasNextPage && (
            <Button
              variant="light"
              loading={list.isFetchingNextPage}
              onClick={() => list.fetchNextPage()}
            >
              Load more
            </Button>
          )}
        </Stack>
      </Modal>
    </>
  );
}
