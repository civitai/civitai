import type { InputWrapperProps } from '@mantine/core';
import { Group, Input, LoadingOverlay, Paper, Text, UnstyledButton } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import type { DropzoneProps, FileWithPath } from '@mantine/dropzone';
import { Dropzone } from '@mantine/dropzone';
import { useDidUpdate } from '@mantine/hooks';
import { IconPhoto, IconTrash, IconUpload, IconX } from '@tabler/icons-react';
import clsx from 'clsx';
import { isEqual } from 'lodash-es';
import type { DragEvent } from 'react';
import { useEffect, useRef, useState } from 'react';

import classes from './SimpleImageUpload.module.scss';

import { MediaType } from '~/shared/utils/prisma/enums';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { BrowsingLevelBadge } from '~/components/BrowsingLevel/BrowsingLevelBadge';
import { openSetBrowsingLevelModal } from '~/components/Dialog/triggers/set-browsing-level';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import type { NsfwLevel } from '~/server/common/enums';
import { useImageStore } from '~/store/image.store';
import { isViewer } from '~/utils/is-viewer';
import type { DataFromFile } from '~/hooks/useCFImageUpload';
import { useCFImageUpload } from '~/hooks/useCFImageUpload';
import { constants, isOrchestratorUrl } from '~/server/common/constants';
import { IMAGE_MIME_TYPE } from '~/shared/constants/mime-types';
import { fetchBlob } from '~/utils/file-utils';
import { formatByteLimit } from '~/utils/number-helpers';
import { reportApplicationError } from '~/utils/application-error';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { isAndroidDevice } from '~/utils/device-helpers';
import { isAnimatedImage } from '~/utils/media-preprocessors/image.preprocessor';

/**
 * `idle`   — nothing in flight; the current value is settled.
 * `uploading` — a drop is being processed/uploaded; the value has NOT changed yet.
 * `error`  — the last upload attempt failed; the previous value is still intact.
 */
export type SimpleImageUploadState = 'idle' | 'uploading' | 'error';

type SimpleImageUploadProps = Omit<InputWrapperProps, 'children' | 'onChange'> & {
  value?:
    | string
    | { id?: number; nsfwLevel?: number; userId?: number; user?: { id: number }; url: string };
  onChange?: (value: DataFromFile | null) => void;
  /**
   * Opt-in upload-lifecycle signal for forms that must not submit mid-upload.
   * Purely additive — consumers that don't pass it behave exactly as before.
   */
  onUploadStateChange?: (state: SimpleImageUploadState) => void;
  previewWidth?: number;
  maxSize?: number;
  aspectRatio?: number;
  /**
   * Preview the image as a card shows it: a CSS aspect-ratio (e.g. `'7/9'`), filled and cropped from
   * the top. Takes precedence over `aspectRatio`.
   */
  cardCrop?: string;
  children?: React.ReactNode;
  dropzoneProps?: Omit<DropzoneProps, 'children' | 'onDrop'>;
  previewDisabled?: boolean;
  /** Lays out a set image in place of the default preview and its corner remove button. */
  renderPreview?: (parts: {
    preview: React.ReactNode;
    url: string;
    /** Keeps the current value until the new file is uploaded. */
    replace: (file: File) => void;
    remove: () => void;
  }) => React.ReactNode;
  /** Replaces the text of the empty dropzone. */
  dropLabel?: string;
  /** Another way to fill the empty slot, shown under the dropzone in the same frame. */
  emptyAction?: React.ReactNode;
  withNsfwLevel?: boolean;
  /** Only a saved image (one with an id) can be voted on. */
  ratingClickable?: boolean;
  disabled?: boolean;
  /** Send `metadata.animated: true` for an animated upload, as a cosmetic records `data.animated`. */
  recordAnimated?: boolean;
};

