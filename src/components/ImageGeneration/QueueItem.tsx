import type { RingProgressProps, TooltipProps } from '@mantine/core';
import { resolveBaseModel } from '@civitai/shared/basemodel2';
import { surfaceOfParams } from '~/shared/form-graph/generation/base-model';
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Loader,
  RingProgress,
  Text,
  Anchor,
} from '@mantine/core';
import { fileChoiceLabel } from '~/components/generation_v2/inputs/file-pick';
import { Tooltip } from '~/components/MantineOverlays';
import { useClipboard } from '@mantine/hooks';
import dynamic from 'next/dynamic';
import {
  IconAlertTriangleFilled,
  IconArrowsMaximize,
  IconCube,
  IconX,
  IconArrowsShuffle,
  IconBan,
  IconPlus,
  IconCheck,
  IconFlagQuestion,
  IconInfoHexagon,
  IconTrash,
  IconLink,
  IconListDetails,
} from '@tabler/icons-react';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { useEffect, useState } from 'react';
import { GeneratedOutput } from '~/components/ImageGeneration/GeneratedOutput';
import { GeneratedOutputActionsPlaceholder } from '~/components/ImageGeneration/GeneratedOutputActions';
import { openGeneratedOutputLightbox } from '~/components/Dialog/triggers/generated-output-lightbox';
import { GenerationDetailsTable } from '~/components/ImageGeneration/GenerationDetails';
import { songPromptOf } from '~/components/Music/song-prompt';
import { PopoverOrSheet } from '~/components/generation_v2/PopoverOrSheet';
import { useMobileGenerator } from '~/hooks/useMobileGenerator';
import { useGenerationConfig } from '~/components/ImageGeneration/GenerationForm/generation.utils';
import { DurationIcon } from '~/components/ImageGeneration/DurationIcon';
import { GenerationStatusBadge } from '~/components/ImageGeneration/GenerationStatusBadge';
import {
  matchesMarkerTags,
  useCancelTextToImageRequest,
  useDeleteTextToImageRequest,
  useUpdateWorkflow,
} from '~/components/ImageGeneration/utils/generationRequestHooks';
import type { TransactionInfo, WorkflowStatus } from '@civitai/orchestration-client';
import { ButtonTooltip } from '~/components/CivitaiWrapped/ButtonTooltip';
import { GenerationCostPopover } from '~/components/ImageGeneration/GenerationForm/GenerationCostPopover';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { PopConfirm } from '~/components/PopConfirm/PopConfirm';
import { TwCard } from '~/components/TwCard/TwCard';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useGenerationDisputesContext } from '~/components/ImageGeneration/GeneratedRequestsProvider';
import {
  blockedOutputsAction,
  GenerationDisputePanel,
  openDisputeFor,
} from '~/components/GenerationDispute/GenerationDisputePanel';
import type { GenerationResourceValue } from '~/shared/types/generation.types';
import { capsAsPrivateGeneration } from '~/shared/utils/resource.utils';
import { type WorkflowData, type StepData } from '~/server/services/orchestrator';
import {
  orchestratorCompletedStatuses,
  orchestratorPendingStatuses,
} from '~/shared/constants/generation.constants';
import { isRawAirResource } from '~/shared/utils/air';
import { generationGraphPanel, generationGraphStore } from '~/store/generation-graph.store';
import { formatDateMin } from '~/utils/date-helpers';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { TransactionsPopover } from '~/components/ImageGeneration/GenerationForm/TransactionsPopover';
import classes from './QueueItem.module.scss';
import clsx from 'clsx';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { LineClamp } from '~/components/LineClamp/LineClamp';
import {
  GenerationSummaryStrip,
  OutputActions,
  workflowDisplays,
  type OutputAction,
} from '~/components/ImageGeneration/workflow-display';
import { imageGenerationDrawerZIndex } from '~/shared/constants/app-layout.constants';
import { CurrencyBadge } from '~/components/Currency/CurrencyBadge';
import { Currency } from '~/shared/utils/prisma/enums';
import { useBuzzTransaction } from '~/components/Buzz/buzz.utils';
import { getRefundSummary } from '~/components/ImageGeneration/refund-summary';
import { useServerDomains } from '~/providers/AppProvider';
import { useSyncAccount } from '~/hooks/useSyncAccount';
import type { AudioBlob, ImageBlob, VideoBlob } from '~/shared/orchestrator/workflow-data';
import {
  blockedReasonMessage,
  PRIVATE_GEN,
  PRIVATE_GEN_MESSAGE,
} from '~/shared/orchestrator/workflow-data';
import { isFbxOnlyDelivered } from '~/shared/orchestrator/model3d-output';
import { formatBytes, numberWithCommas } from '~/utils/number-helpers';
import {
  DownloadBoostPanel,
  useWorkflowDownloads,
} from '~/components/ImageGeneration/DownloadBoostPanel';
import type { DownloadRow } from '~/components/ImageGeneration/download-status';
import { getModelUrl } from '~/utils/string-helpers';
import type { Model3DViewableVariant } from '~/components/Model3D/Viewer/Model3DVariantViewer';
import {
  getModel3DViewableVariants,
  Model3DOutputActions,
} from '~/components/Model3D/Viewer/Model3DOutputActions';
import Model3DLightbox from '~/components/ImageGeneration/Model3DLightbox';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { workflowConfigs } from '~/shared/generation/config/workflows';
import { polygenVersionOptions } from '~/shared/form-graph/generation/model3d/polygen.graph';
import { tripoVersionOptions } from '~/shared/form-graph/generation/model3d/tripo.graph';
import { migrateModel3dParams } from '~/shared/form-graph/generation/model3d/model3d-params';

const PENDING_PROCESSING_STATUSES: WorkflowStatus[] = [
  ...orchestratorPendingStatuses,
  'processing',
];

/** 3D ecosystem key → user-facing model name shown on the queue card. */
const POLYGEN_VERSION_LABELS = new Map<string, string>(
  [...polygenVersionOptions, ...tripoVersionOptions].map((o) => [o.value, o.label])
);

const POLYGEN_ECOSYSTEM_MODEL_LABELS: Record<string, string> = {
  PolyGen: 'Meshy',
  Tripo: 'Tripo',
  Hunyuan3D: 'Hunyuan3D',
  Pixal3D: 'Pixal3D',
  Trellis2: 'Trellis.2',
};

