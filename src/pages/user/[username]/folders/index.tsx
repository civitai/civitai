import { Button, Center, Group, Loader, Stack, Text, Title } from '@mantine/core';
import { IconFolderPlus, IconPencil } from '@tabler/icons-react';
import { useRouter } from 'next/router';
import { NotFound } from '~/components/AppLayout/NotFound';
import { Page } from '~/components/AppLayout/Page';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { openDialog } from '~/components/Dialog/openDialog';
import { FolderRow } from '~/components/Profile/Folders/FolderRow';
import { useFolderCardActions } from '~/components/Profile/Folders/useFolderCardActions';
import { UserProfileLayout } from '~/components/Profile/ProfileLayout2';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { getUserBannedAtByUsername } from '~/server/services/user-banned-at.service';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import {
  prefetchProfileLayoutForSsr,
  profileLayoutSeedProps,
} from '~/server/utils/profile-layout-ssr';
import { trpc } from '~/utils/trpc';

export const getServerSideProps = createServerSideProps({
  useSSG: true,
  resolver: async ({ ctx, features, ssg, session }) => {
    if (!features?.profileRedesign || !features?.profileFolders) return { notFound: true };

    const username = ctx.query.username as string;
    const user = await getUserBannedAtByUsername(username);
    if (user?.bannedAt) return { redirect: { destination: `/user/${username}`, permanent: false } };

    await prefetchProfileLayoutForSsr({ ssg, username, req: ctx.req, session, features });
    return { props: profileLayoutSeedProps({ req: ctx.req, features }) };
  },
});

function UserFoldersPage() {
  const router = useRouter();
  const username = (router.query.username as string) ?? '';
  const currentUser = useCurrentUser();
  const { data: user, isLoading } = trpc.userProfile.get.useQuery(
    { username },
    { enabled: !!username }
  );
  const browsingLevel = useBrowsingLevelDebounced();
  const { data, isLoading: foldersLoading } = trpc.profileFolders.getAll.useQuery(
    { userId: user?.id ?? 0, browsingLevel },
    { enabled: !!user }
  );
  const isOwner = !!user && currentUser?.id === user.id;
  const rows = data?.rows ?? [];
  const profileUser = { id: user?.id ?? 0, username: user?.username ?? username };
  const actions = useFolderCardActions({
    user: profileUser,
    rows,
    storedRows: data?.storedRows ?? null,
  });

  if (!username) return <NotFound />;
  if (isLoading || (user && foldersLoading))
    return (
      <Center mt="md">
        <Loader />
      </Center>
    );
  if (!user) return <NotFound />;

  const folderCount = rows.reduce((sum, row) => sum + row.folders.length, 0);

  return (
    <Stack gap="lg" py="md">
      <Group justify="space-between" align="center">
        <Title order={2} c="var(--mantine-color-bright)">
          Folders
        </Title>
        {isOwner && (
          <Button
            variant="default"
            radius="xl"
            leftSection={<IconPencil size={14} />}
            onClick={() =>
              openDialog(() => import('~/components/Profile/Folders/ManageFoldersModal'), {
                userId: user.id,
              })
            }
          >
            Manage folders
          </Button>
        )}
      </Group>

      {folderCount === 0 ? (
        <Stack align="center" gap="xs" py="xl" data-profile-panel>
          <Text c="dimmed" ta="center">
            {isOwner
              ? 'Folders gather your models, images and articles in one place on your profile.'
              : `${user.username} has no folders to show yet.`}
          </Text>
          {isOwner && (
            <Button
              leftSection={<IconFolderPlus size={16} />}
              onClick={() =>
                openDialog(() => import('~/components/Profile/Folders/ManageFoldersModal'), {
                  userId: user.id,
                })
              }
            >
              Create your first folder
            </Button>
          )}
        </Stack>
      ) : (
        rows.map((row, i) =>
          row.folders.length ? (
            <FolderRow
              key={row.id ?? `unplaced-${i}`}
              row={row}
              user={profileUser}
              isOwner={isOwner}
              actions={isOwner ? actions : undefined}
            />
          ) : null
        )
      )}
    </Stack>
  );
}

export default Page(UserFoldersPage, { getLayout: UserProfileLayout });
