import { Button, Progress, Text } from '@mantine/core';
import { useEffect, useRef, useState } from 'react';
import { IconPhotoPlus } from '@tabler/icons-react';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { MediaDropzone } from '~/components/Image/ImageDropzone/MediaDropzone';
import { getEdgeUrl } from '~/client-utils/edge-url';
import type { PreparingMedia } from '~/components/Post/EditV2/InFlightUploadTiles';
import { InFlightUploadTiles } from '~/components/Post/EditV2/InFlightUploadTiles';
import { usePostEditParams, usePostEditStore } from '~/components/Post/EditV2/PostEditProvider';
import { useShowCreatePostError } from '~/components/Post/showCreatePostError';
import ImageSelectModal from '~/components/Training/Form/ImageSelectModal';
import type { SelectedImage } from '~/components/Training/Form/ImageSelectModal';
import { UploadNotice } from '~/components/UploadNotice/UploadNotice';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useMediaUploadSettingsContext } from '~/components/MediaUploadSettings/MediaUploadSettingsProvider';
import type { MediaUploadFile } from '~/hooks/useMediaUpload';
import { useMediaUpload } from '~/hooks/useMediaUpload';
import { IMAGE_MIME_TYPE, VIDEO_MIME_TYPE } from '~/shared/constants/mime-types';
import { addPostImageSchema } from '~/server/schema/post.schema';
import type { GeneratedOutputRef } from '~/server/schema/post.schema';
import type { SongDetails } from '~/shared/form-graph/generation/audio/song-metadata';
import type { PostEditMediaDetail } from '~/components/Post/EditV2/PostEditProvider';
import { showErrorNotification } from '~/utils/notifications';
import type { PostDetailEditable } from '~/server/services/post.service';
import {
  orchestratorMediaTransmitter,
  splitGeneratedSongs,
  useExternalMetaStore,
  useGeneratorMediaReceiver,
  useOrchestratorUrlStore,
} from '~/store/post-image-transmitter.store';
import { hideNotification, showNotification } from '@mantine/notifications';
import { downloadGeneratorImages, notifyGeneratorImportFailures } from '~/utils/generator-import';
import { trpc } from '~/utils/trpc';
import { isDefined } from '~/utils/type-guards';
import { isPickSnapshot } from '~/utils/unreadable-pick';

type GeneratedSong = {
  meta?: Record<string, unknown>;
  generatedOutput: GeneratedOutputRef;
  audioMetadata?: SongDetails;
  /** Its position in what was handed over, so a mixed pick keeps its order. */
  position: number;
};
type HandedOverFile = MediaUploadFile & { position?: number };

/** A song's tile key until the server answers, since it has no upload key. */
const songKey = (output: GeneratedOutputRef) => `song:${output.blobId}`;

function songTile(song: GeneratedSong, index: number): PostEditMediaDetail {
  return {
    status: 'added',
    type: 'audio',
    name: song.audioMetadata?.title ?? 'Song',
    mimeType: 'audio/mpeg',
    url: songKey(song.generatedOutput),
    objectUrl: '',
    index,
    meta: undefined,
    metadata: { size: 0, duration: 0 },
    generatedOutput: song.generatedOutput,
  };
}

