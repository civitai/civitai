import {
  Button,
  Center,
  Container,
  Divider,
  Group,
  Loader,
  Stack,
  Table,
  Text,
  Title,
} from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { IconBan, IconTrashOff } from '@tabler/icons-react';
import { BackButton } from '~/components/BackButton/BackButton';
import { openDialog } from '~/components/Dialog/openDialog';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { Meta } from '~/components/Meta/Meta';
import { CONTEST_BANNED_QUERY } from '~/components/Moderation/participation-ban.query';
import { RenderHtml } from '~/components/RenderHtml/RenderHtml';
import { formatDate } from '~/utils/date-helpers';
import { trpc } from '~/utils/trpc';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

export default function ContestsBans() {
  const {
    data: users = [],
    isLoading,
    isFetching,
  } = trpc.user.getAll.useQuery(CONTEST_BANNED_QUERY);

  return (
    <>
      <Meta title="Contests - Participation Bans" deIndex />
      <Container size="md">
        <Stack mb="xl">
          <Group>
            <BackButton url="/moderator/contests" />
            <Title order={1}>Participation-banned users</Title>
          </Group>
          <Text size="sm" c="dimmed">
            A participation ban bars an account from contests, challenges, crucibles, events and
            leaderboards. Tree Farm is the exception: they can still play it, but stay off its
            leaderboard. It is not a site ban: they can still view everything. Every change needs a
            reason and is recorded in the moderation log.
          </Text>
          <Button
            color="red"
            leftSection={<IconBan size={14} />}
            onClick={() => {
              openDialog(() => import('~/components/Moderation/ParticipationBanModal'));
            }}
          >
            Ban User
          </Button>
        </Stack>
        <Divider my="md" />
        <Stack>
          {isLoading || isFetching ? (
            <Center>
              <Loader size={24} />
            </Center>
          ) : users?.length ?? 0 ? (
            <Stack>
              <Table highlightOnHover withTableBorder>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Username</Table.Th>
                    <Table.Th>Reason</Table.Th>
                    <Table.Th>Banned At</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {users.map((user) => (
                    <Table.Tr key={user.id}>
                      <Table.Td>
                        <Group gap={4}>
                          <Text>{user.username}</Text>
                        </Group>
                      </Table.Td>
                      <Table.Td>
                        {user.meta?.contestBanDetails?.detailsInternal ? (
                          <RenderHtml
                            html={user.meta?.contestBanDetails?.detailsInternal}
                            style={(theme) => ({ fontSize: theme.fontSizes.sm })}
                          />
                        ) : (
                          'N/A'
                        )}
                      </Table.Td>
                      <Table.Td>
                        {user.meta?.contestBanDetails?.bannedAt
                          ? formatDate(user.meta?.contestBanDetails?.bannedAt)
                          : 'N/A'}
                      </Table.Td>

                      <Table.Td>
                        <LegacyActionIcon
                          onClick={() => {
                            openDialog(
                              () => import('~/components/Moderation/ParticipationBanModal'),
                              {
                                liftUserId: user.id,
                              }
                            );
                          }}
                        >
                          <Tooltip label="Unban">
                            <IconTrashOff size={16} />
                          </Tooltip>
                        </LegacyActionIcon>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Stack>
          ) : (
            <Text>No participation-banned users found</Text>
          )}
        </Stack>
      </Container>
    </>
  );
}

export const getServerSideProps = createServerSideProps({ requireModerator: true });