export function QueueItem({
  request,
  id,
  markerTags,
  priority,
}: {
  request: WorkflowData;
  id: string;
  markerTags?: string[];
  /** The top card: rendered without waiting for the observer, its first image loaded first. */
  priority?: boolean;
}) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const [ref, inView] = useInViewDynamic({ id, initialInView: priority || undefined });
  const compact = useMobileGenerator();

  const { unstableResources } = useGenerationConfig();

  const { copied, copy } = useClipboard();

  const params = request.params;
  const resources = request.resources;
  const sourceLineageStep = request.sourceLineageStep;

  const allImages = request.steps.flatMap((s) => s.output);

  // PolyGen (3D) workflows are rendered as their own queue card variant —
  // we deliberately do NOT spin up a WebGL viewer per queue card (5 queued
  // generations would mean 5 WebGL contexts on the page). Show the
  // thumbnail + a stub "Post from Generation" CTA; the full viewer lives
  // on the detail page (workstream D + G).
  const isPolyGen = request.steps.some((s) => s.$type === 'polyGen');

  // A succeeded FBX-only mesh (Tripo quad) is the whole result: its chained
  // model3DPreview step can't render one, so the orchestrator cancels it (older
  // workflows left it queued until it expired). Don't let that step make the
  // card look failed or still running.
  const fbxOnlyDelivered = isFbxOnlyDelivered(request.steps);
  const status: WorkflowStatus = fbxOnlyDelivered ? 'succeeded' : request.status;

  const stepErrors = request.steps
    .filter((s) => !(fbxOnlyDelivered && s.$type === 'model3DPreview'))
    .flatMap((s) => s.errors ?? []);
  const failureReason = stepErrors.length
    ? stepErrors.join(',\n')
    : request.shownOutput.find((x) => !x.available && x.blockedReason)?.blockedReason;

  const processing = status === 'processing';
  const pending = orchestratorPendingStatuses.includes(status);
  const canceled = status === 'canceled';
  const refund = getRefundSummary(request.transactions);

  const cancellable = PENDING_PROCESSING_STATUSES.includes(request.status);

  const handleCopy = () => {
    copy(request.id);
  };

  const handleGenerate = () => {
    // Workflow-level replay: the enhancement's own form input, so remixing an
    // upscale/interpolate card re-opens that enhancement. Remixing the source
    // generation it ran on is the per-image action on GeneratedOutput, which
    // reads step params.
    const replayParams = request.params;
    const isTxt2Img = replayParams?.workflow === 'txt2img';
    // 3D Models: pin the base model so the form's discriminator activates the
    // matching subgraph (auto-hiding the checkpoint picker via Controller's
    // null return) and lands the user on the 3D Models segment with all params
    // pre-filled and the SAME model they generated
    // with. The base model is carried in the params snapshot; fall back to
    // PolyGen (Meshy) for legacy items generated before the model selector.
    const isPolyGenReplay = request.steps.some((s) => s.$type === 'polyGen');
    const replaySurface = (replayParams && surfaceOfParams(replayParams)) ?? 'PolyGen';
    const polyGenOverrides = isPolyGenReplay
      ? {
          baseModel: resolveBaseModel(replaySurface),
          workflow:
            (replayParams?.workflow as string | undefined) ??
            // `multiImageTo3D` is Meshy v7's multi-view operation, image-driven, so
            // it must not fall through to txt2model3d.
            (replaySurface !== 'PolyGen' ||
            request.steps.some(
              (s) =>
                s.$type === 'polyGen' &&
                ((s.params as any)?.process === 'imageTo3D' ||
                  (s.params as any)?.process === 'multiImageTo3D')
            )
              ? 'img2model3d'
              : 'txt2model3d'),
        }
      : {};
    generationGraphStore.setData({
      params: {
        ...replayParams,
        seed: null,
        // Clear images for txt2img to avoid stale data
        ...(isTxt2Img ? { images: null } : {}),
        ...polyGenOverrides,
      },
      // PolyGen has no checkpoint/LoRA resources — drop any inherited ones so
      // the form provider doesn't push a `model` value onto the polyGen branch.
      resources: isPolyGenReplay ? [] : request.resources,
      runType: 'replay',
      remixOfId: request.remixOfId,
    });
  };

  const { prompt: _prompt, ...details } = params as { prompt: string };
  const prompt = songPromptOf(params as Record<string, unknown>).text;

  const hasUnstableResources = resources.some((x) => unstableResources.includes(x.id));
  const overwriteStatusLabel = canceled
    ? 'canceled - This generation was canceled. Any undelivered generations were refunded.'
    : hasUnstableResources && status === 'failed'
    ? `${status} - Potentially caused by unstable resources`
    : status === 'failed'
    ? `${status} - Generations can error for any number of reasons, try regenerating or swapping what models/additional resources you're using.`
    : status;

  const completedCount = request.completedCount;
  const processingCount = request.processingCount;

  // PolyGen (txt2model3d / img2model3d) workflows don't reliably carry
  // `params.workflow` or `params.engine` — the orchestrator-side polyGen
  // step is the source of truth (see `isPolyGen` above). Without the
  // last clause the Remix button silently disappears on every PolyGen
  // queue item even though the saved `workflowMetadata.params` carries
  // everything the generator form needs to replay.
  const canRemix =
    (params.workflow &&
      !['img2img-upscale', 'img2img-background-removal'].includes(params.workflow as string)) ||
    (!!params.engine && allImages.length > 0) ||
    isPolyGen ||
    !!sourceLineageStep;

  const workflowDefinition = workflowConfigs[params.workflow as keyof typeof workflowConfigs];
  const hideDetails = !!workflowDefinition?.hideDetails;
  const display = workflowDisplays[params.workflow as string];
  const summary = inView ? display?.summary?.(request) : undefined;

  // PolyGen workflows don't always carry `params.workflow` consistently
  // (the orchestrator-side step is the source of truth), so derive the
  // process label directly from the polyGen step input. Shown as its own
  // chip in the card header so the user always sees "Image to 3D" /
  // "Text to 3D" even when the workflowConfig lookup misses.
  const polyGenStep = request.steps.find((s) => s.$type === 'polyGen');
  const polyGenProcess = (polyGenStep?.params as { process?: string } | undefined)?.process;
  const polyGenChipLabel =
    polyGenProcess === 'imageTo3D'
      ? 'Image to 3D'
      : polyGenProcess === 'multiImageTo3D'
      ? 'Images to 3D'
      : polyGenProcess === 'textTo3D'
      ? 'Text to 3D'
      : polyGenStep
      ? '3D Model'
      : null;

  // The 3D model family that generated the mesh. Derived from the
  // base model carried in the params snapshot; legacy items predate the model
  // selector, so any 3D item without one is Meshy (PolyGen).
  const polyGenModelVersion = isPolyGen
    ? (migrateModel3dParams(params as Record<string, unknown>).version as string | undefined)
    : undefined;
  const polyGenModelLabel = isPolyGen
    ? [
        POLYGEN_ECOSYSTEM_MODEL_LABELS[surfaceOfParams(params) ?? ''] ?? 'Meshy',
        POLYGEN_VERSION_LABELS.get(polyGenModelVersion ?? ''),
      ]
        .filter(Boolean)
        .join(' ')
    : null;

  const engine = params.engine as string | undefined;
  const version = params.version as string | undefined;

  const queuePosition = request.steps.find((s) => s.queuePosition)?.queuePosition;
  const downloads = useWorkflowDownloads({ request, enabled: pending && inView });
  const waitingOnDownloads = pending && downloads.rows.length > 0;
  const downloadsByVersion = new Map(
    waitingOnDownloads ? downloads.rows.map((x) => [x.resource.id, x.row]) : []
  );
  const stepDisplay = workflowDefinition?.stepDisplay ?? 'inline';

  return (
    <Card ref={ref} withBorder padding="xs" pb={0} id={id}>
      {inView && (
        <Card.Section py={4} inheritPadding withBorder>
          <div className="flex justify-between">
            <div className="flex flex-wrap items-center gap-1">
              {!!allImages.length && (
                <GenerationStatusBadge
                  status={status}
                  complete={completedCount}
                  processing={processingCount}
                  // A hidden first stage (a ControlNet preprocess) runs before any shown step has
                  // outputs; counting it keeps the badge, and its refund tooltip, on the card.
                  quantity={request.outputCount || allImages.length}
                  tooltipLabel={overwriteStatusLabel}
                  progress
                />
              )}

              <Text size="xs" c="dimmed">
                {formatDateMin(request.createdAt)}
              </Text>
              {/* Cost and workflow wrap to the next line together. */}
              <div className="flex min-w-0 flex-nowrap items-center gap-1 empty:hidden">
                {(!!request.cost?.total || !!refund) && (
                  <GenerationCostPopover
                    workflowCost={request.cost}
                    transactions={request.transactions}
                    refund={refund}
                    readOnly
                    variant="badge"
                  />
                )}
                {/* The cost badge lists them under Paid With; this is for a request with no cost. */}
                {request.transactions.length > 0 && !request.cost?.total && !refund && (
                  <TransactionsPopover data={request.transactions} />
                )}
                {workflowDefinition && (
                  <Badge
                    radius="sm"
                    color="violet"
                    size="sm"
                    classNames={{ label: 'overflow-hidden' }}
                  >
                    {workflowDefinition.label}
                  </Badge>
                )}
              </div>
              {!!request.duration && currentUser?.isModerator && !compact && (
                <DurationIcon seconds={request.duration} />
              )}
              {polyGenChipLabel && !workflowDefinition && (
                <Badge
                  radius="sm"
                  color="violet"
                  size="sm"
                  classNames={{ label: 'overflow-hidden' }}
                >
                  {polyGenChipLabel}
                </Badge>
              )}
              {polyGenModelLabel && (
                <Badge
                  radius="sm"
                  color="violet"
                  size="sm"
                  classNames={{ label: 'overflow-hidden' }}
                >
                  {polyGenModelLabel}
                </Badge>
              )}
              {engine && (
                <Badge
                  radius="sm"
                  color="violet"
                  size="sm"
                  classNames={{ label: 'overflow-hidden' }}
                >
                  {`${engine}${version ? ` ${version}` : ''}`}
                </Badge>
              )}
            </div>
            <div className="flex gap-1">
              <SubmitBlockedImagesForReviewButton request={request} hideDetails={hideDetails} />
              {/* The dashboard link stays off the phone card. */}
              {currentUser?.isModerator && !compact && (
                <ButtonTooltip {...tooltipProps} label="Go to Workflow">
                  <LegacyActionIcon
                    size="md"
                    p={4}
                    radius={0}
                    component="a"
                    href={`https://orchestration-dashboard-new.civitai.com/job-search?workflow=${request.id}`}
                    target="_blank"
                    onClick={handleCopy}
                  >
                    <IconLink />
                  </LegacyActionIcon>
                </ButtonTooltip>
              )}
              <ButtonTooltip {...tooltipProps} label="Copy Workflow ID">
                <LegacyActionIcon
                  size="md"
                  p={4}
                  radius={0}
                  onClick={handleCopy}
                  aria-label="Copy Workflow ID"
                >
                  {copied ? <IconCheck /> : <IconInfoHexagon />}
                </LegacyActionIcon>
              </ButtonTooltip>
              {canRemix && (
                <ButtonTooltip {...tooltipProps} label="Remix">
                  <LegacyActionIcon size="md" p={4} radius={0} onClick={handleGenerate}>
                    <IconArrowsShuffle />
                  </LegacyActionIcon>
                </ButtonTooltip>
              )}
              {!hideDetails && <QueueItemDetails params={details} />}
              <CancelOrDeleteWorkflow workflowId={request.id} cancellable={cancellable} />
            </div>
          </div>
        </Card.Section>
      )}

      {inView && isPolyGen && (
        <div className="flex flex-col gap-3 py-3 @container">
          {prompt && <LineClamp lh={1.3}>{prompt}</LineClamp>}
          {failureReason && <Alert color="red">{failureReason}</Alert>}
          <Model3DQueueCardOutputs
            request={request}
            status={status}
            fbxOnly={fbxOnlyDelivered}
            pending={pending}
            processing={processing}
          />
        </div>
      )}

      {inView && !isPolyGen && (
        <>
          <div className="flex flex-col gap-3 py-3 @container">
            {prompt && !hideDetails && <LineClamp lh={1.3}>{prompt}</LineClamp>}

            {resources.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {resources.map((resource) => (
                  <ResourceRow
                    key={resource.id}
                    resource={resource}
                    download={downloadsByVersion.get(resource.id)}
                  />
                ))}
              </div>
            )}

            {summary && <GenerationSummaryStrip summary={summary} />}

            {waitingOnDownloads && <DownloadBoostPanel request={request} downloads={downloads} />}

            {stepDisplay === 'inline' && (
              <WorkflowStatusAlert status={status} failureReason={failureReason} />
            )}

            {stepDisplay === 'separate' ? (
              request.steps
                .filter((step) => !step.suppressOutput)
                .map((step, stepIndex) => {
                  const stepConfig =
                    workflowConfigs[step.params.workflow as keyof typeof workflowConfigs];
                  return (
                    <div key={step.name} className="flex flex-col gap-2">
                      <Text size="xs" c="dimmed" fw={500}>
                        {stepConfig?.label ?? step.name}
                      </Text>
                      <StepOutputs
                        step={step}
                        request={request}
                        features={features}
                        pending={pending}
                        processing={processing}
                        queuePosition={queuePosition}
                        waitingOnDownloads={waitingOnDownloads}
                        markerTags={markerTags}
                        outputActions={display?.outputActions}
                        priority={priority && stepIndex === 0}
                      />
                    </div>
                  );
                })
            ) : (
              <StepOutputs
                step={null}
                request={request}
                features={features}
                pending={pending}
                processing={processing}
                queuePosition={queuePosition}
                waitingOnDownloads={waitingOnDownloads}
                markerTags={markerTags}
                outputActions={display?.outputActions}
                priority={priority}
              />
            )}
          </div>
        </>
      )}
    </Card>
  );
}

