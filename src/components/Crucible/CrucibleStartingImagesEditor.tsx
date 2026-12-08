import { Button, Paper, Text, Title } from '@mantine/core';
import { IconPhotoEdit } from '@tabler/icons-react';
import { isEqual } from 'lodash-es';
import { useState } from 'react';
import { CrucibleStartingImagesFields } from '~/components/Crucible/CrucibleStartingImagesFields';
import type { StartingImageInput } from '~/server/schema/crucible.schema';
import {
  canChooseStartingImageMode,
  type CrucibleStartingImageMode,
} from '~/shared/constants/crucible.constants';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

type ManagedImage = { id: number; url: string; width: number | null; height: number | null };

/**
 * For the creator and moderators. The server decides what a running crucible may change and says so
 * when it refuses; here only what is certain beforehand is locked.
 */
export function CrucibleStartingImagesEditor({
  crucibleId,
  images,
  mode,
  started,
  isModerator,
}: {
  crucibleId: number;
  images: ManagedImage[];
  mode: CrucibleStartingImageMode | null;
  started: boolean;
  isModerator: boolean;
}) {
  const initial = images.map(
    ({ id, url, width, height }): StartingImageInput => ({
      id,
      url,
      width: width ?? 512,
      height: height ?? 512,
    })
  );
  const [draft, setDraft] = useState(initial);
  const [draftMode, setDraftMode] = useState<CrucibleStartingImageMode>(mode ?? 'flag');
  const [uploading, setUploading] = useState(false);

  const queryUtils = trpc.useUtils();
  const mutation = trpc.crucible.setStartingImages.useMutation({
    onSuccess: async () => {
      await Promise.all([
        queryUtils.crucible.getById.invalidate({ id: crucibleId }),
        queryUtils.crucible.getStartingImages.invalidate({ crucibleId }),
      ]);
      showSuccessNotification({ title: 'Starting images saved', message: '' });
    },
    onError: (error) =>
      showErrorNotification({
        title: 'Could not save starting images',
        error: new Error(error.message),
      }),
  });

  const locked = started && !isModerator;
  const dirty = !isEqual(draft, initial) || (draft.length > 0 && draftMode !== (mode ?? 'flag'));

  return (
    <Paper className="rounded-lg p-6" bg="dark.6">
      <Title order={5} className="mb-4 flex items-center gap-2 uppercase tracking-wider text-white">
        <IconPhotoEdit size={16} />
        Starting Images
      </Title>
      <div className="flex flex-col gap-4">
        {locked && (
          <Text size="xs" c="dimmed">
            These can&apos;t change once the crucible has started.
          </Text>
        )}
        {started && !locked && (
          <Text size="xs" c="dimmed">
            While it&apos;s running, the check can log or report misses but can&apos;t start
            removing entries, and a crucible that already removes keeps its images.
          </Text>
        )}
        <CrucibleStartingImagesFields
          images={draft}
          mode={draftMode}
          onImagesChange={setDraft}
          onModeChange={setDraftMode}
          onUploadingChange={setUploading}
          disabled={locked}
          disabledModes={
            (started && mode !== 'enforce') ||
            !canChooseStartingImageMode('enforce', { isModerator, currentMode: mode })
              ? ['enforce']
              : []
          }
        />
        {!locked && (
          <Button
            fullWidth
            disabled={!dirty || uploading}
            loading={mutation.isPending}
            onClick={() => mutation.mutate({ id: crucibleId, images: draft, mode: draftMode })}
          >
            Save starting images
          </Button>
        )}
      </div>
    </Paper>
  );
}