export function PostImageDropzone({
  showProgress = true,
  onCreatePost,
}: {
  showProgress?: boolean;
  onCreatePost?: (post: PostDetailEditable) => void | Promise<void>;
}) {
  // #region [state]
  const queryUtils = trpc.useUtils();
  const [post, images, setImages] = usePostEditStore((state) => [
    state.post,
    state.images,
    state.setImages,
  ]);
  const { maxItems } = useMediaUploadSettingsContext();
  const params = usePostEditParams();
  const currentUser = useCurrentUser();
  const showCreatePostError = useShowCreatePostError();
  const { src, modelVersionId, model3dId, storyline, continues, tag, collectionId } = params;
  // #endregion

  // #region [mutations]
  const createPostMutation = trpc.post.create.useMutation();
  const addImageMutation = trpc.post.addImage.useMutation({
    onSuccess: (data) => {
      setImages((images) => {
        const resolvingIndex = images.findIndex((x) => x.type === 'resolving');
        if (resolvingIndex > -1) images.splice(resolvingIndex, 1);
        const index = images.findIndex((x) => x.type === 'added' && x.data.id === data.id);
        if (index > -1) images[index] = { type: 'added', data: { ...data, index: data.index! } };
        else images.push({ type: 'added', data: { ...data, index: data.index! } });
        return images;
      });
      // An output added to an already-published post is posted now; publish never runs for it.
      queryUtils.orchestrator.getPostedOutputs.invalidate();
    },
    onError: (_err, payload) => {
      // Release the dedupe slot so a retry (if ever wired up) isn't blocked.
      submittedUrlsRef.current.delete(payload.url);
    },
  });
  const addSongMutation = trpc.post.addSong.useMutation({
    onSuccess: (data, payload) => {
      const key = songKey(payload.generatedOutput);
      // Only an add in flight blocks another: a song removed from the post can be added again.
      submittedUrlsRef.current.delete(key);
      setImages((images) => {
        const resolvingIndex = images.findIndex(
          (x) => x.type === 'resolving' && x.data.url === key
        );
        if (resolvingIndex > -1) images.splice(resolvingIndex, 1);
        if (!images.some((x) => x.type === 'added' && x.data.id === data.id))
          images.push({ type: 'added', data: { ...data, index: data.index! } });
        return images;
      });
      queryUtils.orchestrator.getPostedOutputs.invalidate();
    },
    onError: (error, payload) => {
      const key = songKey(payload.generatedOutput);
      submittedUrlsRef.current.delete(key);
      setImages((images) => {
        const index = images.findIndex((x) => x.type === 'resolving' && x.data.url === key);
        const tile = images[index];
        if (tile?.type === 'resolving') images[index] = { type: 'error', data: tile.data };
        return images;
      });
      showErrorNotification({ title: 'Could not add the song', error: new Error(error.message) });
    },
  });
  // #endregion

  // Dedupe by S3 key across this component's lifetime. Each pre-sign call
  // generates a unique key, so two mutations for the same key indicate a
  // duplicate submission that would otherwise create two image records.
  const submittedUrlsRef = useRef(new Set<string>());

  // #region [upload images]
  // Dropped files still backed by the device. Only their read failures are shown as unreadable
  // picks: an import, or an in-memory copy taken at the pick, fails only on its own content.
  const pickedFilesRef = useRef(new WeakSet<File>());
  const [unreadablePicks, setUnreadablePicks] = useState(0);
  const { files, canAdd, remaining, reserved, error, upload, reserveIndices, progress, loading } =
    useMediaUpload<{
      postId: number;
    }>({
      count: images.length,
      onUnreadable: (file) => {
        if (!pickedFilesRef.current.has(file)) return false;
        setUnreadablePicks((n) => n + 1);
        return true;
      },
      onComplete: (props, context) => {
        const { postId = context?.postId, modelVersionId } = params;
        if (!postId) throw new Error('missing post id');

        switch (props.status) {
          case 'added': {
            if (submittedUrlsRef.current.has(props.url)) {
              console.warn(`[upload] Skipping duplicate addImage for url=${props.url}`);
              return;
            }
            submittedUrlsRef.current.add(props.url);

            const externalDetailsUrl = useExternalMetaStore.getState().getUrl();
            const payload = addPostImageSchema.parse({
              ...props,
              postId,
              modelVersionId,
              width: props.metadata.width,
              height: props.metadata.height,
              hash: props.metadata.hash,
              generationWorkflowId: props.generationWorkflowId,
              generatedOutput: props.generatedOutput,
              externalDetailsUrl,
            });

            // Update state first, then fire the mutation. Keeping side-effects
            // out of the zustand updater ensures the mutation can't be double-
            // invoked if the updater is ever re-run.
            setImages((images) => [...images, { type: 'resolving', data: { ...props } }]);
            addImageMutation.mutate(payload);
            break;
          }
          case 'blocked':
            setImages((images) => [...images, { type: 'blocked', data: { ...props } }]);
            break;
          case 'error':
            setImages((images) => [...images, { type: 'error', data: { ...props } }]);
            break;
        }
      },
    });
  // #endregion

  // #region [preparing]
  const [preparing, setPreparing] = useState<{ id: number; items: PreparingMedia[] }[]>([]);
  const preparingIdRef = useRef(0);
  async function whilePreparing(items: PreparingMedia[], work: () => Promise<unknown>) {
    const id = preparingIdRef.current++;
    if (items.length) setPreparing((batches) => [...batches, { id, items }]);
    try {
      await work();
    } finally {
      setPreparing((batches) => batches.filter((batch) => batch.id !== id));
    }
  }
  // #endregion

  // #region [unanswered creates]
  // react-query runs a `mutate` call's own callbacks only for the latest call, and only while
  // mounted. A create those callbacks will never answer is settled here instead, so what waits on
  // it (preparing tiles, the import notification) does not wait forever.
  const unansweredCreatesRef = useRef(new Set<() => void>());
  useEffect(() => {
    const unanswered = unansweredCreatesRef.current;
    return () => {
      for (const settle of unanswered) settle();
    };
  }, []);
  // #endregion

  // #region [handlers]
  function addSongs(songs: GeneratedSong[], postId: number, firstIndex: number) {
    const fresh = songs.filter((song) => {
      const key = songKey(song.generatedOutput);
      if (submittedUrlsRef.current.has(key)) return false;
      submittedUrlsRef.current.add(key);
      return true;
    });
    if (!fresh.length) return;
    setImages((images) => [
      ...images,
      ...fresh.map((song) => ({
        type: 'resolving' as const,
        data: songTile(song, firstIndex + song.position),
      })),
    ]);
    for (const song of fresh) {
      addSongMutation.mutate({
        postId,
        index: firstIndex + song.position,
        generatedOutput: song.generatedOutput,
        meta: song.meta,
        metadata: song.audioMetadata,
        modelVersionId,
      });
    }
  }

  function addToPost(
    postId: number,
    fileData: HandedOverFile[],
    songs: GeneratedSong[],
    context?: { postId: number }
  ) {
    if (!songs.length) return upload(fileData, context);
    // The pick is cut at the post's room in its own order, songs and files alike.
    const kept = new Set(
      [...fileData, ...songs]
        .map((item) => item.position ?? 0)
        .sort((a, b) => a - b)
        .slice(0, remaining)
    );
    if (!kept.size) return Promise.resolve();
    const keptSongs = songs.filter((song) => kept.has(song.position));
    const keptFiles = fileData.filter((item) => kept.has(item.position ?? 0));
    const firstIndex = reserveIndices(Math.max(...kept) + 1);
    addSongs(keptSongs, postId, firstIndex);
    return upload(
      keptFiles.map((item) =>
        item.position === undefined ? item : { ...item, index: firstIndex + item.position }
      ),
      context
    );
  }

  /**
   * Settles once the files are queued for upload, or the post they need could not be made, or its
   * create will go unanswered (a newer create replaced it, or the dropzone unmounted).
   */
  function handleUpload(fileData: HandedOverFile[], songs: GeneratedSong[] = []): Promise<unknown> {
    if (currentUser?.muted) return Promise.resolve();
    if (post) return addToPost(post.id, fileData, songs);
    return new Promise<void>((resolve) => {
      const unanswered = unansweredCreatesRef.current;
      for (const superseded of unanswered) superseded();
      const settle = () => {
        unanswered.delete(settle);
        resolve();
      };
      unanswered.add(settle);
      createPostMutation.mutate(
        {
          modelVersionId,
          model3dId,
          storylineId: storyline,
          parentChapterId: continues,
          tag,
          collectionId,
        },
        {
          onSuccess: async (data) => {
            try {
              queryUtils.post.getEdit.setData({ id: data.id }, () => data);
              // Refresh the version's post list so re-entering the post step (e.g. via
              // the wizard's back/next) reuses this post instead of creating a new one.
              if (modelVersionId) {
                await queryUtils.modelVersion.getById.invalidate({
                  id: modelVersionId,
                  withFiles: true,
                });
              }
              await onCreatePost?.(data);
              await addToPost(data.id, fileData, songs, { postId: data.id });
            } finally {
              settle();
            }
          },
          onError(error) {
            showCreatePostError(error);
            settle();
          },
        }
      );
    });
  }

  const handleDrop = (args: MediaUploadFile[]) => {
    for (const { file } of args) if (!isPickSnapshot(file)) pickedFilesRef.current.add(file);
    setUnreadablePicks(0);
    handleUpload(args);
  };

  const handleImportFromGenerator = async (assets: SelectedImage[]) => {
    if (!assets.length) return;

    const importNotifId = `importing-generator-${Date.now()}`;
    showNotification({
      id: importNotifId,
      loading: true,
      autoClose: false,
      withCloseButton: false,
      message: `Importing ${assets.length} image${
        assets.length !== 1 ? 's' : ''
      } from generator...`,
    });

    const split = splitGeneratedSongs(assets);
    const songs: GeneratedSong[] = split.songs.map((song) => ({
      ...song,
      meta: song.meta ?? { prompt: song.label },
    }));
    const { media } = split;
    await whilePreparing(
      media.map((asset) => ({
        url: getEdgeUrl(asset.url),
        type: asset.type === 'video' ? 'video' : 'image',
      })),
      async () => {
        const { files: goodFiles, failedCount } = await downloadGeneratorImages(media);
        notifyGeneratorImportFailures(failedCount);
        const files = goodFiles.map((file) => ({
          ...file,
          position: media[file.position].position,
        }));
        if (files.length || songs.length) await handleUpload(files, songs);
      }
    );

    setTimeout(() => {
      hideNotification(importNotifId);
    }, 500);
  };

  const openGeneratorImportModal = () => {
    const existingUrls = images
      .filter((img) => img.type === 'added')
      .map((img) => img.data.url)
      .filter(isDefined);

    dialogStore.trigger({
      component: ImageSelectModal,
      props: {
        title: 'Import from Generator',
        selectSource: 'generation',
        onSelect: handleImportFromGenerator,
        importedUrls: existingUrls,
        videoAllowed: true,
      },
    });
  };
  // #endregion

  useGeneratorMediaReceiver();
  const orchestratorTransferredMedia = useOrchestratorUrlStore((state) => state.data);
  // #region [orchestrator files]
  useEffect(() => {
    async function handleSrc() {
      if (!src) return;
      // getFiles empties the slot, so read the urls first.
      const sources = useOrchestratorUrlStore.getState().data[src] ?? [];
      let failedCount = 0;
      await whilePreparing(
        sources.filter((source) => source.mediaType !== 'audio').map(({ url }) => ({ url })),
        async () => {
          const result = await orchestratorMediaTransmitter.getFiles(src);
          failedCount = result.failedCount;
          if (result.files.length || result.songs.length)
            await handleUpload(result.files, result.songs);
        }
      );
      notifyGeneratorImportFailures(failedCount, 'Add them with Import from Generator below.');
    }
    handleSrc();
    // `src` too: the generator fills the slot before it puts `src` in the query of an editor
    // that is already mounted, so the slot alone fires while `src` is still unset.
  }, [orchestratorTransferredMedia, src]); // eslint-disable-line
  // #endregion

  return (
    <div className="flex flex-col gap-1">
      <div className="w-full">
        <MediaDropzone
          onDrop={handleDrop}
          accept={[...IMAGE_MIME_TYPE, ...VIDEO_MIME_TYPE]}
          disabled={!canAdd}
          error={error}
          unreadablePicks={unreadablePicks}
          pickLimit={remaining}
          loading={createPostMutation.isPending || loading}
          className="rounded-lg"
        />
      </div>
      <Button
        variant="light"
        leftSection={<IconPhotoPlus size={16} />}
        onClick={openGeneratorImportModal}
        disabled={!canAdd}
        fullWidth
      >
        Import from Generator
      </Button>
      <Text size="sm" c={remaining === 0 ? 'orange' : 'dimmed'} ta="center" aria-live="polite">
        {images.length + reserved} / {maxItems} files
      </Text>
      {!!files.length && showProgress && <Progress value={progress} animated size="lg" />}
      <InFlightUploadTiles
        // The upload tiles carry upload progress, so they follow showProgress; preparing tiles do not.
        files={showProgress ? files : []}
        preparing={preparing.flatMap((batch) => batch.items)}
      />
      {!files.length && <UploadNotice />}
    </div>
  );
}