/** The card's parameters: a popover on desktop, a sheet on a phone. */
export function QueueItemDetails({ params }: { params: Record<string, unknown> }) {
  const [opened, setOpened] = useState(false);

  return (
    <PopoverOrSheet
      opened={opened}
      onClose={() => setOpened(false)}
      title="Details"
      popoverProps={{ position: 'bottom-end', width: 380 }}
      dropdownProps={{ className: 'max-h-[60vh] overflow-y-auto' }}
      target={
        <ButtonTooltip {...tooltipProps} label="Details" disabled={opened}>
          <LegacyActionIcon
            size="md"
            p={4}
            radius={0}
            aria-label="Details"
            onClick={() => setOpened((value) => !value)}
          >
            <IconListDetails />
          </LegacyActionIcon>
        </ButtonTooltip>
      }
    >
      <GenerationDetailsTable params={params} labelWidth={150} />
    </PopoverOrSheet>
  );
}

function ResourceRow({
  resource,
  download,
}: {
  resource: GenerationResourceValue;
  download?: DownloadRow;
}) {
  const { unstableResources } = useGenerationConfig();
  const features = useFeatureFlags();
  const { model, id, name, epochDetails, file } = resource;
  const unstable = unstableResources?.includes(id);
  const truncatedModelName =
    model.name.length > 30 ? `${model.name.slice(0, 30).trimEnd()}…` : model.name;

  // Raw-AIR training epochs have no model page to link to — render the stored
  // name as a non-linking pill. Quick-add follows the same flags as the seeding
  // paths; without them the server rejects the quote and the button is a trap.
  if (isRawAirResource(resource)) {
    const canQuickAdd = features.generationAirResources;
    return (
      <Button.Group className="max-w-full">
        <Button
          size="compact-sm"
          variant="default"
          leftSection={
            <Badge size="xs" variant="light" radius="sm">
              epoch
            </Badge>
          }
          className="min-w-0 flex-1 cursor-default"
          classNames={{ label: 'truncate' }}
        >
          {truncatedModelName}
        </Button>
        {canQuickAdd && (
          <ButtonTooltip {...tooltipProps} label="Generate with this resource">
            <Button
              size="compact-sm"
              variant="default"
              px={4}
              onClick={() => {
                generationGraphStore.setData({
                  params: { baseModel: resource.baseModel },
                  resources: [resource],
                  runType: 'run',
                });
                generationGraphPanel.open();
              }}
            >
              <IconPlus size={14} />
            </Button>
          </ButtonTooltip>
        )}
      </Button.Group>
    );
  }

  return (
    <Button.Group className="max-w-full">
      <Button
        size="compact-sm"
        variant="default"
        component={Link}
        href={getModelUrl({ modelId: model.id, modelName: model.name, modelVersionId: id })}
        onClick={() => generationGraphPanel.close()}
        leftSection={
          download ? (
            <Loader size={10} color="yellow" />
          ) : unstable ? (
            <Tooltip label="Unstable resource">
              <IconAlertTriangleFilled size={14} className="text-yellow-500" />
            </Tooltip>
          ) : undefined
        }
        color={unstable || download ? 'yellow' : undefined}
        className="min-w-0 flex-1"
        classNames={{ label: 'truncate' }}
        title={file?.name}
      >
        {truncatedModelName} - {name}
        {epochDetails?.epochNumber && ` #${epochDetails.epochNumber}`}
        {file && ` · ${fileChoiceLabel(file)}`}
        {!!download?.sizeBytes && (
          <Text span size="xs" c="dimmed" ml={6} fw={500}>
            {download.progress != null
              ? `${formatBytes(download.sizeBytes * download.progress)} / ${formatBytes(
                  download.sizeBytes
                )}`
              : formatBytes(download.sizeBytes)}
          </Text>
        )}
      </Button>
      <ButtonTooltip {...tooltipProps} label="Generate with this resource">
        <Button
          size="compact-sm"
          variant="default"
          px={4}
          onClick={() => {
            generationGraphStore.setData({
              params: { baseModel: resource.baseModel },
              resources: [resource],
              runType: 'run',
            });
            generationGraphPanel.open();
          }}
        >
          <IconPlus size={14} />
        </Button>
      </ButtonTooltip>
    </Button.Group>
  );
}

