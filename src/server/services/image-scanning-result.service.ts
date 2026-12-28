import type {
  ImageScanningJointAgeDetection,
  ImageScanningOutput,
  NsfwLevel,
} from '@civitai/orchestration-client';
import { orchestratorNsfwLevelMap } from '~/shared/constants/browsingLevel.constants';
import { logToAxiom } from '~/server/logging/client';
import {
  combineFrameAxes,
  readRatingAxes,
  type RatingAxes,
} from '~/server/services/image-nsfw-axes';
import {
  applyIngestionSideEffects,
  buildAndInsertScanTags,
  extractFailedSteps,
  loadImageForScan,
  logPerceptualHashMatch,
  markImageScanError,
  readJobFailureReason,
  resolveScanOutcome,
  sendIngestionSignal,
  type ScanLog,
} from '~/server/services/image-scan-pipeline';
import { settleImageScanJobQueue } from '~/server/services/job-queue.service';
import { computePerceptualHash } from '~/server/services/orchestrator/orchestrator.service';
import { recordImageScanningResult } from '~/server/services/scanner-audit.service';
import { recordScanLabelFlag } from '~/server/services/scan-label-flag.service';
import { bustPostCachesLazy } from '~/server/services/bust-post-caches-lazy';
import { evictHomeBlocksForImages } from '~/server/services/home-block-cache.service';
import { fanOutArticleImageUpdates } from '~/server/utils/webhook-debounce';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { NO_HUMAN_LABEL, skippedForNoHuman } from '~/server/services/search-upload-gate';
import type { AgeVerdict, ScanFrameFlags } from '~/server/utils/tag-rules';
import {
  extractedNoFrames,
  framesOfType,
  isFrameRepeatOf,
} from '~/server/services/scan-frame-repeats';

type RawRepeatStep = {
  $type?: string;
  input?: { template?: { $type?: string } };
  output?: { steps?: Array<{ $type?: string }> };
};

/** Whether a workflow was submitted with imageScanning, whatever state its steps ended in. */
export function isImageScanningWorkflow(steps: unknown[]) {
  return (steps as RawRepeatStep[]).some(
    (step) => step.$type === 'imageScanning' || isFrameRepeatOf(step, 'imageScanning')
  );
}

type Recognition = { label: string; score: number };

/** One image's scan, or a video's frames combined into one. */
export type ImageScanningResult = {
  nsfwLevel: NsfwLevel;
  tags: Record<string, number>;
  csam: boolean | null;
  ageDetections: ImageScanningJointAgeDetection[];
  minorDetected: boolean;
  /** The age classifier's verdict, one per frame. */
  ageFrames: AgeVerdict[];
  /** The flags the scan set, one entry per frame. */
  flagFrames: ScanFrameFlags[];
  /** Set when the orchestrator refuses the image; null when it passes. */
  blockedReason: string | null;
  aiRecognition?: Recognition;
  animeRecognition?: Recognition;
  perceptualHash?: string;
  /** Rating axes, when the rater that produces them ran. */
  axes?: RatingAxes;
};

type RawStep = { $type?: string; name?: string; status?: string; output?: unknown };

// wdTagging only ever returned general tags; the other categories would write tags no image had before.
const INGESTED_TAG_CATEGORIES = new Set(['general']);

export const AGE_OOD_PROBABILITY_LIMIT = 0.5;

const outOfDomain = (d: ImageScanningJointAgeDetection) =>
  d.isOod === true || (d.oodProbability ?? 0) > AGE_OOD_PROBABILITY_LIMIT || !!d.warning;

