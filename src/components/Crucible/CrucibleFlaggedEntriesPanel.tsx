import { Badge, Button, Group, Paper, Stack, Text, Title } from '@mantine/core';
import { EdgeMedia2 } from '~/components/EdgeMedia/EdgeMedia';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { openCrucibleOwnerRemoveEntryModal } from '~/components/Crucible/CrucibleOwnerRemoveEntryModal';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type { RouterOutput } from '~/types/router';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

type FlaggedEntry = RouterOutput['crucible']['getFlaggedEntries']['items'][number];

const CHECK_LABEL = { 'starting-image': 'Starting-image check', theme: 'Theme review' } as const;

function QueueImage({
  image,
  userId,
  label,
}: {
  image: FlaggedEntry['image'];
  userId: number | null;
  label: string;
}) {
  return (
    <div className="relative size-28 shrink-0 overflow-hidden rounded bg-[#373a40]">
      {image.url ? (
        <ImageGuard2
          image={{ id: image.id, nsfwLevel: image.nsfwLevel, userId: userId ?? undefined }}
        >
          {(safe) =>
            safe ? (
              <EdgeMedia2
                src={image.url!}
                type="image"
                width={240}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                wrapperProps={{ className: 'size-full' }}
              />
            ) : null
          }
        </ImageGuard2>
      ) : (
        <Text size="xs" c="dimmed" className="p-2">
          Hidden at your browsing level
        </Text>
      )}
      <Text size="xs" className="absolute bottom-0 left-0 bg-black/60 px-1">
        {label}
      </Text>
    </div>
  );
}

/**
 * The crucible's check review queue: entries a check flagged, for the owner or a moderator to keep or
 * remove. Moderators also see what was removed from it.
 */
export function CrucibleFlaggedEntriesPanel({
  crucibleId,
  entryFee,
}: {
  crucibleId: number;
  entryFee: number;
}) {
  const utils = trpc.useUtils();
  const browsingLevel = useBrowsingLevelDebounced();
  const { data } = trpc.crucible.getFlaggedEntries.useQuery({ crucibleId, browsingLevel });
  const review = trpc.crucible.reviewFlaggedEntry.useMutation({
    onError: (error) =>
      showErrorNotification({ title: 'Could not save', error: new Error(error.message) }),
    onSettled: () => utils.crucible.getFlaggedEntries.invalidate({ crucibleId }),
  });

  const items = data?.items ?? [];
  const removals = data?.removals ?? [];
  if (!items.length && !removals.length) return null;

  return (
    <Paper className="rounded-lg p-6" bg="dark.6">
      <Stack gap="md">
        <div>
          <Title order={4}>Flagged by checks</Title>
          <Text size="sm" c="dimmed">
            Keep or remove each entry before the crucible ends. Removing one refunds its entry fee
            and doesn&apos;t count toward your removal limit.
          </Text>
        </div>
        {items.map((item) => (
          <Paper key={`${item.entryId}-${item.check}`} className="rounded p-3" bg="dark.7">
            <Group align="flex-start" wrap="nowrap" gap="sm">
              <QueueImage image={item.image} userId={item.entrantId} label="Entry" />
              {item.startingImage && (
                <QueueImage image={item.startingImage} userId={item.entrantId} label="Matched" />
              )}
              <Stack gap={4} className="min-w-0 flex-1">
                <Group gap="xs">
                  <Badge size="sm">{CHECK_LABEL[item.check]}</Badge>
                  <Badge size="sm" color="orange">
                    {item.verdict}
                  </Badge>
                  {item.entrantId !== null && (
                    <Text size="xs" c="dimmed">
                      by {item.entrantUsername ?? `user ${item.entrantId}`}
                    </Text>
                  )}
                </Group>
                {item.judges?.map((judge, i) => (
                  <Text key={i} size="sm">
                    <b>{judge.verdict}:</b> {judge.reason}
                  </Text>
                ))}
                {item.themeSummary && (
                  <Text size="sm">
                    Theme score {item.themeScore ?? 'none'}: {item.themeSummary}
                  </Text>
                )}
                <Text size="xs" c="dimmed">
                  Automated check: it can be wrong. Look at the entry yourself before removing it.
                </Text>
                <Group gap="xs" mt={4}>
                  {!item.removing && (
                    <Button
                      size="xs"
                      variant="default"
                      loading={review.isPending}
                      onClick={() =>
                        review.mutate({
                          entryId: item.entryId,
                          check: item.check,
                          decision: 'keep',
                        })
                      }
                    >
                      Keep
                    </Button>
                  )}
                  <Button
                    size="xs"
                    color="red"
                    onClick={() =>
                      openCrucibleOwnerRemoveEntryModal({
                        crucibleId,
                        entryId: item.entryId,
                        entrantName: item.entrantUsername,
                        entryFee,
                        removalsLeft: 0,
                        flaggedCheck: item.check,
                      })
                    }
                  >
                    {item.removing ? 'Finish removing' : 'Remove'}
                  </Button>
                </Group>
              </Stack>
            </Group>
          </Paper>
        ))}
        {removals.length > 0 && (
          <Stack gap={4}>
            <Text size="sm" fw={600}>
              Removed from this queue (moderators only)
            </Text>
            {removals.map((removal) => (
              <Text key={removal.id} size="xs" c="dimmed">
                {new Date(removal.createdAt).toLocaleString()}: entry {removal.entryId} by{' '}
                {removal.entrantUsername ?? `user ${removal.entrantId}`}, removed by{' '}
                {removal.removerUsername ?? `user ${removal.removerId}`} ({removal.role},{' '}
                {removal.check}){removal.reason ? `: ${removal.reason}` : ''}
              </Text>
            ))}
          </Stack>
        )}
      </Stack>
    </Paper>
  );
}
