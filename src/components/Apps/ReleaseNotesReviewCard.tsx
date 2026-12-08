import { Badge, Button, Card, Group, Stack, Text, Textarea } from '@mantine/core';
import { IconNotes } from '@tabler/icons-react';
import { useState } from 'react';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { OFFSITE_CHANGELOG_MAX, pickReleaseNotes } from '~/shared/utils/app-release-notes';

/**
 * "What's new" on the first view of a version under review: the developer's typed notes and the
 * notes generated from the diff, each labelled, and which one the store will show. While the
 * version is pending a moderator can correct either before approving (`updateReleaseNotes`, which
 * records the edit). Both texts are author- or model-written: rendered as plain text only.
 */
export const RELEASE_NOTES_POLL_MS = 3_000;

export function ReleaseNotesReviewCard({
  publishRequestId,
  editable,
}: {
  publishRequestId: string;
  /** Only a pending version's notes can be edited. */
  editable: boolean;
}) {
  const utils = trpc.useUtils();
  // Generated notes are written in the background after the submit; poll until they land (or the
  // server says none will), so a moderator never approves without having seen them.
  const query = trpc.appListings.getReleaseNotesForReview.useQuery(
    { publishRequestId },
    { refetchInterval: (q) => (q.state.data?.generating ? RELEASE_NOTES_POLL_MS : false) }
  );
  const [draft, setDraft] = useState<{ developer: string; generated: string } | null>(null);
  const update = trpc.appListings.updateReleaseNotes.useMutation({
    onSuccess: async () => {
      setDraft(null);
      showSuccessNotification({ message: 'Release notes saved.' });
      await utils.appListings.getReleaseNotesForReview.invalidate({ publishRequestId });
    },
    onError: (e) => showErrorNotification({ title: 'Save failed', error: new Error(e.message) }),
  });

  const notes = query.data;
  if (!notes) return null;
  const shown = draft
    ? pickReleaseNotes({ developerNotes: draft.developer, generatedNotes: draft.generated })
    : notes.shown;

  return (
    <Card withBorder p="sm" data-testid="apps-review-release-notes">
      <Stack gap="xs">
        <Group gap={6} justify="space-between">
          <Group gap={6}>
            <IconNotes size={14} />
            <Text size="sm" fw={600}>
              What&apos;s new
            </Text>
            <Badge size="xs" variant="light" color={shown ? 'blue' : 'gray'}>
              {releaseNotesBadge(shown?.source ?? null, notes.storeEnabled)}
            </Badge>
            {notes.editedAt && (
              <Badge size="xs" variant="outline" color="gray">
                edited by a moderator
              </Badge>
            )}
          </Group>
          {editable && !draft && (
            <Button
              size="compact-xs"
              variant="light"
              onClick={() =>
                setDraft({
                  developer: notes.developerNotes ?? '',
                  generated: notes.generatedNotes ?? '',
                })
              }
              data-testid="apps-review-release-notes-edit"
            >
              Edit
            </Button>
          )}
        </Group>
        <NotesText
          label="Developer's notes"
          empty="The developer wrote none."
          value={draft ? draft.developer : notes.developerNotes}
          editing={!!draft}
          onChange={(developer) => draft && setDraft({ ...draft, developer })}
          testId="apps-review-release-notes-developer"
        />
        <NotesText
          label="Generated from the diff"
          empty={notes.generating ? 'Generating from the diff…' : 'None generated.'}
          value={draft ? draft.generated : notes.generatedNotes}
          editing={!!draft}
          onChange={(generated) => draft && setDraft({ ...draft, generated })}
          testId="apps-review-release-notes-generated"
        />
        {draft && (
          <Group gap="xs" justify="flex-end">
            <Button size="compact-sm" variant="default" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button
              size="compact-sm"
              loading={update.isPending}
              onClick={() =>
                update.mutate({
                  publishRequestId,
                  developerNotes: draft.developer,
                  generatedNotes: draft.generated,
                })
              }
              data-testid="apps-review-release-notes-save"
            >
              Save notes
            </Button>
          </Group>
        )}
      </Stack>
    </Card>
  );
}

function NotesText({
  label,
  empty,
  value,
  editing,
  onChange,
  testId,
}: {
  label: string;
  empty: string;
  value: string | null;
  editing: boolean;
  onChange: (value: string) => void;
  testId: string;
}) {
  if (editing) {
    return (
      <Textarea
        label={label}
        autosize
        minRows={2}
        maxRows={10}
        maxLength={OFFSITE_CHANGELOG_MAX}
        value={value ?? ''}
        onChange={(e) => onChange(e.currentTarget.value)}
        data-testid={testId}
      />
    );
  }
  return (
    <Stack gap={2}>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      {value ? (
        <Text
          size="sm"
          style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
          data-testid={testId}
        >
          {value}
        </Text>
      ) : (
        <Text size="xs" c="dimmed" fs="italic" data-testid={testId}>
          {empty}
        </Text>
      )}
    </Stack>
  );
}

/** What the store shows for this version, or, while its section is off, would show. */
function releaseNotesBadge(source: 'developer' | 'generated' | null, storeEnabled: boolean) {
  const which =
    source === 'developer' ? "the developer's notes" : source ? 'the generated notes' : null;
  if (!storeEnabled) {
    return which ? `store would show ${which} (not public yet)` : 'store would show none';
  }
  return which ? `store shows ${which}` : 'store shows none';
}
