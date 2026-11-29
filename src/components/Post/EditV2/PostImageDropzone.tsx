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
import { useMediaUpload } from '~/hooks/useMediaUpload';
import { IMAGE_MIME_TYPE, VIDEO_MIME_TYPE } from '~/shared/constants/mime-types';
import { addPostImageSchema } from '~/server/schema/post.schema';
import type { PostDetailEditable } from '~/server/services/post.service';
import {
  orchestratorMediaTransmitter,
  useExternalMetaStore,
  useOrchestratorUrlStore,
} from '~/store/post-image-transmitter.store';
import { copyGeneratedMediaOnServer } from '~/components/Post/EditV2/generated-media-server-copy';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { hideNotification, showNotification } from '@mantine/notifications';
import { downloadGeneratorImages } from '~/utils/generator-import';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { isDefined } from '~/utils/type-guards';
import { isPickSnapshot } from '~/utils/unreadable-pick';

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
  // Optional: the dropzone also renders where no flag provider wraps it.
  const features = useOptionalFeatureFlags();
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
    },
    onError: (_err, payload) => {
      // Release the dedupe slot so a retry (if ever wired up) isn't blocked.
      submittedUrlsRef.current.delete(payload.url);
    },
  });
  const addGeneratedMediaMutation = trpc.post.addGeneratedMedia.useMutation();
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
  const { files, canAdd, remaining, reserved, error, upload, progress, loading } = useMediaUpload<{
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
  /**
   * Settles once the files are queued for upload, or the post they need could not be made, or its
   * create will go unanswered (a newer create replaced it, or the dropzone unmounted).
   */
  function handleUpload(
    fileData: { file: File; meta?: Record<string, unknown>; generationWorkflowId?: string }[]
  ): Promise<unknown> {
    if (currentUser?.muted) return Promise.resolve();
    if (post) return upload(fileData);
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
              await upload(fileData, { postId: data.id });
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

  /**
   * Copies the generator outputs it can on the server (`post.addGeneratedMedia`) and returns the
   * rest, which take the browser path: everything while the flag is off, before a post exists or
   * for a muted user, items without a workflow and blob id, and any item the server sends back (flag turned off since page load, a video it cannot check,
   * a pod without the route). The page-load flag only saves a call; the server checks it per call.
   */
  async function copyOnServer<T extends { generationWorkflowId?: string; blobId?: string }>(
    items: T[]
  ): Promise<T[]> {
    if (!features?.generatorPostServerCopy || !post || currentUser?.muted) return items;
    const eligible = items.filter((item) => item.generationWorkflowId && item.blobId);
    if (!eligible.length) return items;
    const outcomes = await copyGeneratedMediaOnServer({
      items: eligible.map((item) => ({
        item,
        workflowId: item.generationWorkflowId as string,
        blobId: item.blobId as string,
      })),
      postId: post.id,
      firstIndex: images.length,
      add: (input) => addGeneratedMediaMutation.mutateAsync(input),
      status: (input) => queryUtils.post.generatedMediaStatus.fetch(input, { staleTime: 0 }),
    });
    const failed: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.status === 'added') {
        const data = outcome.image;
        setImages((images) => {
          const index = images.findIndex((x) => x.type === 'added' && x.data.id === data.id);
          if (index > -1) images[index] = { type: 'added', data: { ...data, index: data.index! } };
          else images.push({ type: 'added', data: { ...data, index: data.index! } });
          return images;
        });
      } else if (outcome.status === 'error') failed.push(outcome.message);
    }
    if (failed.length)
      showErrorNotification({
        title: `${failed.length} file${
          failed.length !== 1 ? 's' : ''
        } from the generator couldn't be added`,
        error: { message: [...new Set(failed)].join(' ') },
        autoClose: false,
      });
    const browser = new Set(
      outcomes.filter((o) => o.status === 'fallback').map((o) => o.item.item)
    );
    return items.filter((item) => !eligible.includes(item) || browser.has(item));
  }

  const handleDrop = (args: { file: File; meta?: Record<string, unknown> }[]) => {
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

    await whilePreparing(
      assets.map((asset) => ({
        url: getEdgeUrl(asset.url),
        type: asset.type === 'video' ? 'video' : 'image',
      })),
      async () => {
        const browserAssets = await copyOnServer(assets);
        if (!browserAssets.length) return;
        const goodFiles = await downloadGeneratorImages(browserAssets);
        if (goodFiles.length > 0) await handleUpload(goodFiles);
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

  const orchestratorTransferredMedia = useOrchestratorUrlStore((state) => state.data);
  // #region [orchestrator files]
  useEffect(() => {
    async function handleSrc() {
      if (!src) return;
      // getFiles empties the slot, so read the urls first.
      const sources = useOrchestratorUrlStore.getState().data[src] ?? [];
      let failedCount = 0;
      await whilePreparing(
        sources.map(({ url }) => ({ url })),
        async () => {
          const taken = useOrchestratorUrlStore.getState().getData(src) ?? [];
          const browserItems = await copyOnServer(taken);
          if (!browserItems.length) return;
          const result = await orchestratorMediaTransmitter.fetchFiles(browserItems);
          failedCount = result.failedCount;
          if (result.files.length) await handleUpload([...result.files]);
        }
      );
      if (failedCount)
        showErrorNotification({
          title: `${failedCount} file${
            failedCount !== 1 ? 's' : ''
          } from the generator didn't load`,
          error: { message: 'Add them with Import from Generator below.' },
          autoClose: false,
        });
    }
    handleSrc();
  }, [orchestratorTransferredMedia]); // eslint-disable-line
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
