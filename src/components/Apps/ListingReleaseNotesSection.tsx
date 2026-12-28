import { Button, Collapse, Divider, Group, Stack, Text, Title } from '@mantine/core';
import { useState } from 'react';
import { formatDate } from '~/utils/date-helpers';
import { trpc } from '~/utils/trpc';

type Entry = {
  publishRequestId: string;
  version: string | null;
  approvedAt: string | null;
  text: string;
  source: 'developer' | 'generated';
};

/**
 * "What's new" on an app's store page: the live version's release notes, then earlier approved
 * versions' notes behind a toggle, newest first. The server decides what is shown (approved
 * versions only, the developer's notes over the generated ones, nothing while `app-release-notes`
 * is off); this renders nothing when it answers `null` or has no notes. Plain text only: the notes
 * are written by the developer or by a model.
 */
export function ListingReleaseNotesSection({ slug }: { slug: string }) {
  const [showEarlier, setShowEarlier] = useState(false);
  const { data } = trpc.appListings.getReleaseNotes.useQuery({ slug }, { retry: false });
  if (!data || (!data.current && data.earlier.length === 0)) return null;

  return (
    <Stack gap="xs" data-testid="apps-listing-release-notes">
      <Title order={4}>What&apos;s new</Title>
      {data.current ? (
        <ReleaseNotesEntry entry={data.current} testId="apps-listing-release-notes-current" />
      ) : (
        <Text size="sm" c="dimmed">
          No notes for the latest version.
        </Text>
      )}
      {data.earlier.length > 0 && (
        <>
          <Button
            variant="subtle"
            size="compact-sm"
            w="fit-content"
            onClick={() => setShowEarlier((v) => !v)}
            aria-expanded={showEarlier}
            data-testid="apps-listing-release-notes-toggle"
          >
            {showEarlier ? 'Hide earlier versions' : `Earlier versions (${data.earlier.length})`}
          </Button>
          <Collapse in={showEarlier}>
            <Stack gap="sm" data-testid="apps-listing-release-notes-earlier">
              {data.earlier.map((entry) => (
                <Stack key={entry.publishRequestId} gap="xs">
                  <Divider />
                  <ReleaseNotesEntry entry={entry} />
                </Stack>
              ))}
            </Stack>
          </Collapse>
        </>
      )}
    </Stack>
  );
}

function ReleaseNotesEntry({ entry, testId }: { entry: Entry; testId?: string }) {
  return (
    <Stack gap={4} data-testid={testId}>
      <Group gap="xs">
        {entry.version && (
          <Text size="sm" fw={600}>
            v{entry.version}
          </Text>
        )}
        {entry.approvedAt && (
          <Text size="xs" c="dimmed">
            {formatDate(entry.approvedAt)}
          </Text>
        )}
      </Group>
      <Text size="sm" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
        {entry.text}
      </Text>
      <Text size="xs" c="dimmed">
        {entry.source === 'developer' ? 'From the developer' : 'Summarised from the changes'}
      </Text>
    </Stack>
  );
}