/**
 * Renders the image grid for a single step or all steps (inline mode).
 * When `step` is null, renders all workflow images flattened.
 */
function StepOutputs({
  step,
  request,
  features,
  pending,
  processing,
  queuePosition,
  waitingOnDownloads,
  markerTags,
  outputActions,
  priority,
}: {
  step: StepData | null;
  request: WorkflowData;
  features: ReturnType<typeof useFeatureFlags>;
  pending: boolean;
  processing: boolean;
  queuePosition?: WorkflowData['steps'][number]['queuePosition'];
  /** The download panel stands in for the pending tile. */
  waitingOnDownloads?: boolean;
  markerTags?: string[];
  outputActions?: readonly OutputAction[];
  /** Load the first output ahead of everything else (the top queue card's). */
  priority?: boolean;
}) {
  const images = step ? step.output : request.steps.flatMap((s) => s.output);
  const disputes = useGenerationDisputesContext();
  // One dispute per request: shown once, under the request's last step.
  const showDispute = !step || request.steps[request.steps.length - 1] === step;
  const allDisplayImages = step ? step.displayOutput : request.displayOutput;
  // PolyGen workflows render through `Model3DQueueCardOutputs` (the `isPolyGen`
  // branch above), so model3d blobs never reach this grid — narrow them out
  // here so `GeneratedOutput` keeps its image/video/audio-only contract.
  const displayImages = allDisplayImages
    .filter((img): img is ImageBlob | VideoBlob | AudioBlob => img.type !== 'model3d')
    .filter((img) => matchesMarkerTags(img, markerTags));
  const blockedReasons = step ? step.blockedReasons : request.blockedReasons;
  const pendingRating = (step ? step.pendingRatingOutput : request.pendingRatingOutput).filter(
    (img) => matchesMarkerTags(img, markerTags)
  );

  const stepFailure = step
    ? step.errors?.join(',\n') ||
      step.output.find((x) => !x.available && x.blockedReason)?.blockedReason
    : undefined;

  const awaitingOutput = step ? step.awaitingOutput : request.awaitingOutput;
  // Reserve a tile per output still to come so the card doesn't grow as outputs land. With no
  // outputs listed yet (all-steps view only), count the requested quantity.
  const awaitingOutputs = step ? step.awaitingOutputs : request.awaitingOutputs;
  const unlistedOutputs = step || request.outputCount ? 0 : request.expectedOutputCount;
  const placeholderCount = Math.max(1, awaitingOutputs.length + unlistedOutputs);
  // With no output listed yet, the params' aspect ratio for that output, the one the server sizes it
  // by once listed; a square tile would change height then, moving every card below it.
  const unlistedAspect = (index: number) =>
    (features.generatorPlaceholderAspect
      ? (step ?? request).expectedOutputAspectAt(index)
      : undefined) ?? 1;

  return (
    <>
      {step && <WorkflowStatusAlert status={request.status} failureReason={stepFailure} />}
      <div
        data-testid="output-grid"
        className={clsx(classes.grid, {
          [classes.asSidebar]: !features.largerGenerationImages,
        })}
      >
        {displayImages.map((image, index) =>
          image.blockedReason === 'siteRestricted' ? (
            <SiteRestrictedBlock key={image.id} />
          ) : outputActions && image.type === 'image' && image.available && !image.blockedReason ? (
            <div key={image.id} className="flex flex-col gap-1.5">
              <GeneratedOutput
                image={image}
                onOpen={() => openGeneratedOutputLightbox(image)}
                priority={priority && index === 0}
              />
              <OutputActions output={image} actions={outputActions} />
            </div>
          ) : (
            <GeneratedOutput
              key={image.id}
              image={image}
              onOpen={() => openGeneratedOutputLightbox(image)}
              priority={priority && index === 0}
            />
          )
        )}
        {pendingRating.map((image) => (
          <TwCard
            key={image.id}
            className="items-center justify-center border"
            style={{ aspectRatio: image.aspect ?? 1 }}
          >
            <Loader size={24} />
            <Text c="dimmed" size="xs" align="center">
              Rating
            </Text>
          </TwCard>
        ))}
        <BlockedBlocks
          blockedReasons={blockedReasons.filter((r) => r !== 'siteRestricted')}
          workflowId={request.id}
          transactions={request.transactions}
          resources={request.resources}
        />
        {showDispute && <GenerationDisputePanel request={request} disputes={disputes} />}
        {(processing || (pending && !waitingOnDownloads)) &&
          awaitingOutput &&
          Array.from({ length: placeholderCount }, (_, index) => (
            // Laid out like a landed output's tile (GeneratedOutputWrapper): the media box, then the
            // footer it gets once the output lands.
            <TwCard
              // Keyed by the output it stands for, so the others stay put when one lands.
              key={awaitingOutputs[index]?.id ?? `placeholder-${index}`}
              data-testid="output-placeholder"
              className="w-full max-w-full self-start border"
            >
              <div
                className="flex flex-col items-center justify-center"
                style={{
                  aspectRatio:
                    awaitingOutputs[index]?.aspect ?? images[0]?.aspect ?? unlistedAspect(index),
                }}
              >
                {processing && (
                  <>
                    <Loader size={24} />
                    <Text c="dimmed" size="xs" align="center">
                      Generating
                    </Text>
                  </>
                )}
                {pending && index === 0 && <PendingPlaceholderText queuePosition={queuePosition} />}
              </div>
              <GeneratedOutputActionsPlaceholder />
            </TwCard>
          ))}
      </div>
    </>
  );
}

