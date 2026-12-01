import { Button, Group, Input, Loader, Select, Text } from '@mantine/core';
import { IconPhotoSearch, IconTrash } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { openDialog } from '~/components/Dialog/openDialog';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { ImageDropzone } from '~/components/Image/ImageDropzone/ImageDropzone';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { Tooltip } from '~/components/MantineOverlays';
import { useCFImageUpload } from '~/hooks/useCFImageUpload';
import type { StartingImageInput } from '~/server/schema/crucible.schema';
import {
  CRUCIBLE_MAX_STARTING_IMAGES,
  CRUCIBLE_STARTING_IMAGE_MODES,
  type CrucibleStartingImageMode,
} from '~/shared/constants/crucible.constants';
import { getImageDimensions } from '~/utils/image-utils';
import { showErrorNotification } from '~/utils/notifications';

export const startingImageModeLabels: Record<
  CrucibleStartingImageMode,
  { label: string; description: string }
> = {
  shadow: { label: 'Log only', description: 'Records the result; nothing happens to the entry.' },
  flag: {
    label: 'Report to moderators',
    description: 'Entries that miss are kept and reported to moderators.',
  },
  enforce: {
    label: 'Remove the entry',
    description: 'Entries that miss are removed and the fee refunded. Fixed once started.',
  },
};

type Props = {
  images: StartingImageInput[];
  mode: CrucibleStartingImageMode;
  onImagesChange: (images: StartingImageInput[]) => void;
  onModeChange: (mode: CrucibleStartingImageMode) => void;
  onUploadingChange?: (uploading: boolean) => void;
  /** Modes the server would refuse right now, e.g. enforce on a running crucible. */
  disabledModes?: CrucibleStartingImageMode[];
  disabled?: boolean;
};

/** Up to four starting images (dropped or picked from the library) and what to do on a miss. */
export function CrucibleStartingImagesFields({
  images,
  mode,
  onImagesChange,
  onModeChange,
  onUploadingChange,
  disabledModes = [],
  disabled,
}: Props) {
  const { uploadToCF } = useCFImageUpload();
  const [uploading, setUploading] = useState(0);
  // Uploads finish after the render that started them, so append to the latest list.
  const latest = useRef(images);
  latest.current = images;
  const add = (image: StartingImageInput) => {
    const current = latest.current;
    if (current.length >= CRUCIBLE_MAX_STARTING_IMAGES) return;
    if (image.id && current.some((x) => x.id === image.id)) return;
    onImagesChange([...current, image]);
  };

  useEffect(() => {
    onUploadingChange?.(uploading > 0);
  }, [uploading]); // eslint-disable-line react-hooks/exhaustive-deps

  const upload = async (file: File) => {
    setUploading((n) => n + 1);
    try {
      const { url, width, height, hash } = await uploadToCF(file);
      add({ url, width, height, hash });
    } catch (e) {
      showErrorNotification({
        title: 'Upload failed',
        error: e instanceof Error ? e : new Error('Failed to upload the image'),
      });
    } finally {
      setUploading((n) => n - 1);
    }
  };

  const pickFromLibrary = () =>
    openDialog(() => import('~/components/Training/Form/ImageSelectModal'), {
      title: 'Pick a starting image',
      selectSource: 'uploaded' as const,
      videoAllowed: false,
      importedUrls: images.map((x) => x.url),
      onSelect: async (selected: { url: string; imageId?: number }[]) => {
        for (const { url, imageId } of selected) {
          if (!imageId) continue;
          const size = await getImageDimensions(getEdgeUrl(url, { original: true })).catch(() => ({
            width: 512,
            height: 512,
          }));
          add({ id: imageId, url, ...size });
        }
      },
    });

  const full = images.length >= CRUCIBLE_MAX_STARTING_IMAGES;

  return (
    <div className="flex flex-col gap-4">
      <Input.Wrapper
        label="Starting images"
        description={`Optional. Entrants must edit one of these (up to ${CRUCIBLE_MAX_STARTING_IMAGES}). Each is shown on the crucible page with an "Edit this image" button.`}
      >
        {(images.length > 0 || uploading > 0) && (
          <div className="mt-2 grid grid-cols-4 gap-2 max-sm:grid-cols-2">
            {images.map((image) => (
              <div
                key={image.id ?? image.url}
                className="relative aspect-square overflow-hidden rounded-lg"
              >
                <EdgeMedia
                  src={image.url}
                  width={300}
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
                <Tooltip label="Remove image">
                  <LegacyActionIcon
                    size="sm"
                    variant="filled"
                    color="red"
                    disabled={disabled}
                    aria-label="Remove starting image"
                    onClick={() => onImagesChange(images.filter((x) => x !== image))}
                    className="absolute right-1 top-1 z-10"
                  >
                    <IconTrash size={14} />
                  </LegacyActionIcon>
                </Tooltip>
              </div>
            ))}
            {uploading > 0 && (
              <div className="flex aspect-square items-center justify-center rounded-lg border border-dashed">
                <Loader size="sm" />
              </div>
            )}
          </div>
        )}
        {!full && (
          <>
            <ImageDropzone
              mt={8}
              disabled={disabled}
              onDrop={(files) => files.forEach(upload)}
              count={images.length + uploading}
              max={CRUCIBLE_MAX_STARTING_IMAGES}
              label="Drag & drop starting images here or click to browse"
            />
            <Group mt={8}>
              <Button
                variant="default"
                size="xs"
                leftSection={<IconPhotoSearch size={14} />}
                disabled={disabled}
                onClick={pickFromLibrary}
              >
                Pick from my library
              </Button>
            </Group>
          </>
        )}
      </Input.Wrapper>

      {images.length > 0 && (
        <Select
          label="When an entry doesn't edit one of them"
          description={startingImageModeLabels[mode].description}
          allowDeselect={false}
          disabled={disabled}
          value={mode}
          onChange={(value) => value && onModeChange(value as CrucibleStartingImageMode)}
          data={CRUCIBLE_STARTING_IMAGE_MODES.map((value) => ({
            value,
            label: startingImageModeLabels[value].label,
            disabled: disabledModes.includes(value),
          }))}
        />
      )}
      {full && (
        <Text size="xs" c="dimmed">
          {CRUCIBLE_MAX_STARTING_IMAGES} is the most. Remove one to add another.
        </Text>
      )}
    </div>
  );
}
