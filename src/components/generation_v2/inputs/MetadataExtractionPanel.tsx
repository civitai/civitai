/**
 * MetadataExtractionPanel
 *
 * Self-contained component for the img2meta workflow.
 * Includes a dropzone, metadata extraction, JSON display, and resource resolution.
 * Writes extraction results to the metadata-extraction store so FormFooter
 * can render remix/workflow action buttons.
 */

import { CIVITAI_MEDIA_ID_MIME, getMediaDragData } from '~/components/EdgeMedia/media-drag-data';
import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { blobExtension, getBase64 } from '~/utils/file-utils';
import {
  ActionIcon,
  Button,
  Card,
  Checkbox,
  CloseButton,
  Code,
  CopyButton,
  Group,
  Loader,
  Stack,
  Text,
  ThemeIcon,
  useMantineTheme,
} from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { Dropzone } from '@mantine/dropzone';
import {
  IconCheck,
  IconCopy,
  IconFileSearch,
  IconPhoto,
  IconPlus,
  IconUpload,
  IconX,
} from '@tabler/icons-react';

import { IMAGE_MIME_TYPE, VIDEO_MIME_TYPE } from '~/shared/constants/mime-types';
import type { ImageMetaProps } from '~/server/schema/image.schema';
import { useMetadataExtractionStore } from '~/store/metadata-extraction.store';
import { ExifParser, VideoMetadataParser } from '~/utils/metadata';
import { detectVideoContainer } from '~/utils/metadata/video-metadata';
import { trpc } from '~/utils/trpc';
import { GenerationDataSignIn } from '~/components/Image/DetailV2/GenerationDataSignIn';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { generationDataSignInRequired } from '~/shared/utils/generation-data-access';
import { isAndroidDevice } from '~/utils/device-helpers';
import { EdgeVideo } from '~/components/EdgeMedia/EdgeVideo';
import { getEcosystem } from '~/shared/constants/basemodel.constants';
import { generationGraphStore, generationGraphPanel } from '~/store/generation-graph.store';
import { ResourceItemContent } from './ResourceItemContent';
import { ResidencyBatchProvider } from '~/components/ResourceLoad/ResourceResidency';

const MAX_MEDIA_MB = 50;
const MAX_MEDIA_BYTES = MAX_MEDIA_MB * 1024 ** 2;