function PendingPlaceholderText({
  queuePosition,
}: {
  queuePosition?: WorkflowData['steps'][number]['queuePosition'];
}) {
  return queuePosition ? (
    <>
      {queuePosition.support === 'unavailable' && (
        <Text c="dimmed" size="xs" align="center">
          Request queued — your generation will begin shortly
        </Text>
      )}
      {!!queuePosition.precedingJobs && (
        <Text c="dimmed" size="xs" align="center">
          Your position in queue: {queuePosition.precedingJobs}
        </Text>
      )}
      {queuePosition.estimatedStartAt && (
        <Text size="xs" c="dimmed">
          Estimated start time: {formatDateMin(new Date(queuePosition.estimatedStartAt))}
        </Text>
      )}
    </>
  ) : (
    <Text c="dimmed" size="xs" align="center">
      Pending
    </Text>
  );
}

/**
 * Status-specific alerts shown in place of the red failure alert. Statuses not in
 * the map fall through to the `failureReason` red alert (see `WorkflowStatusAlert`).
 */
const workflowStatusAlertMap: Partial<Record<WorkflowStatus, { color: string; message: string }>> =
  {
    canceled: { color: 'gray', message: 'This generation was canceled.' },
  };

function WorkflowStatusAlert({
  status,
  failureReason,
}: {
  status: WorkflowStatus;
  failureReason?: string | null;
}) {
  const statusAlert = workflowStatusAlertMap[status];
  if (statusAlert) return <Alert color={statusAlert.color}>{statusAlert.message}</Alert>;
  if (failureReason) return <Alert color="red">{failureReason}</Alert>;
  return null;
}

const tooltipProps: Omit<TooltipProps, 'children' | 'label'> = {
  withinPortal: true,
  withArrow: true,
  zIndex: imageGenerationDrawerZIndex + 1,
};

