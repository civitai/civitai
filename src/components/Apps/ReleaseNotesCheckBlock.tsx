import { Alert, Badge, Group, List, Stack, Text } from '@mantine/core';
import { IconNotes } from '@tabler/icons-react';
import {
  RELEASE_NOTES_CHECK_LABEL,
  RELEASE_NOTES_CHECK_PROBLEM_LABELS,
  type ReleaseNotesCheckView,
} from '~/shared/constants/release-notes-check.constants';

/**
 * The agent review's release-notes section: Civitai's check of the version's "What's new" against
 * its diff, stored against the report (`runReleaseNotesCheck`). Rendered apart from the runner's
 * analyses, like the "Checked by Civitai" block. Every string in it came from a model reading
 * author-written text, so it is rendered as plain text only.
 */
export function ReleaseNotesCheckBlock({ view }: { view: ReleaseNotesCheckView }) {
  const flagged = view.findings.length > 0;
  return (
    <Alert
      color={view.status === 'failed' ? 'red' : flagged ? 'orange' : 'gray'}
      variant="light"
      icon={<IconNotes size={14} />}
      data-testid="apps-agent-release-notes-check"
      title={
        <Group gap={6}>
          <Text size="xs" fw={600}>
            {RELEASE_NOTES_CHECK_LABEL}
          </Text>
          <Badge
            size="xs"
            variant="light"
            color={view.status === 'failed' ? 'red' : flagged ? 'orange' : 'green'}
          >
            {view.status === 'failed'
              ? 'check failed'
              : flagged
              ? `${view.findings.length} to check`
              : 'matches the diff'}
          </Badge>
        </Group>
      }
    >
      <Stack gap={4}>
        {view.status === 'failed' ? (
          <Text size="xs">
            The release-notes check did not run{view.reason ? `: ${view.reason}` : '.'} Compare the
            notes with the diff by hand.
          </Text>
        ) : flagged ? (
          <List size="xs" spacing={2}>
            {view.findings.map((f, i) => (
              <List.Item key={i} data-testid="apps-agent-release-notes-finding">
                <Text size="xs">
                  <Text span size="xs" fw={600}>
                    {RELEASE_NOTES_CHECK_PROBLEM_LABELS[f.problem]}
                  </Text>{' '}
                  ({f.notes === 'developer' ? "developer's notes" : 'generated notes'}): {f.claim}
                  {f.detail ? ` — ${f.detail}` : ''}
                </Text>
              </List.Item>
            ))}
          </List>
        ) : (
          <Text size="xs">No claim in the notes looks inaccurate against the diff.</Text>
        )}
        {view.summary && (
          <Text size="xs" c="dimmed">
            {view.summary}
          </Text>
        )}
      </Stack>
    </Alert>
  );
}