// Fails closed: a flag always counts. Zero detections read as clear only when the human recognizer
// ran and found no one; a detection the classifier could not judge, or anything else short of a
// completed run, is unknown.
function readAgeVerdict({
  jointAgeClassification: age,
  humanRecognition: human,
}: ImageScanningOutput): AgeVerdict {
  const verdict = {
    skipReason: age?.skipReason ?? null,
    minor: age?.minorDetected === true,
    child: age?.childDetected === true,
    personCount: (age?.detections ?? []).filter((d) => d.personDetected).length,
  };
  if (verdict.minor || verdict.child) return { state: 'ran', ...verdict };
  if (age && skippedForNoHuman(age, human)) return { state: 'no-person', ...verdict };
  const ran = !!age?.ran && !age.error && !(age.detections ?? []).some(outOfDomain);
  const noHuman = human?.ran === true && human.label === NO_HUMAN_LABEL;
  if (ran && ((age.detections ?? []).length > 0 || noHuman)) return { state: 'ran', ...verdict };
  return { state: 'unknown', ...verdict };
}

function readFrameFlags(output: ImageScanningOutput): ScanFrameFlags {
  const flags: ScanFrameFlags['flags'] = [];
  if (output.csam === true) flags.push('csam');
  if (output.jointAgeClassification?.minorDetected === true) flags.push('minor');
  if (output.jointAgeClassification?.childDetected === true) flags.push('child');
  const label = output.animeRecognition?.label?.trim().toLowerCase();
  return { flags, realistic: label ? label === 'real' : null };
}

function readScan(output: ImageScanningOutput, workflowId: string): ImageScanningResult {
  const { tagging, jointAgeClassification } = output;
  // An unmapped level ('na', or one added upstream) would write a rating with no NSFW level.
  // Not "invalid media…": classifyImageScanFailure reads that as permanent, and this is recoverable.
  if (orchestratorNsfwLevelMap[output.nsfwLevel] === undefined)
    throw new Error(`media rating unavailable (${output.nsfwLevel}) for workflow: ${workflowId}`);
  if (!tagging?.ran)
    throw new Error(`Incomplete workflow: ${workflowId}. Tagging did not run (${tagging?.status})`);

  const tags: Record<string, number> = {};
  for (const { tag, category, score } of tagging.tags) {
    if (INGESTED_TAG_CATEGORIES.has(category)) tags[tag] = Math.max(score, tags[tag] ?? 0);
  }

  return {
    nsfwLevel: output.nsfwLevel,
    tags,
    csam: output.csam ?? null,
    ageDetections: jointAgeClassification?.detections ?? [],
    minorDetected: !!jointAgeClassification?.minorDetected,
    ageFrames: [readAgeVerdict(output)],
    flagFrames: [readFrameFlags(output)],
    blockedReason: output.blockedReason || null,
    aiRecognition: output.aiRecognition,
    animeRecognition: output.animeRecognition,
    axes: readRatingAxes(output.ratingV2),
  };
}

const higher = (a?: Recognition, b?: Recognition) => (!a || (b && b.score > a.score) ? b : a);

// Every result is kept (a max or an OR per field), so a frame can only raise what the video reports.
function combineFrames(frames: ImageScanningResult[]): ImageScanningResult {
  const axes = combineFrameAxes(frames.map((frame) => frame.axes));
  const combined = frames.reduce((acc, frame) => {
    const tags = { ...acc.tags };
    for (const [tag, score] of Object.entries(frame.tags))
      tags[tag] = Math.max(score, tags[tag] ?? 0);
    return {
      nsfwLevel:
        orchestratorNsfwLevelMap[frame.nsfwLevel] > orchestratorNsfwLevelMap[acc.nsfwLevel]
          ? frame.nsfwLevel
          : acc.nsfwLevel,
      tags,
      csam: acc.csam || frame.csam ? true : acc.csam ?? frame.csam,
      ageDetections: [...acc.ageDetections, ...frame.ageDetections],
      minorDetected: acc.minorDetected || frame.minorDetected,
      ageFrames: [...acc.ageFrames, ...frame.ageFrames],
      flagFrames: [...acc.flagFrames, ...frame.flagFrames],
      blockedReason: acc.blockedReason ?? frame.blockedReason,
      aiRecognition: higher(acc.aiRecognition, frame.aiRecognition),
      animeRecognition: higher(acc.animeRecognition, frame.animeRecognition),
    };
  });
  return { ...combined, axes };
}