function CancelOrDeleteWorkflow({
  workflowId,
  cancellable,
}: {
  workflowId: string;
  cancellable: boolean;
}) {
  // use `cancelling` state so that users don't try to cancel a workflow multiple times
  const [cancelling, setCancelling] = useState(false);
  const deleteMutation = useDeleteTextToImageRequest();
  const cancelMutation = useCancelTextToImageRequest();
  const cancellingDeleting = deleteMutation.isPending || cancelMutation.isPending || cancelling;

  const handleDeleteQueueItem = () => {
    deleteMutation.mutate({ workflowId });
  };

  const handleCancel = () => {
    cancelMutation.mutate({ workflowId }, { onSuccess: () => setCancelling(true) });
  };

  useEffect(() => {
    if (!cancellable) {
      setCancelling(false);
    }
  }, [cancellable]);

  return (
    <PopConfirm
      message={cancellable ? 'Attempt to cancel?' : 'Are you sure?'}
      position="bottom-end"
      onConfirm={cancellable ? handleCancel : handleDeleteQueueItem}
      disabled={cancellingDeleting}
    >
      <ButtonTooltip {...tooltipProps} label={cancellable ? 'Cancel' : 'Delete'}>
        <LegacyActionIcon size="md" disabled={cancellingDeleting} color="red">
          {cancellable ? <IconBan size={20} /> : <IconTrash size={20} />}
        </LegacyActionIcon>
      </ButtonTooltip>
    </PopConfirm>
  );
}

function SubmitBlockedImagesForReviewButton({
  request,
  hideDetails,
}: {
  request: WorkflowData;
  hideDetails: boolean;
}) {
  const currentUser = useCurrentUser();
  const disputes = useGenerationDisputesContext();
  if (!request.blockedCount || !currentUser?.username) return null;

  const action = blockedOutputsAction(request, disputes);
  if (!action) return null;
  if (action.kind === 'dispute') {
    const { offer } = action;
    return (
      <ButtonTooltip {...tooltipProps} label="Dispute blocked outputs">
        <LegacyActionIcon
          size="md"
          p={4}
          radius={0}
          color="orange"
          aria-label="Dispute blocked outputs"
          onClick={() => openDisputeFor(request, offer)}
        >
          <IconFlagQuestion size={20} />
        </LegacyActionIcon>
      </ButtonTooltip>
    );
  }

  const prompt = hideDetails
    ? ''
    : songPromptOf(request.params as Record<string, unknown>).text ?? '';
  const negativePrompt = hideDetails ? '' : (request.params?.negativePrompt as string) ?? '';

  return (
    <ButtonTooltip {...tooltipProps} label="Submit blocked images for review">
      <LegacyActionIcon
        component="a"
        target="_blank"
        size="md"
        p={4}
        radius={0}
        color="orange"
        href={`https://forms.clickup.com/8459928/f/825mr-9671/KRFFR2BFKJCROV3B8Q?Civitai%20Username=${encodeURIComponent(
          currentUser.username
        )}&Prompt=${encodeURIComponent(prompt)}&Negative%20Prompt=${encodeURIComponent(
          negativePrompt
        )}&Workflow%20ID=${request.id}`}
      >
        <IconFlagQuestion size={20} />
      </LegacyActionIcon>
    </ButtonTooltip>
  );
}

const blockedReasonBlocks: Record<string, React.ComponentType<any>> = {
  [PRIVATE_GEN]: PrivateGenBlock,
  canUpgrade: CanUpgradeBlock,
};

