import clsx from 'clsx';
import type { DragEvent } from 'react';

import { EdgeMedia2 } from '~/components/EdgeMedia/EdgeMedia';
import type { StepData, VideoBlob } from '~/shared/orchestrator/workflow-data';
import { mediaDropzoneData } from '~/store/post-image-transmitter.store';
import { sourceMetadataStore } from '~/store/source-metadata.store';

import { getStepMeta } from './GenerationForm/generation.utils';

export function GeneratedVideoOutput({
  image,
  step,
  isLightbox,
  isActiveSlide,
  onClick,
  onLoaded,
  loaded,
}: {
  image: VideoBlob;
  step: StepData;
  isLightbox?: boolean;
  isActiveSlide?: boolean;
  onClick?: () => void;
  onLoaded?: () => void;
  loaded?: boolean;
}) {
  function handleDragVideo(e: DragEvent<HTMLVideoElement>) {
    const url = image.url;
    mediaDropzoneData.setData(url, getStepMeta(step) ?? {}, {
      workflowId: image.workflowId,
      blobId: image.id,
    });
    sourceMetadataStore.setGenerationSource(image);
    e.dataTransfer.setData('text/uri-list', url);
  }

  return (
    <EdgeMedia2
      src={image.url}
      type="video"
      alt=""
      className={clsx(
        'max-h-full min-h-0 w-auto max-w-full',
        !isLightbox && 'cursor-pointer',
        isLightbox && 'transition-opacity duration-200',
        isLightbox && !loaded && 'opacity-0'
      )}
      onClick={onClick}
      onMouseDown={(e) => {
        if (e.button === 1) window.open(image.url, '_blank');
      }}
      wrapperProps={{
        onClick,
        onMouseDown: (e) => {
          if (e.button === 1) window.open(image.url, '_blank');
        },
      }}
      muted={!isLightbox || !isActiveSlide}
      controls={isLightbox && isActiveSlide}
      disableWebm
      disablePoster
      videoProps={{
        onDragStart: handleDragVideo,
        onLoadedData: onLoaded,
        draggable: true,
        autoPlay: true,
        ...(isLightbox && {
          style: {
            width: 'auto',
            height: 'auto',
            maxHeight: 'calc(100vh - 76px)',
            maxWidth: 'calc(100vw - 32px)',
          },
        }),
      }}
    />
  );
}
