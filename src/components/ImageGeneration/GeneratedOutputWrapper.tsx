import { Badge, Checkbox, Loader, Text } from '@mantine/core';
import { Menu } from '~/components/MantineOverlays';
import {
  IconAlertTriangle,
  IconCheck,
  IconDotsVertical,
  IconDownload,
  IconInfoCircle,
  IconTrophy,
} from '@tabler/icons-react';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useState } from 'react';

import { dialogStore } from '~/components/Dialog/dialogStore';
import { useGeneratedItemStore } from '~/components/Generation/stores/generated-item.store';
import {
  useActions,
  useIsSelected,
  useIsSelecting,
} from '~/components/ImageGeneration/utils/generationImage.select';
import { useOutputPostState } from '~/components/ImageGeneration/GeneratedRequestsProvider';
import { useUpdateImageStepMetadata } from '~/components/ImageGeneration/utils/generationRequestHooks';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { ImageMetaPopover } from '~/components/ImageMeta/ImageMeta';
import { imageGenerationDrawerZIndex } from '~/shared/constants/app-layout.constants';
import { TextToImageQualityFeedbackModal } from '~/components/Modals/GenerationQualityFeedbackModal';
import { useTourContext } from '~/components/Tours/ToursProvider';
import { TwCard } from '~/components/TwCard/TwCard';
import { GeneratedItemWorkflowMenu } from '~/components/generation_v2/GeneratedItemWorkflowMenu';
import type { AudioBlob, ImageBlob, VideoBlob } from '~/shared/orchestrator/workflow-data';

import { GeneratedOutputActions, useDownloadOutput } from './GeneratedOutputActions';
import { useMobileGenerator } from '~/hooks/useMobileGenerator';
import { useMenuSheet } from '~/components/Drawer/useMenuSheet';
import classes from './GeneratedImage.module.css';

