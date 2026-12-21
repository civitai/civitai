import { useEffect, useRef, useState } from 'react';
import { useFileUploadContext } from '~/components/FileUpload/FileUploadProvider';
import { useMediaUploadSettingsContext } from '~/components/MediaUploadSettings/MediaUploadSettingsProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useS3Upload } from '~/hooks/useS3Upload';
import { UploadType } from '~/server/common/enums';
import { MEDIA_TYPE } from '~/shared/constants/mime-types';
import type { GeneratedOutputRef } from '~/server/schema/post.schema';
import type { SongDetails } from '~/shared/form-graph/generation/audio/song-metadata';
import type { PreprocessFileReturnType } from '~/utils/media-preprocessors';
import { preprocessFile } from '~/utils/media-preprocessors';
import { auditPostImageMeta } from '~/utils/metadata/audit';
import { showErrorNotification } from '~/utils/notifications';
import { formatByteLimit } from '~/utils/number-helpers';
import { isDefined } from '~/utils/type-guards';
import { isReadFailure, pickOriginal } from '~/utils/unreadable-pick';

// Max number of images uploading concurrently to S3. Tune here if we hit
// throttling from the bucket or want to let more through.
const MAX_CONCURRENT_UPLOADS = 2;

const UPLOADS_IN_PROGRESS_MESSAGE = 'Your files are still uploading. Leave anyway?';

// #region [types]
type ProcessingFile = PreprocessFileReturnType & {
  file: File;
  blockedFor?: string;
  meta?: Record<string, unknown>;
  generationWorkflowId?: string;
  generatedOutput?: GeneratedOutputRef;
};

type MediaUploadDataProps = PreprocessFileReturnType & {
  url: string;
  index: number;
  /** Set when the file came straight from the generator, so the server can look up provenance. */
  generationWorkflowId?: string;
  generatedOutput?: GeneratedOutputRef;
};

export type MediaUploadOnCompleteProps = {
  status: 'added' | 'blocked' | 'error';
  blockedFor?: string | null;
} & MediaUploadDataProps;

/** A file handed to `upload`. */
export type MediaUploadFile = {
  file: File;
  meta?: Record<string, unknown>;
  generationWorkflowId?: string;
  generatedOutput?: GeneratedOutputRef;
  /** The file is a generated song, posted as audio even in a video container. Needs the music flag. */
  mediaType?: 'audio';
  audioMetadata?: SongDetails;
};

export type UseMediaUploadProps<TContext> = {
  count: number;
  onComplete: (props: MediaUploadOnCompleteProps, context?: TContext) => void;
  /**
   * Called when a file could not be read while it was prepared. Returning true means the caller
   * shows it (as an unreadable pick), so no error notification is shown.
   */
  onUnreadable?: (file: File) => boolean;
};

// #endregion