/**
 * Reads a succeeded imageScanning ingestion workflow: one `imageScanning` step for an image,
 * or a `repeat` of them over extracted frames for a video, plus the `mediaHash` step.
 * Throws when the workflow carries nothing usable.
 */
export function parseImageScanningSteps(workflowSteps: unknown[], workflowId: string) {
  const steps = workflowSteps as RawStep[];
  const perceptualHash = (
    steps.find((step) => step.$type === 'mediaHash')?.output as
      | { hashes?: { perceptual?: string } }
      | undefined
  )?.hashes?.perceptual;

  const single = steps.find((step) => step.$type === 'imageScanning')?.output;
  if (single) return { ...readScan(single as ImageScanningOutput, workflowId), perceptualHash };

  const frames = framesOfType(steps, 'imageScanning') as RawStep[];
  if (!frames.length || !frames.every((frame) => frame.output)) {
    // "Unscannable" classifies permanent, so the video is not resubmitted to extract nothing again.
    if (extractedNoFrames(steps))
      throw new Error(
        `Unscannable video: ${workflowId}. Every frame extraction returned no frames`
      );
    throw new Error(`Incomplete workflow: ${workflowId}. Missing imageScanning output`);
  }

  return {
    ...combineFrames(
      frames.map((frame) => readScan(frame.output as ImageScanningOutput, workflowId))
    ),
    perceptualHash,
  };
}

/** The scanner outputs a moderator label is later checked against; kept so they outlive the workflow. */
export function scanLabelSnapshot(scan: ImageScanningResult) {
  return {
    nsfwLevel: scan.nsfwLevel,
    csam: scan.csam,
    minorDetected: scan.minorDetected,
    ageDetections: scan.ageDetections.map(
      ({ ageBand, under13Probability, under18Probability, oodProbability, domain }) => ({
        ageBand,
        under13Probability,
        under18Probability,
        oodProbability,
        domain,
      })
    ),
    tags: scan.tags,
    aiRecognition: scan.aiRecognition,
    animeRecognition: scan.animeRecognition,
  };
}

export const IMAGE_SCANNING_LOG: ScanLog = {
  name: 'image-scanning-result',
  source: 'image-scanning-result.service',
};

type ScanErrorInput = Parameters<typeof markImageScanError>[0];

async function failScan(
  input: ScanErrorInput & {
    articleImageScanning: boolean;
    logType: 'warning' | 'error';
    message: string;
    stack?: string;
  }
) {
  const { articleImageScanning, logType, message, stack, ...error } = input;
  const { ignored, retryCount, mediaType, userId, ingestion, blockedFor, failureClass } =
    await markImageScanError(error);
  if (ignored) return;
  logToAxiom(
    {
      name: IMAGE_SCANNING_LOG.name,
      type: logType,
      message,
      source: IMAGE_SCANNING_LOG.source,
      stack,
      ...error,
      failureClass,
      mediaType,
      retryCount,
    },
    'webhooks'
  );
  await sendIngestionSignal({
    imageId: error.imageId,
    userId,
    ingestion: ingestion ?? ImageIngestionStatus.Error,
    blockedFor,
    log: IMAGE_SCANNING_LOG,
  });
  if (articleImageScanning) await fanOutArticleImageUpdates(error.imageId);
}

