import { Input, Text, useComputedColorScheme, useMantineTheme } from '@mantine/core';
import type { DropzoneProps, FileRejection } from '@mantine/dropzone';
import { Dropzone } from '@mantine/dropzone';
import { IconPhoto, IconUpload, IconX } from '@tabler/icons-react';
import dayjs from '~/shared/utils/dayjs';
import type { DragEvent } from 'react';
import { useState } from 'react';
import { UnreadablePickAlert } from '~/components/ImageUpload/UnreadablePickAlert';
import { useMediaUploadSettingsContext } from '~/components/MediaUploadSettings/MediaUploadSettingsProvider';
import { constants, isOrchestratorUrl } from '~/server/common/constants';
import { IMAGE_MIME_TYPE, MIME_TYPES, VIDEO_MIME_TYPE } from '~/shared/constants/mime-types';
import { mediaDropzoneData } from '~/store/post-image-transmitter.store';
import { describeMediaRejection } from '~/components/Image/ImageDropzone/media-rejection';
import { showErrorNotification } from '~/utils/notifications';
import { fetchBlob } from '~/utils/file-utils';
import { formatByteLimit } from '~/utils/number-helpers';
import { isAndroidDevice } from '~/utils/device-helpers';
import { markInMemory, reportUnreadablePick, splitUnreadablePicks } from '~/utils/unreadable-pick';
import type { GeneratedOutputRef } from '~/server/schema/post.schema';