/** Try to extract a media URL from a drop event (e.g. dragging on-site media). */
function getDroppedMediaUrl(event: React.DragEvent): string | undefined {
  // Prefer uri-list, fall back to plain text
  const uri =
    event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain');
  if (!uri) return undefined;
  try {
    const url = new URL(uri);
    // Only allow http(s) URLs
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

async function fetchDroppedMedia(url: string, signal: AbortSignal): Promise<Blob> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Failed to fetch media: ${res.status}`);

  const sizeError = `Media must be ${MAX_MEDIA_MB} MB or smaller.`;
  if (Number(res.headers.get('content-length')) > MAX_MEDIA_BYTES) {
    await res.body?.cancel();
    throw new Error(sizeError);
  }

  // Content-Length can be missing or describe the compressed transfer.
  let received = 0;
  const chunks: BlobPart[] = [];
  const reader = res.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > MAX_MEDIA_BYTES) {
          await reader.cancel();
          throw new Error(sizeError);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  return new Blob(chunks, { type: res.headers.get('content-type') ?? '' });
}

async function identifyLocalMedia(blob: Blob) {
  const hasVideoType = blob.type.startsWith('video/');
  const container = hasVideoType ? undefined : await detectVideoContainer(blob);
  const file =
    blob instanceof File
      ? blob
      : new File([blob], `media.${container ?? blobExtension(blob, 'png')}`, {
          type: container ? `video/${container}` : blob.type,
        });
  return { file, isVideo: hasVideoType || !!container };
}

export function MetadataExtractionPanel() {
  const theme = useMantineTheme();
  const currentUser = useCurrentUser();
  const features = useOptionalFeatureFlags();
  const [localMedia, setLocalMedia] = useState<{ file: File; isVideo: boolean }>();
  const [isFetchingUrl, setIsFetchingUrl] = useState(false);
  const [dropError, setDropError] = useState<string>();
  const activeDrop = useRef<AbortController | null>(null);
  // When an on-site media is dropped, we extract its DB id and type to fetch metadata server-side
  const [droppedMedia, setDroppedMedia] = useState<{ id: number; type: 'image' | 'video' }>();
  // Selected resource IDs for multi-resource "Use selected" flow
  const [selectedResourceIds, setSelectedResourceIds] = useState<Set<number>>(new Set());

  const store = useMetadataExtractionStore();
  const file = localMedia?.file;
  const isLocalVideo = localMedia?.isVideo ?? false;

  useEffect(() => () => activeDrop.current?.abort(), []);

  const handleClear = useCallback(() => {
    activeDrop.current?.abort();
    setDropError(undefined);
    setIsFetchingUrl(false);
    setLocalMedia(undefined);
    setDroppedMedia(undefined);
    setSelectedResourceIds(new Set());
    store.clear();
  }, [store]);

  async function handleDrop(
    source: File | string,
    mediaInfo?: ReturnType<typeof getMediaDragData>
  ) {
    handleClear();
    const controller = new AbortController();
    activeDrop.current = controller;
    const { signal } = controller;
    setIsFetchingUrl(typeof source === 'string');
    try {
      if (typeof source === 'string' && mediaInfo) {
        setDroppedMedia(mediaInfo);
        store.setIsVideo(mediaInfo.type === 'video');
        const preview =
          mediaInfo.type === 'video'
            ? source
            : await getBase64(await fetchDroppedMedia(source, signal));
        if (!signal.aborted) store.setFileUrl(preview);
      } else {
        const blob = typeof source === 'string' ? await fetchDroppedMedia(source, signal) : source;
        const media = await identifyLocalMedia(blob);
        if (signal.aborted) return;
        setLocalMedia(media);
        store.setIsVideo(media.isVideo);
      }
    } catch (error) {
      if (!signal.aborted)
        setDropError(error instanceof Error ? error.message : 'Failed to load media.');
    } finally {
      if (!signal.aborted) setIsFetchingUrl(false);
    }
  }

  function handleUrlDrop(event: React.DragEvent) {
    if (event.dataTransfer.files.length > 0) return;
    const url = getDroppedMediaUrl(event);
    if (!url) return;
    event.preventDefault();
    event.stopPropagation();
    void handleDrop(url, getMediaDragData(event.dataTransfer));
  }

  /** Add one or more resources to the generation form */
  const handleAddResources = useCallback((resources: typeof store.resolvedResources) => {
    if (resources.length === 0) return;
    const checkpoint = resources.find((r) => r.model.type === 'Checkpoint') ?? resources[0];
    generationGraphStore.setData({
      params: { ecosystem: getEcosystem(checkpoint.baseModel)?.key },
      resources,
      runType: 'run',
    });
    generationGraphPanel.open();
  }, []);

  // Images use a persistent data URL for img2img. Videos use a revocable object URL for preview.
  useEffect(() => {
    if (droppedMedia) return;
    if (!file) {
      store.setFileUrl(undefined);
      return;
    }
    let cancelled = false;
    let objectUrl: string | undefined;
    if (isLocalVideo) {
      objectUrl = URL.createObjectURL(file);
      store.setFileUrl(objectUrl);
    } else {
      const reader = new FileReader();
      reader.onload = () => {
        if (!cancelled) store.setFileUrl(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, isLocalVideo]);

  // Extract metadata when a local file changes.
  useEffect(() => {
    if (droppedMedia) return; // Server path handles metadata
    if (!file) {
      store.setMetadata(undefined);
      return;
    }
    let cancelled = false;
    store.setIsExtracting(true);

    (async () => {
      try {
        const parser = isLocalVideo ? await VideoMetadataParser(file) : await ExifParser(file);
        const { extra } = parser.parse() ?? {};
        const meta = { ...(await parser.getMetadata()), ...extra };
        delete meta.extra;
        if (!cancelled) store.setMetadata(meta);
      } catch (e) {
        console.error('Metadata extraction failed:', e);
        if (!cancelled) store.setMetadata(undefined);
      } finally {
        if (!cancelled) store.setIsExtracting(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, isLocalVideo]);

  // --- Server-side path: fetch generation data by media ID (on-site drops) ---
  // With `generationDataRequiresLogin` on, a signed-out viewer is shown a sign-in prompt instead of
  // a request the server would refuse.
  const mediaSignInRequired =
    !!droppedMedia && generationDataSignInRequired({ signedIn: !!currentUser, features });
  const { data: serverData, isFetching: isFetchingServerData } =
    trpc.generation.getGenerationData.useQuery(
      {
        type: droppedMedia?.type as 'image' | 'video',
        id: droppedMedia?.id as number,
        withPreview: true,
      },
      { enabled: !!droppedMedia && !mediaSignInRequired, staleTime: 5 * 60 * 1000 }
    );

  // Sync server generation data into the store
  useEffect(() => {
    if (!serverData) return;
    const params = serverData.params as Record<string, unknown> | undefined;
    if (params && Object.keys(params).length > 0) {
      store.setMetadata(params as ImageMetaProps);
    }
    store.setResolved(serverData.resources, params ?? {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverData, droppedMedia]);

  // --- Client-side path: resolve extracted metadata via resolveImageMeta (external/local drops) ---
  const hasMetadataForQuery = !!store.metadata && Object.keys(store.metadata).length > 0;

  // Strip large fields (e.g. ComfyUI workflow graph) that aren't used server-side
  // but can blow past the HTTP header size limit for GET requests (431 error)
  const queryMetadata = useMemo(() => {
    if (!store.metadata) return {};
    const { ...metadata } = store.metadata;
    delete metadata.comfy;
    return metadata;
  }, [store.metadata]);

  const { data: resolved, isFetching } = trpc.generation.resolveImageMeta.useQuery(
    { metadata: queryMetadata },
    // Only run extracted-metadata resolution when we don't have a server-side media ID
    { enabled: hasMetadataForQuery && !droppedMedia, staleTime: 5 * 60 * 1000 }
  );

  // Sync loading state to the store for FormFooter.
  const isResolving = droppedMedia ? isFetchingServerData : isFetching;
  useEffect(() => {
    store.setIsResolving(isResolving);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isResolving]);

  useEffect(() => {
    // Only apply resolveImageMeta results when not using the server path
    if (droppedMedia) return;
    if (resolved) {
      store.setResolved(resolved.resources, resolved.params);
    } else {
      store.setResolved([], {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolved, droppedMedia]);

  const hasMetadata = hasMetadataForQuery;

  const meta = store.metadata;
  const prompt = meta?.prompt;
  const negativePrompt = meta?.negativePrompt;

  return (
    <Stack gap="sm">
      {/* Dropzone — always rendered so users can drop new media even when a file is loaded */}
      <div
        onDrop={handleUrlDrop}
        onDragOver={(e) => {
          // Allow drop so the event fires for URL-based drags
          if (
            e.dataTransfer.types.includes(CIVITAI_MEDIA_ID_MIME) ||
            e.dataTransfer.types.includes('text/uri-list') ||
            e.dataTransfer.types.includes('text/plain')
          ) {
            e.preventDefault();
          }
        }}
      >
        <Dropzone
          onDrop={([file]) => file && handleDrop(file)}
          accept={[...IMAGE_MIME_TYPE, ...VIDEO_MIME_TYPE]}
          maxFiles={1}
          maxSize={MAX_MEDIA_BYTES}
          useFsAccessApi={!isAndroidDevice()}
        >
          {store.fileUrl ? (
            <div className="relative">
              {droppedMedia?.type === 'video' ? (
                <EdgeVideo
                  src={store.fileUrl}
                  controls
                  disableWebm
                  disablePoster
                  options={{ anim: true }}
                  style={{ maxHeight: 200 }}
                  wrapperProps={{ className: 'w-full rounded-md overflow-hidden' }}
                />
              ) : isLocalVideo ? (
                <video
                  src={store.fileUrl}
                  controls
                  className="max-h-[200px] w-full rounded-md object-contain"
                />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={store.fileUrl}
                  alt="Dropped image"
                  className="max-h-[200px] w-full rounded-md object-contain"
                />
              )}
              <CloseButton
                className="absolute right-1 top-1 z-10"
                size="sm"
                variant="filled"
                color="dark"
                onClick={(e: any) => {
                  e.stopPropagation();
                  handleClear();
                }}
              />
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 py-8">
              <Dropzone.Accept>
                <IconUpload size={40} stroke={1.5} color={theme.colors[theme.primaryColor][6]} />
              </Dropzone.Accept>
              <Dropzone.Reject>
                <IconX size={40} stroke={1.5} color={theme.colors.red[6]} />
              </Dropzone.Reject>
              <Dropzone.Idle>
                {isFetchingUrl ? <Loader size={40} /> : <IconPhoto size={40} stroke={1.5} />}
              </Dropzone.Idle>
              <div>
                <Text size="sm" align="center">
                  {isFetchingUrl
                    ? 'Loading media...'
                    : 'Drop an image or video here or click to select'}
                </Text>
                <Text size="xs" c="dimmed" align="center" mt={4}>
                  Extract generation parameters from AI-generated images or videos
                </Text>
              </div>
            </div>
          )}
        </Dropzone>
      </div>

      {dropError && (
        <Text role="alert" size="sm" c="red">
          {dropError}
        </Text>
      )}

      {/* Loading state */}
      {(store.isExtracting || (droppedMedia && isFetchingServerData)) && (
        <div className="flex items-center gap-2 py-2">
          <Loader size="sm" />
          <Text c="dimmed" size="sm">
            {droppedMedia ? 'Loading generation data...' : 'Extracting metadata...'}
          </Text>
        </div>
      )}

      {mediaSignInRequired && (
        <Card withBorder p="md">
          <GenerationDataSignIn />
        </Card>
      )}

      {/* No metadata found */}
      {(file || droppedMedia) &&
        !mediaSignInRequired &&
        !store.isExtracting &&
        !isResolving &&
        !hasMetadata && (
          <Card withBorder p="md">
            <div className="flex items-center gap-2">
              <ThemeIcon variant="light" color="gray" size="lg">
                <IconFileSearch size={18} />
              </ThemeIcon>
              <Text c="dimmed" size="sm">
                No generation metadata found in this image or video.
              </Text>
            </div>
          </Card>
        )}

      {/* Metadata display */}
      {hasMetadata && (
        <>
          {/* Resolved resources — only show for the client-side extraction path */}
          {!droppedMedia && isFetching && (
            <div className="flex items-center gap-2 py-2">
              <Loader size="sm" />
              <Text c="dimmed" size="sm">
                Resolving resources...
              </Text>
            </div>
          )}
          {store.resolvedResources.length > 0 && (
            <Card withBorder p="sm">
              <Card.Section withBorder>
                <Group justify="space-between" className="px-3 py-2">
                  <Text fw={500} size="sm">
                    Resources ({store.resolvedResources.length})
                  </Text>
                  {store.resolvedResources.length > 1 && (
                    <Button
                      size="compact-xs"
                      variant="light"
                      leftSection={<IconPlus size={14} />}
                      disabled={selectedResourceIds.size === 0}
                      onClick={() => {
                        const selected = store.resolvedResources.filter((r) =>
                          selectedResourceIds.has(r.id)
                        );
                        handleAddResources(selected);
                      }}
                    >
                      Use selected
                    </Button>
                  )}
                </Group>
              </Card.Section>
              <Card.Section>
                <div className="p-3">
                  <ResidencyBatchProvider
                    modelVersionIds={store.resolvedResources.map((r) => r.id)}
                  >
                    <Stack gap="xs">
                      {store.resolvedResources.map((resource) => (
                        <Group key={resource.id} gap="xs" wrap="nowrap" align="start">
                          {store.resolvedResources.length > 1 && (
                            <Checkbox
                              size="xs"
                              className="mt-1.5"
                              checked={selectedResourceIds.has(resource.id)}
                              onChange={(e) => {
                                const checked = e.currentTarget.checked;
                                setSelectedResourceIds((prev) => {
                                  const next = new Set(prev);
                                  if (checked) next.add(resource.id);
                                  else next.delete(resource.id);
                                  return next;
                                });
                              }}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <ResourceItemContent
                              resource={resource}
                              actions={
                                <Tooltip label="Add to generation">
                                  <ActionIcon
                                    size="md"
                                    variant="subtle"
                                    onClick={() => handleAddResources([resource])}
                                  >
                                    <IconPlus size={14} />
                                  </ActionIcon>
                                </Tooltip>
                              }
                            />
                          </div>
                        </Group>
                      ))}
                    </Stack>
                  </ResidencyBatchProvider>
                </div>
              </Card.Section>
            </Card>
          )}

          {prompt && (
            <Card withBorder p="sm">
              <Card.Section withBorder>
                <div className="flex items-center justify-between px-3 py-2">
                  <Text fw={500} size="sm">
                    Prompt
                  </Text>
                  <CopyButton value={prompt}>
                    {({ copied, copy }) => (
                      <Tooltip label={copied ? 'Copied' : 'Copy'} withArrow>
                        <ActionIcon
                          variant="subtle"
                          color={copied ? 'teal' : 'gray'}
                          size="sm"
                          onClick={copy}
                        >
                          {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </CopyButton>
                </div>
              </Card.Section>
              <Card.Section>
                <div className="p-3">
                  <Text size="xs" style={{ whiteSpace: 'pre-wrap' }}>
                    {prompt}
                  </Text>
                </div>
              </Card.Section>
            </Card>
          )}
          {negativePrompt && (
            <Card withBorder p="sm">
              <Card.Section withBorder>
                <div className="flex items-center justify-between px-3 py-2">
                  <Text fw={500} size="sm">
                    Negative Prompt
                  </Text>
                  <CopyButton value={negativePrompt}>
                    {({ copied, copy }) => (
                      <Tooltip label={copied ? 'Copied' : 'Copy'} withArrow>
                        <ActionIcon
                          variant="subtle"
                          color={copied ? 'teal' : 'gray'}
                          size="sm"
                          onClick={copy}
                        >
                          {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </CopyButton>
                </div>
              </Card.Section>
              <Card.Section>
                <div className="p-3">
                  <Text size="xs" style={{ whiteSpace: 'pre-wrap' }}>
                    {negativePrompt}
                  </Text>
                </div>
              </Card.Section>
            </Card>
          )}

          {/* Raw metadata JSON */}
          <Card withBorder p="sm">
            <Card.Section withBorder>
              <div className="px-3 py-2">
                <Text fw={500} size="sm">
                  Extracted Metadata
                </Text>
              </div>
            </Card.Section>
            <Card.Section>
              <div className="p-3">
                <Code block className="max-h-[300px] overflow-auto text-xs">
                  {JSON.stringify(store.metadata, null, 2)}
                </Code>
              </div>
            </Card.Section>
          </Card>
        </>
      )}
    </Stack>
  );
}