/** Core image scan processing for imageScanning workflows. */
export async function processImageScanningWorkflow({
  workflowId,
  status,
  steps,
  imageId,
  articleImageScanning = false,
  startedAt,
  completedAt,
}: {
  workflowId: string;
  status: string;
  steps: unknown[];
  imageId: number;
  articleImageScanning?: boolean;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
}) {
  if (status !== 'succeeded') {
    await failScan({
      workflowId,
      imageId,
      status,
      failureType:
        status === 'expired' ? 'expired' : status === 'canceled' ? 'canceled' : 'workflow-failed',
      failedSteps: extractFailedSteps(steps),
      reason: await readJobFailureReason(workflowId),
      articleImageScanning,
      logType: 'warning',
      message: `workflow not succeeded: ${status}`,
    });
    return;
  }

  let scan: ReturnType<typeof parseImageScanningSteps>;
  try {
    scan = parseImageScanningSteps(steps, workflowId);
  } catch (error) {
    await failScan({
      workflowId,
      imageId,
      status,
      failureType: 'unusable-result',
      failedSteps: extractFailedSteps(steps),
      reason: error instanceof Error ? error.message : 'Unknown error',
      articleImageScanning,
      logType: 'warning',
      message: 'succeeded workflow had no usable result',
    });
    return;
  }

  let image: Awaited<ReturnType<typeof loadImageForScan>>;
  let outcome: Awaited<ReturnType<typeof resolveScanOutcome>>;
  try {
    const pHash = computePerceptualHash(scan.perceptualHash);
    if (pHash) await logPerceptualHashMatch({ imageId, pHash, log: IMAGE_SCANNING_LOG });

    image = await loadImageForScan(imageId);
    const { prompt, negativePrompt } = (image.meta ?? {}) as {
      prompt?: string;
      negativePrompt?: string;
    };
    await buildAndInsertScanTags({
      imageId,
      wdTags: scan.tags,
      ratingLevel: scan.nsfwLevel,
      prompt,
    });
    outcome = await resolveScanOutcome({
      image,
      pHash,
      workflowId,
      prompt,
      negativePrompt,
      axes: scan.axes,
      ageFrames: scan.ageFrames,
      flagFrames: scan.flagFrames,
      log: IMAGE_SCANNING_LOG,
    });
  } catch (error) {
    // Deleted between submit and callback — no row to mark. The route ACKs it.
    if (error instanceof Error && error.message.startsWith('image not found')) throw error;
    await failScan({
      workflowId,
      imageId,
      status,
      failureType: 'processing-failed',
      failedSteps: extractFailedSteps(steps),
      reason: error instanceof Error ? error.message : 'Unknown error',
      articleImageScanning,
      logType: 'error',
      message: 'failed to process a succeeded workflow',
      stack: error instanceof Error ? error.stack : undefined,
    });
    return;
  }

  // The verdict is persisted; throwing now would 400 a finished webhook and make the
  // orchestrator re-run it.
  try {
    await settleImageScanJobQueue(imageId, outcome);
    await recordImageScanningResult({
      workflowId,
      imageId,
      scan,
      minorDecision: outcome.audit?.minorDecision,
      startedAt,
      completedAt,
    });
    if (articleImageScanning) await fanOutArticleImageUpdates(imageId);
    await applyIngestionSideEffects({ image, outcome });
  } catch (error) {
    logToAxiom(
      {
        name: IMAGE_SCANNING_LOG.name,
        type: 'error',
        message: 'side effects failed after the scan verdict was persisted',
        source: IMAGE_SCANNING_LOG.source,
        stack: error instanceof Error ? error.stack : undefined,
        reason: error instanceof Error ? error.message : 'Unknown error',
        imageId,
        workflowId,
        ingestion: outcome.ingestion,
      },
      'webhooks'
    );
    // Backstop: the in-pipeline showcase bust may not have run if an earlier step threw.
    if (image.postId) await bustPostCachesLazy(image.postId);
    // Likewise the home-block refresh, which never throws.
    if (outcome.ingestion === ImageIngestionStatus.Blocked)
      await evictHomeBlocksForImages({ imageIds: [image.id] });
  }

  // A label for moderators to verify, recorded after the verdict so it cannot change it.
  if (scan.blockedReason)
    await recordScanLabelFlag({
      imageId,
      source: 'orchestrator-scan',
      reason: scan.blockedReason,
      workflowId,
      flaggedAt: completedAt ? new Date(completedAt) : new Date(),
      snapshot: scanLabelSnapshot(scan),
    });

  await sendIngestionSignal({
    imageId,
    userId: image.userId,
    ingestion: outcome.ingestion,
    blockedFor: outcome.blockedFor,
    nsfwLevel: outcome.nsfwLevel,
    log: IMAGE_SCANNING_LOG,
  });
}