export function MediaDropzone({
  label,
  description,
  accept = IMAGE_MIME_TYPE,
  onDrop,
  onReject,
  error,
  unreadablePicks = 0,
  pickLimit,
  ...dropzoneProps
}: Omit<DropzoneProps, 'children' | 'onDropCapture' | 'onDrop' | 'onReject'> & {
  label?: string;
  description?: React.ReactNode;
  accept?: string[];
  error?: Error;
  /** Called after the rejection message is shown. */
  onReject?: DropzoneProps['onReject'];
  onDrop: (
    args: { file: File; meta?: Record<string, unknown>; generatedOutput?: GeneratedOutputRef }[]
  ) => void;
  /** Dropped files the consumer could not read later on; offered the same fallback. */
  unreadablePicks?: number;
  /**
   * How many files of a pick the consumer can take. The rest are dropped before they are read, so
   * no in-memory copy is taken of a file the consumer would discard.
   */
  pickLimit?: number;
}) {
  // #region [state]
  const settings = useMediaUploadSettingsContext();
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');
  // How many files of the last pick could not be read.
  const [unreadableCount, setUnreadableCount] = useState(0);
  // Replaces image/* and video/* with .jpg, .png, .mp4, etc.
  // zips do not show up correctly without these extra 2 "zip" files, but we don't want to show them
  const fileExtensions = accept
    .filter((t) => t !== MIME_TYPES.xZipCompressed && t !== MIME_TYPES.xZipMultipart)
    .map((type) => type.replace(/.*\//, '.'));
  const allowsVideo = VIDEO_MIME_TYPE.some((a) => accept.includes(a));
  // #endregion

  // #region [handle drop]
  const handleDropCapture = async (e: DragEvent) => {
    const url = e.dataTransfer.getData('text/uri-list');
    const result = await mediaDropzoneData.getData(url);
    if (!result) return;
    const { file, data, generatedOutput } = result;
    // Built in memory from the url, so a failed read of it is not the picker's doing.
    onDrop([{ file: markInMemory(file), meta: data, generatedOutput }]);
  };
  // #endregion

  const maxVideoSize = settings?.maxSize
    ? Array.isArray(settings.maxSize)
      ? settings.maxSize.find((x) => x.type === 'video')?.maxSize ??
        constants.mediaUpload.maxVideoFileSize
      : settings.maxSize
    : constants.mediaUpload.maxVideoFileSize;

  const seconds = settings?.maxVideoDuration ?? constants.mediaUpload.maxVideoDurationSeconds;
  const durationLabel =
    seconds > 60
      ? dayjs.duration(seconds, 'seconds').format(`mm [minutes (${seconds} seconds)]`)
      : `${seconds} seconds`;

  function handleReject(rejections: FileRejection[]) {
    const message = describeMediaRejection(rejections, {
      extensions: fileExtensions,
      video: allowsVideo
        ? {
            maxSize: maxVideoSize,
            seconds,
            maxDimension: settings?.maxVideoDimensions ?? constants.mediaUpload.maxVideoDimension,
          }
        : undefined,
      maxSize: dropzoneProps.maxSize,
      maxFiles: dropzoneProps.maxFiles,
    });
    if (message)
      showErrorNotification({ title: "That file wasn't added", error: new Error(message) });
    onReject?.(rejections);
  }

  async function handleDrop(picked: File[]) {
    const files = pickLimit === undefined ? picked : picked.slice(0, Math.max(0, pickLimit));
    const { readable, unreadable } = await splitUnreadablePicks(files, {
      maxBytes: constants.mediaUpload.maxImageFileSize,
    });
    for (const { file } of unreadable) reportUnreadablePick(file, 'media');
    setUnreadableCount(unreadable.length);
    if (readable.length) onDrop(readable.map((file) => ({ file })));
  }

  // The Files chooser bypasses the dropzone's own limits: the alert refuses a file over `maxSize`,
  // and the count is applied here.
  function handleFallbackFiles(files: File[]) {
    const { maxFiles } = dropzoneProps;
    return handleDrop(maxFiles ? files.slice(0, maxFiles) : files);
  }

  // #region [render]
  return (
    <div className="flex w-full flex-col gap-1">
      <Dropzone
        {...dropzoneProps}
        onDrop={handleDrop}
        onReject={handleReject}
        onDropCapture={handleDropCapture}
        accept={accept}
        useFsAccessApi={!isAndroidDevice()}
      >
        <div className="flex flex-col items-center justify-center gap-2">
          <Dropzone.Accept>
            <IconUpload
              size={50}
              stroke={1.5}
              color={theme.colors[theme.primaryColor][colorScheme === 'dark' ? 4 : 6]}
            />
          </Dropzone.Accept>
          <Dropzone.Reject>
            <IconX
              size={50}
              stroke={1.5}
              color={theme.colors.red[colorScheme === 'dark' ? 4 : 6]}
            />
          </Dropzone.Reject>
          <Dropzone.Idle>
            <IconPhoto size={50} stroke={1.5} />
          </Dropzone.Idle>
          <div className="flex flex-col items-center gap-1">
            <Text size="xl" inline>
              {label ?? 'Drag images here or click to select files'}
            </Text>
            {description}
            <Text size="sm" c="dimmed" mt={7} inline>
              {settings?.maxItems
                ? `Attach up to ${settings?.maxItems} files`
                : 'Attach as many files as you like'}
            </Text>

            {/* <Text size="sm" c="dimmed" inline>
              {`Images cannot exceed ${formatByteLimit(maxSize)} `}
            </Text> */}
            {allowsVideo && (
              <Text size="sm" c="dimmed" align="center" inline>
                {`Videos cannot exceed ${formatByteLimit(
                  maxVideoSize
                )}, 4K resolution, or ${durationLabel} in duration`}
              </Text>
            )}
            {fileExtensions.length > 0 && (
              <Text size="sm" c="blue" inline className="pt-6">
                {`Accepted file types: ${fileExtensions.join(', ')}`}
              </Text>
            )}
          </div>
        </div>
      </Dropzone>
      {unreadableCount + unreadablePicks > 0 && (
        <UnreadablePickAlert
          accept={accept}
          count={unreadableCount + unreadablePicks}
          maxSize={dropzoneProps.maxSize}
          multiple
          disabled={dropzoneProps.disabled || dropzoneProps.loading}
          onFiles={handleFallbackFiles}
        />
      )}
      {error && <Input.Error>{typeof error === 'string' ? error : error.message}</Input.Error>}
    </div>
  );
  // #endregion
}