export function useMediaUpload<TContext extends Record<string, unknown>>({
  count,
  onComplete,
  onUnreadable,
}: UseMediaUploadProps<TContext>) {
  const currentUser = useCurrentUser();
  const musicEnabled = !!useOptionalFeatureFlags()?.music;
  // #region [state]
  const [error, setError] = useState<Error>();
  const [loading, setLoading] = useState(false);
  const {
    files,
    uploadToS3: upload,
    resetFiles: reset,
    removeFile,
  } = useS3Upload({
    endpoint: '/api/v1/image-upload/multipart',
  });
  const fileUploadContext = useFileUploadContext();
  const uploadSettings = useMediaUploadSettingsContext();
  // Files accepted but not yet completed. count only includes a file once its upload completes,
  // so without this a slow upload lets later picks pass the limit.
  const [reserved, setReserved] = useState(0);
  const reservedRef = useRef(0);
  const adjustReserved = (delta: number) => {
    reservedRef.current = Math.max(0, reservedRef.current + delta);
    setReserved(reservedRef.current);
  };
  // How many more files can be added: a pick past this is cut short.
  const remaining = Math.max(0, uploadSettings.maxItems - count - reserved);
  const canAdd =
    remaining > 0 && !files.some((x) => x.status === 'uploading' || x.status === 'pending');
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onUnreadableRef = useRef(onUnreadable);
  onUnreadableRef.current = onUnreadable;

  // Concurrency pool shared across all processFiles() calls on this hook instance.
  type UploadJob = {
    processing: ProcessingFile;
    index: number;
    context?: TContext;
    aborted: boolean;
  };
  const activeWorkersRef = useRef(0);
  const jobQueueRef = useRef<UploadJob[]>([]);
  // `count` only includes a file once its upload completes, so a pick made while another is still
  // preparing or uploading would reuse its index.
  const lastIndexRef = useRef(0);

  // Warns before the page unloads while a pick is being prepared or uploaded, since an unload ends
  // it. Added and removed with the work itself, not in an effect: on /posts/create the pick runs on
  // after this hook's component has unmounted (see "after the dropzone unmounts" in the tests).
  const busyRef = useRef(0);
  const warnBeforeUnloadRef = useRef((event: BeforeUnloadEvent) => {
    event.preventDefault();
    return (event.returnValue = UPLOADS_IN_PROGRESS_MESSAGE);
  });
  function hold(n = 1) {
    if (n <= 0) return;
    if (busyRef.current === 0) window.addEventListener('beforeunload', warnBeforeUnloadRef.current);
    busyRef.current += n;
  }
  function release() {
    busyRef.current--;
    if (busyRef.current === 0)
      window.removeEventListener('beforeunload', warnBeforeUnloadRef.current);
  }

  async function runWorker() {
    try {
      while (jobQueueRef.current.length > 0) {
        const job = jobQueueRef.current.shift()!;
        if (job.aborted) {
          URL.revokeObjectURL(job.processing.objectUrl);
          adjustReserved(-1);
          release();
          continue;
        }
        const onComplete = onCompleteRef.current;
        const { file, ...data } = job.processing;
        try {
          const { key, url } = await upload(file, UploadType.Image);
          if (!url) throw new Error('Failed to upload image');
          onComplete({ status: 'added', ...data, url: key, index: job.index }, job.context);
          // An added file is shown from its uploaded url, so its local preview is no longer needed,
          // and releasing it lets the browser free an in-memory copy taken at the pick.
          URL.revokeObjectURL(data.objectUrl);
        } catch (e) {
          console.error(e);
          // A throw here would end this worker and strand the jobs behind it, unuploaded.
          try {
            onComplete(
              { status: 'error', ...data, url: data.objectUrl, index: job.index },
              job.context
            );
          } catch (e) {
            console.error(e);
          }
        } finally {
          adjustReserved(-1);
          release();
        }
      }
    } finally {
      activeWorkersRef.current--;
    }
  }

  /** Returns how many jobs it took on; each releases its own reservation when it ends. */
  function enqueueJobs(jobs: UploadJob[]) {
    if (!jobs.length) return 0;

    // Dedupe against anything currently queued or already uploading.
    // Guards against accidental double-enqueue (rapid re-drops, effect re-fires,
    // consumer bugs) that would otherwise result in the same File being uploaded
    // twice and creating duplicate image records on the server. Keyed on the picked
    // File: each drop of it is handed on as a new in-memory copy taken at the pick.
    const inFlight = new Set<File>();
    for (const queued of jobQueueRef.current) inFlight.add(pickOriginal(queued.processing.file));
    if (fileUploadContext) {
      const [existing] = fileUploadContext;
      for (const tracked of existing) {
        if (tracked.status === 'pending' || tracked.status === 'uploading') {
          inFlight.add(pickOriginal(tracked.file));
        }
      }
    }
    const uniqueJobs = jobs.filter((j) => !inFlight.has(pickOriginal(j.processing.file)));
    for (const job of jobs)
      if (!uniqueJobs.includes(job)) URL.revokeObjectURL(job.processing.objectUrl);
    if (!uniqueJobs.length) return 0;

    // Pre-register pending entries so the UI reflects queued items.
    if (fileUploadContext) {
      const [, setFiles] = fileUploadContext;
      setFiles((prev) => {
        const existing = new Set(prev.map((x) => x.file));
        const additions = uniqueJobs
          .filter((job) => !existing.has(job.processing.file))
          .map((job) => ({
            file: job.processing.file,
            progress: 0,
            uploaded: 0,
            size: job.processing.file.size,
            speed: 0,
            timeRemaining: 0,
            status: 'pending' as const,
            abort: () => {
              job.aborted = true;
              // Drop the tracked pending entry so canAdd frees up and the UI
              // doesn't show a phantom "pending" row for a file we'll never upload.
              setFiles((cur) => cur.filter((x) => x.file !== job.processing.file));
            },
            name: job.processing.file.name,
            url: '',
          }));
        return additions.length ? [...prev, ...additions] : prev;
      });
    }

    hold(uniqueJobs.length);
    jobQueueRef.current.push(...uniqueJobs);
    while (activeWorkersRef.current < MAX_CONCURRENT_UPLOADS && jobQueueRef.current.length > 0) {
      activeWorkersRef.current++;
      runWorker().catch((e) => {
        // Safety net — runWorker has a finally for bookkeeping, but if something
        // truly unexpected escapes, we must not swallow it silently.
        console.error('runWorker unexpectedly threw', e);
      });
    }
    return uniqueJobs.length;
  }
  // #endregion

  // #region [file processor]
  async function processFiles(data: MediaUploadFile[], context?: TContext) {
    setLoading(true);
    hold();
    let reservedHere = 0;
    let handedToJobs = 0;
    try {
      const start = Math.max(count, lastIndexRef.current) + 1;
      const { maxSize } = uploadSettings;
      // check for files that exceed the max size
      if (maxSize) {
        for (const { file } of data) {
          const mediaType = MEDIA_TYPE[file.type];
          const _maxSize = Array.isArray(maxSize)
            ? maxSize.find((x) => x.type === mediaType)?.maxSize
            : maxSize;

          if (_maxSize && file.size > _maxSize)
            throw new Error(
              `${mediaType} files should not exceed ${formatByteLimit(_maxSize)}`.trim()
            );
        }
      }

      // remove extra files that would exceed the max
      const sliced = data.slice(
        0,
        Math.max(0, uploadSettings.maxItems - count - reservedRef.current)
      );
      if (sliced.length) lastIndexRef.current = start + sliced.length - 1;
      reservedHere = sliced.length;
      adjustReserved(reservedHere);

      // process media metadata
      const mapped = (
        await Promise.all(
          sliced.map(
            async ({
              file,
              meta: fileMeta,
              generationWorkflowId,
              generatedOutput,
              mediaType,
              audioMetadata,
            }) => {
              const asAudio = musicEnabled && mediaType === 'audio';
              let data: PreprocessFileReturnType | null;
              try {
                data = await preprocessFile(file, {
                  allowAnimatedWebP: currentUser?.isModerator,
                  asAudio,
                });
              } catch (e: any) {
                data = null;
                if (isReadFailure(e) && onUnreadableRef.current?.(file)) return null;
                showErrorNotification({
                  title: `Error: ${file.name}`,
                  error: e instanceof Error ? e : { message: e },
                  autoClose: 6000,
                });
              }
              if (!data) return null;
              if (data.type === 'audio' && !asAudio) {
                URL.revokeObjectURL(data.objectUrl);
                showErrorNotification({
                  title: `Error: ${file.name}`,
                  error: new Error('Audio uploads are not supported yet.'),
                  autoClose: 6000,
                });
                return null;
              }
              // A generated video's file carries the worker's ComfyUI graph, whose Model path and
              // engine would override the generator's meta and fail the on-site check. The
              // generator's meta drops empty arrays, so a job with no resources (e.g. an
              // interpolated video) has no civitaiResources: the workflow id marks it as generated.
              const isOnSiteVideo =
                data.type === 'video' && (!!fileMeta?.civitaiResources || !!generationWorkflowId);
              const embeddedMeta = isOnSiteVideo ? undefined : data.meta;
              // Merge civitaiResources arrays by modelVersionId instead of overwriting
              const mergedCivitaiResources = (() => {
                const fileResources = fileMeta?.civitaiResources as
                  | { modelVersionId: number }[]
                  | undefined;
                const exifResources = embeddedMeta?.civitaiResources as
                  | { modelVersionId: number }[]
                  | undefined;
                if (!fileResources?.length) return exifResources;
                if (!exifResources?.length) return fileResources;
                const merged = [...fileResources];
                for (const resource of exifResources) {
                  if (!merged.some((r) => r.modelVersionId === resource.modelVersionId)) {
                    merged.push(resource);
                  }
                }
                return merged;
              })();
              // Cast: TS cannot pair each union member's `type` with its own `metadata` through the spread.
              const processing = {
                ...data,
                generationWorkflowId,
                generatedOutput,
                meta: {
                  ...fileMeta,
                  ...embeddedMeta,
                  ...(mergedCivitaiResources ? { civitaiResources: mergedCivitaiResources } : {}),
                },
                file,
              } as ProcessingFile;
              if (processing.type === 'audio' && audioMetadata)
                processing.metadata = { ...processing.metadata, ...audioMetadata };
              const meta = embeddedMeta;

              if (meta) {
                const audit = auditPostImageMeta(meta, false);
                if (audit.blockedFor.length) processing.blockedFor = audit.blockedFor.join(',');
              }

              // An oversized image comfy graph was already dropped by preprocessImage.
              if (data.type === 'video') {
                const { metadata } = data;
                if (metadata.duration && metadata.duration > uploadSettings.maxVideoDuration)
                  throw new Error(
                    `Video duration cannot be longer than ${uploadSettings.maxVideoDuration} seconds. Please trim your video and try again.`
                  );
                if (
                  metadata.width > uploadSettings.maxVideoDimensions ||
                  metadata.height > uploadSettings.maxVideoDimensions
                )
                  throw new Error(
                    `Videos cannot be larger than ${uploadSettings.maxVideoDimensions}px from either side. Please resize your image or video and try again.`
                  );
              }
              return processing;
            }
          )
        )
      ).filter(isDefined);

      setError(undefined);

      // begin uploads
      const jobs: UploadJob[] = [];
      for (const [i, processing] of mapped.entries()) {
        const index = start + i;
        if (!!processing.blockedFor) {
          const { file, ...data } = processing;
          onCompleteRef.current?.(
            {
              status: 'blocked',
              ...data,
              url: data.objectUrl,
              index,
            },
            context
          );
        } else {
          jobs.push({ processing, index, context, aborted: false });
        }
      }
      handedToJobs = enqueueJobs(jobs);
    } catch (error: any) {
      setError(error);
    } finally {
      adjustReserved(handedToJobs - reservedHere);
      release();
    }
    setLoading(false);
  }
  // #endregion

  // #region [progress]
  const progress = files.reduce((acc, value) => (acc += value.progress), 0) / files.length;
  const timeoutRef = useRef<NodeJS.Timeout>();
  useEffect(() => {
    if (!files.length) return;
    if (files.every((file) => file.progress === 100)) {
      timeoutRef.current = setTimeout(() => {
        for (const file of files) {
          removeFile(file.file);
        }
      }, 3000);
    } else clearTimeout(timeoutRef.current);
  }, [files]); // eslint-disable-line
  // #endregion

  return {
    canAdd,
    remaining,
    reserved,
    upload: processFiles,
    error,
    files,
    progress,
    reset,
    removeFile,
    loading,
  };
}