function countOccurrences(arr: string[]): Record<string, number> {
  return arr.reduce((acc, str) => {
    acc[str] = (acc[str] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);
}

/** Per-image card shown on .com when a mature output is blocked. */
function SiteRestrictedBlock() {
  const redDomain = useServerDomains().red;
  const syncAccount = useSyncAccount();

  return (
    <TwCard className="flex aspect-square size-full flex-col items-center justify-center gap-2 border p-3">
      <Text c="yellow" fw="bold" align="center" size="sm">
        Mature Content
      </Text>
      <Text align="center" size="xs">
        This image was rated mature and cannot be viewed on this site.
      </Text>
      {redDomain && (
        <Button
          component="a"
          href={syncAccount(`//${redDomain}/generate`)}
          target="_blank"
          rel="noreferrer nofollow"
          color="red"
          variant="light"
          size="compact-sm"
        >
          Unlock on civitai.red
        </Button>
      )}
    </TwCard>
  );
}

function BlockedBlocks(props: {
  blockedReasons: string[];
  workflowId: string;
  transactions: TransactionInfo[];
  resources: GenerationResourceValue[];
}) {
  const map = countOccurrences(props.blockedReasons);
  const items = Object.entries(map).map(([value, count]) => ({ value, count }));
  if (!items.length) return null;
  return (
    <>
      {items.map(({ value, count }) => {
        const message = blockedReasonBlocks[value] ?? blockedReasonMessage(value);

        return (
          <TwCard
            key={value}
            className="flex aspect-square w-full min-w-0 flex-col items-center justify-center gap-2 overflow-visible border p-3"
          >
            <Text c="red" fw="bold" align="center" size="sm">
              {count} Items Hidden
            </Text>
            {message
              ? renderBlockedReason(message, {
                  workflowId: props.workflowId,
                  transactions: props.transactions,
                  resources: props.resources,
                })
              : null}
          </TwCard>
        );
      })}
    </>
  );
}

function renderBlockedReason(
  value: string | React.ComponentType<any>,
  props?: Record<string, any>
) {
  if (typeof value === 'string') {
    return (
      <Text align="center" size="sm">
        {value}
      </Text>
    );
  } else {
    const Component = value;
    return <Component {...props} />;
  }
}

function PrivateGenBlock({ resources }: { resources: GenerationResourceValue[] }) {
  // Resources are read back at their current state, so a model published since names nothing.
  const names = resources.filter(capsAsPrivateGeneration).map((r) => r.model.name);
  return (
    <Text align="center" size="sm">
      {names.length
        ? `${names.join(
            ', '
          )} can only generate PG and PG-13 content, so this mature result can't be shown.`
        : PRIVATE_GEN_MESSAGE}
    </Text>
  );
}

// TODO - show a separate message when the image is blocked for being green
/*
    ### Remove matureContentRestriction from a workflow
    PUT {{host}}/v2/consumer/workflows/6-20250724193706680
    Content-Type: application/json
    Authorization: Bearer {{accessToken}}

    {
      "allowMatureContent": true
    }
  */

// Friendly labels for the non-yellow Buzz types a user may have spent to generate.
const refundableBuzzLabelMap: Partial<Record<TransactionInfo['accountType'], string>> = {
  blue: 'Blue',
  green: 'Green',
};

function CanUpgradeBlock({
  workflowId,
  transactions,
}: {
  workflowId: string;
  transactions: TransactionInfo[];
}) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const serverDomains = useServerDomains();
  const syncAccount = useSyncAccount();
  const isPaidMember = currentUser?.tier && currentUser.tier !== 'free';
  const pricingHref = syncAccount(`//${serverDomains.green}/pricing`);

  const yellowBuzzRequired = transactions.reduce<number>((acc, transaction) => {
    if (transaction.accountType === 'yellow') return acc;
    if (transaction.type === 'credit') return acc - transaction.amount;
    else return acc + transaction.amount;
  }, 0);

  // Figure out which non-yellow Buzz type(s) were spent to generate this content, so we
  // can tell the user that Buzz will be refunded once they unlock with yellow Buzz.
  const refundedBuzzLabels = Array.from(
    new Set(
      transactions
        .filter((t) => t.accountType !== 'yellow' && t.type === 'debit')
        .map((t) => refundableBuzzLabelMap[t.accountType] ?? 'Buzz')
    )
  );
  const refundedLabel = refundedBuzzLabels.length === 1 ? `${refundedBuzzLabels[0]} Buzz` : 'Buzz';

  const { mutate, isPending: isLoading } = useUpdateWorkflow();

  const { conditionalPerformTransaction } = useBuzzTransaction({
    accountTypes: ['yellow'],
    message: (requiredBalance) =>
      `You don't have enough yellow Buzz to perform this action. Required Buzz: ${numberWithCommas(
        requiredBalance
      )}. Buy more Buzz to perform this action.`,
    performTransactionOnPurchase: true,
  });

  function handleClick() {
    if (isLoading) return;
    function performTransaction() {
      mutate({ workflowId, allowMatureContent: true });
    }
    conditionalPerformTransaction(yellowBuzzRequired, performTransaction);
  }

  return (
    <>
      <Text align="center" size="sm">
        Unlock with{' '}
        <Text component="span" c="yellow">
          yellow
        </Text>{' '}
        Buzz
      </Text>
      <CurrencyBadge
        unitAmount={yellowBuzzRequired}
        currency={Currency.BUZZ}
        size="xs"
        className="cursor-pointer"
        type="yellow"
        onClick={handleClick}
        loading={isLoading}
      />
      <Text align="center" size="xs" c="dimmed">
        Unlock with yellow Buzz and we&apos;ll return the {refundedLabel} you spent.
        {!isPaidMember && (
          <>
            {' '}
            {features.isGreen ? (
              <Anchor component={Link} href={pricingHref} size="xs">
                Members
              </Anchor>
            ) : (
              <Anchor href={pricingHref} target="_blank" rel="noreferrer nofollow" size="xs">
                Members
              </Anchor>
            )}{' '}
            can use Blue Buzz on future mature generations, but a membership won&apos;t unlock this
            one.
          </>
        )}
      </Text>
    </>
  );
}

// Lazy-mounted so the GLB loader bundle only ships for users who actually
// toggle the inline preview on. The variant-aware wrapper handles
// switching between Base / Rigged / Animated / Walking / Running on its
// own; it falls through to Model3DViewer for the actual three.js mount.
const Model3DVariantViewerDynamic = dynamic(
  () =>
    import('~/components/Model3D/Viewer/Model3DVariantViewer').then((m) => m.Model3DVariantViewer),
  { ssr: false }
);

/**
 * Queue card body for 3D Model (polyGen) workflows.
 *
 * Renders the generator-provided thumbnail (an `ImageBlob` carried on the
 * polyGen step's output) and, on opt-in, an inline three.js viewer mounted
 * on the GLB URL. The viewer only mounts when the user toggles it on, so
 * the feed doesn't spin up N WebGL contexts unprompted.
 *
 * "Save 3D Model" lazily materializes a `Model3D` Draft from the workflow:
 * the server copies the orchestrator's expiring GLB / FBX blobs into our
 * S3 under `3d/`, ingests the thumbnail through the standard image
 * pipeline (NSFW / CSAM scan, real `Image` row), and writes the Draft +
 * `Model3DFile` rows — the same final write the moderator seed page uses.
 * After that we land the owner in `/3d-models/{id}/edit` to set name +
 * description (WYSIWYG) before publishing. No Image Post is created here;
 * that's a separate optional flow off the published 3D model page.
 */
function Model3DQueueCardOutputs({
  request,
  status,
  fbxOnly,
  pending,
  processing,
}: {
  request: WorkflowData;
  /** Workflow status as the card should present it — see `fbxOnlyDelivered` in QueueItem. */
  status: WorkflowStatus;
  /** See `isFbxOnlyDelivered`: no GLB to view and no preview render to wait for. */
  fbxOnly: boolean;
  pending: boolean;
  processing: boolean;
}) {
  const features = useFeatureFlags();
  const [viewerOpen, setViewerOpen] = useState(false);

  // PolyGen outputs flow through `formatStepOutputs` as `Model3DBlob`s —
  // one per generated mesh, with the GLB at `url`. Take the first such blob
  // across the workflow.
  const model3dBlob = request.steps
    .flatMap((s) => s.output)
    .find((blob) => blob?.type === 'model3d');
  const blob = model3dBlob?.type === 'model3d' ? model3dBlob : null;

  // Same NSFW gates as the image grid — the mesh inherits its rating from the
  // preview render server-side, so a mature result must resolve its block
  // (yellow-Buzz unlock / enable NSFW / site restriction) before the
  // thumbnail, viewer, or downloads are exposed.
  // An FBX-only mesh has no preview render, so it waits on its auto-thumbnail's rating.
  if (blob?.pendingRating) {
    return (
      <div
        className={clsx(classes.grid, {
          [classes.asSidebar]: !features.largerGenerationImages,
        })}
      >
        <TwCard className="flex aspect-square flex-col items-center justify-center gap-2 border p-3">
          <Loader size={24} />
          <Text c="dimmed" size="xs" align="center">
            Checking your 3D model…
          </Text>
        </TwCard>
      </div>
    );
  }

  if (blob?.blockedReason) {
    return (
      <div
        className={clsx(classes.grid, {
          [classes.asSidebar]: !features.largerGenerationImages,
        })}
      >
        {blob.blockedReason === 'siteRestricted' ? (
          <SiteRestrictedBlock />
        ) : (
          <BlockedBlocks
            blockedReasons={[blob.blockedReason]}
            workflowId={request.id}
            transactions={request.transactions}
            resources={request.resources}
          />
        )}
      </div>
    );
  }

  // Prefer the chained `model3DPreview` step's render (a controllable-angle 2D
  // preview). The preview step is `suppressOutput`, so its image only surfaces
  // here as the 3D card thumbnail — never as its own output card.
  const previewStep = request.steps.find((s) => s.$type === 'model3DPreview');
  const previewImage = previewStep?.output.find(
    (b): b is ImageBlob => b?.type === 'image' && b.available && !b.blockedReason
  );
  // While the preview step exists but hasn't reached a terminal status, keep
  // waiting on it — don't flash the lower-quality polyGen `thumbnail` and make
  // the card look done. Only fall back to the polyGen thumbnail once the
  // preview step is terminal (failed/expired/canceled/succeeded) or absent.
  const previewPending =
    !!previewStep &&
    !fbxOnly &&
    (!previewStep.status || !orchestratorCompletedStatuses.includes(previewStep.status));
  const thumbnailUrl =
    previewImage?.previewUrl ??
    previewImage?.url ??
    (previewPending ? null : blob?.thumbnailUrl) ??
    null;

  // GLB-only siblings the three.js viewer can mount; shared with the
  // full-screen lightbox so both render the same variant taxonomy.
  const viewableVariants: Model3DViewableVariant[] = blob ? getModel3DViewableVariants(blob) : [];

  const showSpinner = (pending || processing) && request.awaitingOutput;
  // Terminal failure states — workflow won't produce a thumbnail. The
  // orchestrator auto-refunds spent buzz on these, so surface that to the
  // user instead of the ambiguous "No preview available yet".
  const isFailed = status === 'failed' || status === 'expired' || status === 'canceled';
  const failureLabel =
    status === 'expired'
      ? 'Generation expired'
      : status === 'canceled'
      ? 'Generation canceled'
      : 'Generation failed';
  const isComplete = !pending && !processing && !isFailed;
  const refund = getRefundSummary(request.transactions);

  // Open the model full-screen. Local (non-routed) dialog, same pattern as
  // the image lightbox; the heavy three.js viewer lives inside the dialog
  // component so it only mounts when expanded.
  const handleExpand = () => {
    if (!blob) return;
    dialogStore.trigger({
      id: 'generated-model3d',
      component: Model3DLightbox,
      props: { blob },
    });
  };

  return (
    // Render inside the same responsive output grid as the image/video/audio
    // results so the 3D card occupies a single tile and sizes identically at
    // every breakpoint (and honors the largerGenerationImages sidebar layout).
    <div
      className={clsx(classes.grid, {
        [classes.asSidebar]: !features.largerGenerationImages,
      })}
    >
      <div className="flex w-full flex-col gap-2">
        <TwCard
          className="relative flex aspect-square items-center justify-center overflow-hidden border"
          style={{ minHeight: 240 }}
        >
          {viewerOpen && viewableVariants.length ? (
            <>
              {/* Variant-aware viewer — switches between Base / Rigged /
                Animated / Walking / Running via the wrapper's top-left
                Select. Walking and Running auto-play their embedded
                animations (AnimationMixer wired into Model3DViewer). The
                `compact` switch makes the viewer fill its parent TwCard
                instead of imposing min-h-[480px]. */}
              <Model3DVariantViewerDynamic
                variants={viewableVariants}
                compact
                className="size-full"
              />
              <Tooltip label="Expand to full screen" withinPortal position="left">
                <LegacyActionIcon
                  variant="filled"
                  color="dark"
                  radius="xl"
                  size="sm"
                  aria-label="Expand 3D viewer to full screen"
                  onClick={handleExpand}
                  style={{ position: 'absolute', top: 8, right: 44, zIndex: 2 }}
                >
                  <IconArrowsMaximize size={14} stroke={2} />
                </LegacyActionIcon>
              </Tooltip>
              <Tooltip label="Close 3D preview" withinPortal position="left">
                <LegacyActionIcon
                  variant="filled"
                  color="dark"
                  radius="xl"
                  size="sm"
                  aria-label="Close 3D preview"
                  onClick={() => setViewerOpen(false)}
                  style={{ position: 'absolute', top: 8, right: 8, zIndex: 2 }}
                >
                  <IconX size={14} stroke={2} />
                </LegacyActionIcon>
              </Tooltip>
            </>
          ) : thumbnailUrl ? (
            <>
              {/* size-full so the thumbnail fills the aspect-square card.
                The orchestrator-emitted thumbnail is square (1024×1024)
                so object-cover matches object-contain visually but
                guarantees full coverage on any future non-square sources. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={thumbnailUrl} alt="3D model thumbnail" className="size-full object-cover" />
              {viewableVariants.length > 0 && (
                <>
                  <Tooltip label="Expand to full screen" withinPortal position="left">
                    <LegacyActionIcon
                      variant="filled"
                      color="dark"
                      radius="xl"
                      size="sm"
                      aria-label="Expand 3D viewer to full screen"
                      onClick={handleExpand}
                      style={{ position: 'absolute', top: 8, right: 44, zIndex: 2 }}
                    >
                      <IconArrowsMaximize size={14} stroke={2} />
                    </LegacyActionIcon>
                  </Tooltip>
                  <Tooltip label="View in 3D" withinPortal position="left">
                    <LegacyActionIcon
                      variant="filled"
                      color="dark"
                      radius="xl"
                      size="sm"
                      aria-label="Open inline 3D viewer"
                      onClick={() => setViewerOpen(true)}
                      style={{ position: 'absolute', top: 8, right: 8, zIndex: 2 }}
                    >
                      <IconCube size={14} stroke={2} />
                    </LegacyActionIcon>
                  </Tooltip>
                </>
              )}
            </>
          ) : fbxOnly && isComplete ? (
            <div className="flex flex-col items-center gap-2 px-4 text-center">
              <IconCube size={32} stroke={1.5} className="text-dimmed" />
              <Text size="sm" fw={600}>
                FBX model ready
              </Text>
            </div>
          ) : showSpinner ? (
            <div className="flex flex-col items-center gap-2">
              <Loader size={24} />
              <Text c="dimmed" size="xs" align="center">
                Generating 3D model…
              </Text>
            </div>
          ) : isFailed ? (
            <div className="flex flex-col items-center gap-2 px-4 text-center">
              <IconAlertTriangleFilled size={24} className="text-red-5" />
              <Text size="sm" fw={600} c="red.4">
                {failureLabel}
              </Text>
              {refund && (
                <Text size="xs" c="dimmed">
                  {refund.text}
                </Text>
              )}
            </div>
          ) : (
            <Text c="dimmed" size="xs" align="center">
              No preview available yet
            </Text>
          )}
        </TwCard>

        {fbxOnly && isComplete && (
          <Text size="xs" c="dimmed">
            Quad meshes are delivered as FBX, which can&apos;t be previewed in the browser. Download
            it to open in Blender, Maya or another 3D tool.
          </Text>
        )}

        <Model3DOutputActions blob={blob} workflowId={request.id} isComplete={isComplete} />
      </div>
    </div>
  );
}