export function SimpleImageUpload({
  value,
  onChange,
  onUploadStateChange,
  maxSize = constants.mediaUpload.maxImageFileSize,
  previewWidth = 450,
  aspectRatio,
  cardCrop,
  children,
  previewDisabled,
  renderPreview,
  dropLabel,
  emptyAction,
  dropzoneProps,
  withNsfwLevel = true,
  ratingClickable,
  disabled,
  recordAnimated,
  ...props
}: SimpleImageUploadProps) {
  const { uploadToCF, files: imageFiles, resetFiles } = useCFImageUpload();
  const imageFile = imageFiles[0];
  // const [files, filesHandlers] = useListState<CustomFile>(value ? [{ url: value }] : []);
  const [image, setImage] = useState<{ url: string; objectUrl?: string } | undefined>();

  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const animatedRef = useRef(false);

  const handleDrop = async (droppedFiles: FileWithPath[]) => {
    const hasLargeFile = droppedFiles.some((file) => file.size > maxSize);
    if (hasLargeFile) return setError(`Files should not exceed ${formatByteLimit(maxSize)}`);

    // 🔴 Deliberately does NOT call `handleRemove()` here.
    //
    // `handleRemove` fires `onChange(null)`, which cleared the parent form's value the
    // instant a replacement was dropped — while `onChange` only fires again once the
    // new upload reaches `status === 'success'`. A form saved mid-upload, or after a
    // failed upload, therefore persisted "no image" and destroyed the previous one.
    //
    // Only `resetFiles()` is needed to free the tracked-file slot for the new upload;
    // holding the old value until a replacement actually succeeds costs nothing and is
    // strictly safer. This path is reachable with a value present wherever the dropzone
    // stays mounted alongside one — `previewDisabled` consumers (e.g.
    // PurchasableRewardUpsertForm) and the drag-from-generator `onDropCapture`.
    resetFiles();
    setError('');
    setUploading(true);
    const [file] = droppedFiles;

    try {
      animatedRef.current = !!recordAnimated && (await isAnimatedImage(file));
      await uploadToCF(file);
    } catch (e) {
      const reason = e instanceof Error && e.message ? e.message : '';
      setError(
        reason ? `Image upload failed: ${reason}` : 'Image upload failed. Please try again.'
      );
      reportApplicationError(e, {
        name: 'SimpleImageUpload',
        message: `upload failed | file: ${file.name} (${file.type || 'unknown'}, ${file.size}b)`,
      });
    } finally {
      setUploading(false);
    }
  };

  // Handles drags from the generator, which arrive as a `text/uri-list` orchestrator URL rather
  // than a file. We fetch the URL into a File and reuse handleDrop. Only orchestrator URLs are
  // accepted — arbitrary external URLs are ignored (cross-origin CORS blocks client-side fetch).
  // fetchBlob still rejects on transient network failures, so the fetch is wrapped to surface a
  // friendly error instead of an unhandled rejection.
  const handleDropCapture = async (e: DragEvent) => {
    const url = e.dataTransfer.getData('text/uri-list');
    if (!url.length || !isOrchestratorUrl(url)) return;
    setError('');
    try {
      const blob = await fetchBlob(url);
      if (!blob) throw new Error('Empty image');
      // Strip the leading slash and signed query string so the upload gets a clean filename.
      const filename = url.substring(url.lastIndexOf('/') + 1).split('?')[0];
      const file = new File([blob], filename, { type: blob.type });
      await handleDrop([file as FileWithPath]);
    } catch (e) {
      console.error('Failed to load dropped image', e);
      setError("Couldn't load that image. Try saving it and uploading the file instead.");
      reportApplicationError(e, {
        name: 'SimpleImageUpload',
        message: `drag-from-url failed | ${url}`,
      });
    }
  };

  const handleRemove = () => {
    setImage(undefined);
    onChange?.(null);
    resetFiles();
  };

  useEffect(() => {
    const newValue =
      typeof value === 'string' ? (value.length > 0 ? { url: value } : undefined) : value;

    if (!isEqual(image, newValue))
      setImage(typeof value === 'string' ? (value.length > 0 ? { url: value } : undefined) : value);
  }, [image, value]);

  useDidUpdate(() => {
    if (!imageFile) return;
    setImage({ url: imageFile.url, objectUrl: imageFile.objectUrl });

    if (imageFile.status === 'success') {
      onChange?.(
        animatedRef.current && imageFile.type === MediaType.image
          ? { ...imageFile, metadata: { ...imageFile.metadata, animated: true } }
          : imageFile
      );
    }
    // don't disable the eslint-disable
  }, [imageFile]); // eslint-disable-line

  // Driven by the drop lifecycle rather than upload progress: a failed upload leaves
  // `progress` below 100 forever, which used to pin the overlay on permanently —
  // no preview to remove and no dropzone to retry with.
  const showLoading = uploading;

  const uploadState: SimpleImageUploadState = uploading ? 'uploading' : error ? 'error' : 'idle';
  const onUploadStateChangeRef = useRef(onUploadStateChange);
  onUploadStateChangeRef.current = onUploadStateChange;
  useEffect(() => {
    onUploadStateChangeRef.current?.(uploadState);
  }, [uploadState]);

  const hasError = !!(props.error || error);
  const preview = image && (
    <div
      style={
        cardCrop
          ? { aspectRatio: cardCrop }
          : aspectRatio
          ? ({
              '--aspect-ratio': `${(aspectRatio * 100).toFixed(3)}%`,
            } as React.CSSProperties)
          : undefined
      }
      className={
        cardCrop
          ? classes.imageContainerCardCrop
          : aspectRatio
          ? classes.imageContainerAspectRatio
          : classes.imageContainer
      }
    >
      {withNsfwLevel &&
        !!value &&
        typeof value !== 'string' &&
        (ratingClickable && !disabled && value.id ? (
          <VotableRatingBadge image={{ ...value, id: value.id }} />
        ) : (
          <BrowsingLevelBadge
            browsingLevel={value.nsfwLevel}
            className="absolute left-2 top-2 z-10"
          />
        ))}
      <EdgeMedia
        src={image.objectUrl ?? image.url}
        type={MediaType.image}
        width={previewWidth}
        style={{ maxWidth: aspectRatio ? '100%' : undefined }}
        anim
      />
    </div>
  );
  const dropzone = (
    <Dropzone
      mt={emptyAction ? 0 : 5}
      classNames={{
        root: emptyAction ? 'border-0' : hasError ? 'border-red-6 mb-[5px]' : undefined,
      }}
      accept={IMAGE_MIME_TYPE}
      {...dropzoneProps}
      onDrop={handleDrop}
      onDropCapture={handleDropCapture}
      maxFiles={1}
      disabled={disabled}
      useFsAccessApi={!isAndroidDevice()}
    >
      <Dropzone.Accept>
        <Group justify="center" gap="xs">
          <IconUpload size={32} stroke={1.5} className="text-blue-6 dark:text-blue-4" />
          <Text c="dimmed">Drop image here</Text>
        </Group>
      </Dropzone.Accept>
      <Dropzone.Reject>
        <Group justify="center" gap="xs">
          <IconX size={32} stroke={1.5} className="text-red-6 dark:text-red-4" />
          <Text>File not accepted</Text>
        </Group>
      </Dropzone.Reject>
      <Dropzone.Idle>
        <Group justify="center" gap="xs">
          <IconPhoto size={32} stroke={1.5} />
          <Text c="dimmed">
            {dropLabel ?? `Drop image here, should not exceed ${formatByteLimit(maxSize)}`}
          </Text>
        </Group>
      </Dropzone.Idle>
    </Dropzone>
  );

  return (
    <Input.Wrapper {...props} error={props.error ?? error}>
      {showLoading ? (
        <Paper
          style={{ position: 'relative', marginTop: 5, width: '100%', height: 200 }}
          withBorder
        >
          <LoadingOverlay visible />
        </Paper>
      ) : !previewDisabled && image && renderPreview && !disabled ? (
        renderPreview({
          preview,
          url: image.objectUrl ?? image.url,
          replace: (file) => handleDrop([file]),
          remove: handleRemove,
        })
      ) : !previewDisabled && image ? (
        <div
          style={{ position: 'relative', width: '100%', marginTop: 5 }}
          className={cardCrop ? classes.cardCropWrapper : undefined}
        >
          {!disabled && (
            <Tooltip label="Remove image">
              <LegacyActionIcon
                size="sm"
                variant={aspectRatio || cardCrop ? 'filled' : 'light'}
                color="red"
                onClick={handleRemove}
                className="absolute right-1 top-1 z-[1]"
              >
                <IconTrash />
              </LegacyActionIcon>
            </Tooltip>
          )}

          {preview}
        </div>
      ) : emptyAction ? (
        <div
          className={clsx(
            'mt-[5px] overflow-hidden rounded border border-dashed bg-white dark:bg-dark-6',
            hasError ? 'mb-[5px] border-red-6' : 'border-gray-4 dark:border-dark-4'
          )}
        >
          {dropzone}
          <div className="flex justify-center px-2 pb-2">{emptyAction}</div>
        </div>
      ) : (
        dropzone
      )}
      {children}
    </Input.Wrapper>
  );
}

type SavedImage = { id: number; nsfwLevel?: number; userId?: number; user?: { id: number } };

function VotableRatingBadge({ image }: { image: SavedImage }) {
  const currentUser = useCurrentUser();
  // The modal writes the new rating to imageStore; read it back so the badge updates.
  const { nsfwLevel = 0 } = useImageStore(image);

  return (
    <UnstyledButton
      aria-label="Change rating"
      className="absolute left-2 top-2 z-10"
      onClick={() =>
        openSetBrowsingLevelModal({
          imageId: image.id,
          nsfwLevel: nsfwLevel as NsfwLevel,
          isOwner: isViewer(currentUser, image.userId) || isViewer(currentUser, image.user?.id),
        })
      }
    >
      <BrowsingLevelBadge browsingLevel={nsfwLevel} className="cursor-pointer" />
    </UnstyledButton>
  );
}