export function GeneratedOutputWrapper({
  image,
  isLightbox,
  isActiveSlide,
  onOpen,
  priority,
  children,
}: {
  image: ImageBlob | VideoBlob | AudioBlob;
  isLightbox?: boolean;
  isActiveSlide?: boolean;
  /** Opens the output full size; the lightbox, which renders these too, passes none. */
  onOpen?: () => void;
  /** Render now instead of after the intersection observer's first report. */
  priority?: boolean;
  children: (props: { onClick: () => void; onLoaded: () => void; loaded: boolean }) => ReactNode;
}) {
  const step = image.step;
  const request = image.workflow;
  const [ref, inView] = useInViewDynamic({ id: image.id, initialInView: priority || undefined });
  const selected = useIsSelected(image);
  const isSelecting = useIsSelecting();
  const [loaded, setLoaded] = useState(image.mediaType === 'audio');

  const { updateImages } = useUpdateImageStepMetadata();
  const { select } = useActions();
  const { running, helpers } = useTourContext();
  const available = image.available;
  const compact = useMobileGenerator() && !isLightbox;
  const { handleDownload } = useDownloadOutput(image);
  const menuSheet = useMenuSheet();

  const handleClick = (e?: { shiftKey?: boolean }) => {
    if (!image || !available || isLightbox) return;

    if (isSelecting) {
      handleToggleSelect(!selected, e?.shiftKey ?? false);
    } else {
      onOpen?.();
    }
  };

  // Read via `outputMeta` so legacy `metadata.images` data is merged with the
  // current `metadata.output` data. Direct reads off `step.metadata.output` would
  // miss legacy workflows whose per-output state still lives under `images`.
  const outputMeta = image.outputMeta;
  const postState = useOutputPostState(image.id);
  const [state, setState] = useGeneratedItemStore({
    id: `${request.id}_${step.name}_${image.id}`,
    favorite: outputMeta?.favorite === true,
    feedback: outputMeta?.feedback,
  });

  function handleToggleFeedback(newFeedback: 'liked' | 'disliked') {
    const previousState = state;
    setState((state) => ({
      feedback: state.feedback === newFeedback ? undefined : newFeedback,
    }));

    const onError = () => setState(previousState);

    if (state.feedback !== 'disliked' && newFeedback === 'disliked') {
      dialogStore.trigger({
        component: TextToImageQualityFeedbackModal,
        props: {
          workflowId: request.id,
          imageId: image.id,
          comments: outputMeta?.comments,
          stepName: step.name,
        },
      });
    }

    updateImages(
      [
        {
          workflowId: request.id,
          stepName: step.name,
          images: { [image.id]: { feedback: newFeedback } },
        },
      ],
      onError
    );
  }

  function handleToggleFavorite(newValue: boolean) {
    const previousState = state;
    setState({ favorite: newValue });

    const onError = () => setState(previousState);

    updateImages(
      [
        {
          workflowId: request.id,
          stepName: step.name,
          images: { [image.id]: { favorite: newValue } },
        },
      ],
      onError
    );
  }

  function handleToggleSelect(value = !selected, shiftKey = false) {
    select(image, { checked: value, shiftKey });
    if (running && value) helpers?.next();
  }

  const aspectRatio = image.aspect;

  // The user stopped this job, so a missing output is the outcome they asked for.
  // Leave the slot empty — the step's cancellation alert already accounts for it.
  if (!available && step.status === 'canceled') return <></>;

  // Step terminated but the blob never materialized — show an error card in the slot.
  if (!image.available && image.errored) {
    return (
      <TwCard
        className="flex flex-col items-center justify-center gap-2 border border-red-5 p-3"
        style={{ aspectRatio }}
      >
        <IconAlertTriangle size={28} className="text-red-5" />
        <Text c="red" fw="bold" align="center" size="sm">
          Generation failed
        </Text>
        <Text c="dimmed" align="center" size="xs">
          {`We couldn't complete your request at the moment, try again later`}
        </Text>
      </TwCard>
    );
  }

  // Still processing (no terminal state yet) — render nothing so the placeholder card above takes the slot.
  if (!image.available) return <></>;

  return (
    <TwCard
      ref={ref}
      className={clsx(
        'border',
        !isLightbox
          ? 'w-full max-w-full self-start'
          : image.mediaType === 'audio'
          ? // a square that fits under the inner frame's max height
            'w-[min(512px,100%,calc(100vh-76px))]'
          : 'max-h-[calc(100vh-32px)] w-fit max-w-full',
        selected && 'ring-2 ring-blue-5/60'
      )}
    >
      {!isLightbox && !inView && <div style={{ aspectRatio }} />}
      {(isLightbox || inView) && (
        <>
          <div
            className={clsx(
              'relative flex items-center justify-center',
              isLightbox ? 'max-h-[calc(100vh-76px)]' : 'max-h-full',
              isLightbox && !loaded && 'min-h-32 min-w-32'
            )}
            style={isLightbox && image.mediaType !== 'audio' ? undefined : { aspectRatio }}
          >
            {children({
              onClick: handleClick,
              onLoaded: () => setLoaded(true),
              loaded,
            })}
            {isLightbox && !loaded && <Loader className="absolute inset-0 m-auto" size="lg" />}

            {!image.blockedReason && (
              // Top-left, beside the checkbox: a song's play button and a video's controls hold the bottom.
              <div className="pointer-events-none absolute left-3 top-3 flex items-center gap-2">
                {!isLightbox && (
                  <label className="pointer-events-auto" data-tour="gen:select">
                    <Checkbox
                      className={classes.checkbox}
                      checked={selected}
                      onChange={(e) =>
                        handleToggleSelect(
                          e.target.checked,
                          (e.nativeEvent as MouseEvent).shiftKey ?? false
                        )
                      }
                    />
                  </label>
                )}
                {postState && (
                  <Badge
                    color={postState === 'entered' ? 'yellow' : 'green'}
                    variant="filled"
                    size="sm"
                    autoContrast
                    leftSection={
                      postState === 'entered' ? <IconTrophy size={12} /> : <IconCheck size={12} />
                    }
                  >
                    {postState === 'entered' ? 'Entered' : 'Posted'}
                  </Badge>
                )}
              </div>
            )}
            {!image.blockedReason && (
              <Menu zIndex={400} withinPortal {...menuSheet.menuProps}>
                <Menu.Target>
                  <div className="absolute right-3 top-3">
                    <LegacyActionIcon variant="transparent">
                      <IconDotsVertical
                        size={26}
                        color="#fff"
                        filter="drop-shadow(1px 1px 2px rgb(0 0 0 / 50%)) drop-shadow(0px 5px 15px rgb(0 0 0 / 60%))"
                      />
                    </LegacyActionIcon>
                  </div>
                </Menu.Target>
                <Menu.Dropdown
                  className={menuSheet.dropdownClassName ?? classes.scrollableDropdown}
                >
                  {compact && (
                    <Menu.Item leftSection={<IconDownload size={14} />} onClick={handleDownload}>
                      Download
                    </Menu.Item>
                  )}
                  <GeneratedItemWorkflowMenu image={image} isLightbox={isLightbox} />
                </Menu.Dropdown>
                {menuSheet.backdrop}
              </Menu>
            )}
          </div>

          {!image.blockedReason && (
            <GeneratedOutputActions
              output={image}
              state={state}
              isLightbox={isLightbox}
              compact={compact}
              onToggleFavorite={handleToggleFavorite}
              onToggleFeedback={handleToggleFeedback}
              infoSlot={
                !image.hideDetails && (
                  <ImageMetaPopover
                    meta={step.params as any}
                    zIndex={isLightbox ? 410 : imageGenerationDrawerZIndex + 1}
                    hideSoftware
                  >
                    <LegacyActionIcon size="md" variant="subtle" color="gray">
                      <IconInfoCircle size={16} />
                    </LegacyActionIcon>
                  </ImageMetaPopover>
                )
              }
            />
          )}
        </>
      )}
    </TwCard>
  );
}
