import type {
  MediaHashStep,
  MediaHashStepTemplate,
  MediaHashType,
  Priority,
  WorkflowStepTemplateWritable,
  WorkflowTemplateWritable,
  XGuardModerationStepTemplate,
} from '@civitai/orchestration-client';
import { submitWorkflow } from '@civitai/orchestration-client';
import { randomUUID } from 'crypto';
import { withoutCallbacks } from '~/server/services/orchestrator/workflow-redaction';
import { Prisma } from '@prisma/client';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { dbRead, dbWrite } from '~/server/db/client';
import { env } from '~/env/server';
import { isSystemOrchestratorConfigured } from '~/server/services/orchestrator/system-token';
import type {
  MAINTENANCE_RESCAN_OP,
  SCAN_ONLY_RESCAN_OP,
} from '~/server/services/orchestrator/model-scan-ops';
import { isProd } from '~/env/other';
import { constants } from '~/server/common/constants';
import { logToAxiom, safeError } from '~/server/logging/client';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { isTrustedOrchestratorUrl } from '~/server/services/orchestrator/trusted-blob-url';
import { submitWorkflowWithRetry } from '~/server/services/orchestrator/workflows';
import { getRetryAfterSeconds } from '~/server/services/orchestrator/retry-after';
import { submitSongScan, submitVideoAudioScan } from '~/server/services/video-audio-scan.service';
import { submitRatingV2ShadowScan } from '~/server/services/rating-v2-shadow.service';
import { hashContent } from '~/server/services/entity-moderation.service';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { videoDurationSeconds } from '~/server/services/blocks/block-collection-item-fields';
import { probeVideoDimensions } from '~/server/services/video-dimensions';
import type { MediaType, ModelType } from '~/shared/utils/prisma/enums';
import { EntityModerationStatus, ModelHashType, ScanResultCode } from '~/shared/utils/prisma/enums';
import { modelFileScanAir } from '~/shared/utils/model-file-scan-air';
import {
  DeliveryWorkerError,
  StorageResolverError,
  isDefiniteNotFound,
  resolveDownloadUrl,
} from '~/utils/delivery-worker';
import {
  ImageIngestionUrlBlockedError,
  isAllowedImageScanUrl,
  normalizeImageScanUrl,
} from '~/server/utils/image-scan-url';

// Per-attempt backstop for the image-ingestion orchestrator SUBMIT (enqueue only —
// this returns a workflow id immediately, it does NOT wait for the scan to finish).
// Left unbounded, a submit whose socket the orchestrator accepts but never answers
// (the Siglip/wdTagging container-instability failure mode) hangs forever with no
// caller-side timeout. In the ingest-images cron that single hang stalls its send
// chunk and the whole run never completes — and because createJob only records
// duration/errors when the run settles, the killed run records nothing and re-loads
// the same stuck oldest-1000 rows every 5 min, so the backlog never drains. 15s sits
// well above the ~4.7s submit P99, so it fires only on the genuine hang tail; a fired
// timeout ends that attempt, and submitWorkflowWithRetry does NOT retry a real submit
// that timed out (it may have been accepted and still be in flight): the request
// returns no data and the image is recorded as a transient send failure for the next
// cron run. Mirrors the whatIf per-attempt backstop. Only applied when NOT `wait`ing
// (a caller that passes `wait` explicitly wants to block for the workflow, so we must
// not abort it early).
const IMAGE_INGEST_SUBMIT_ATTEMPT_TIMEOUT_MS = 15_000;

/**
 * The scan submit passes no `wait`, so this is an enqueue: the orchestrator accepts the workflow and
 * returns. Without a signal it inherits undici's 300s default, and every caller awaits it — the
 * upload response, and the import job inside its own lock. Sized like its sibling above rather than
 * to a measured P99, which nothing records for this call.
 *
 * A fired timeout throws, which every caller already treats as a transient failure: `scanRequestedAt`
 * stays null and `scanFilesFallbackJob` re-submits within five minutes.
 */
const MODEL_FILE_SCAN_SUBMIT_TIMEOUT_MS = 15_000;

const IMAGE_TAGGING_MODEL =
  'urn:air:siglip2:repository:huggingface:cella110n/cl_tagger_v2@b57909b8e9c63f71e208a26473e7aabdf45ed6b6.tar';
const IMAGE_TAGGING_THRESHOLD = 0.55;

/** Axiom `name` for a failed ingestion submit, per scan pipeline. */
export function imageIngestionLogName(useImageScanning: boolean) {
  return useImageScanning ? 'image-scanning-ingestion' : 'image-ingestion';
}

type MediaUrlRef = { $ref: string; path: string };

const VIDEO_FRAME_EXTRACTION = { frameRate: 1, uniqueThreshold: 0.9, maxFrames: 50 } as const;
const MAX_FRAMES_KEPT = 100;
const SHORT_CLIP_FRAME_RATE = 10;
// Keeps every frame: the extractor drops a frame only when it is MORE than uniqueThreshold similar
// to a kept one, or past maxFrames.
const KEEP_EVERY_FRAME = { uniqueThreshold: 1, maxFrames: MAX_FRAMES_KEPT } as const;
// A clip probed at or under this length keeps the 1fps extraction alone, unless its reported
// length is longer.
const SPREAD_MIN_DURATION_SECONDS = 100;
// ffmpeg can emit one frame past the count its rate asks for, so the spread asks for one fewer.
const SPREAD_FRAME_SAMPLES = MAX_FRAMES_KEPT - 1;
// With no measured duration, the spread covers at least this long.
const SCAN_FLOOR_SECONDS = 245;
// A reported length must pass the probed one by more than this to add coverage.
const REPORTED_LONGER_TOLERANCE_SECONDS = 1;
// The probe sits on the scan submit; past this the spread runs at the fallback spacing.
const SCAN_PROBE_DEADLINE_MS = 3_000;
// Bounds the spread for an implausible duration.
const SPREAD_MAX_DURATION_SECONDS = 60 * 60;
// A video with neither a probed nor a reported duration stops being resubmitted once its scan has
// been retried this many times: each attempt scans it at full coverage, so this bounds the cost.
// The ingest cron's own ceilings are getImageScanRetryLimit (image-scan-failure.ts).
const UNMEASURED_SCAN_RETRY_LIMIT = 3;

type FrameExtraction = { frameRate: number; uniqueThreshold: number; maxFrames: number };

const spreadRateOver = (seconds: number) =>
  SPREAD_FRAME_SAMPLES / Math.min(seconds, SPREAD_MAX_DURATION_SECONDS);

/**
 * Frame sampling for a video: the first extraction's input and the frameRates of the spreads it
 * needs. The reported length only ever widens coverage, since the probe may under-measure a stream.
 */
export function videoFrameSampling(
  durationSeconds: number | undefined,
  reportedSeconds?: number
): { first: FrameExtraction; spreadRates: number[] } {
  // Coverage out to a reported length past what is already sampled, added beside that sampling so
  // an inflated report cannot thin it.
  const coverageBeyond = (sampledSeconds: number) =>
    reportedSeconds !== undefined && reportedSeconds > sampledSeconds
      ? [spreadRateOver(reportedSeconds)]
      : [];
  if (durationSeconds === undefined || !Number.isFinite(durationSeconds) || durationSeconds <= 0)
    return {
      first: VIDEO_FRAME_EXTRACTION,
      spreadRates: [
        spreadRateOver(SCAN_FLOOR_SECONDS),
        // Unmeasured, the report alone can't bound the length: cover out to the longest video an
        // upload may be, or the report if it is longer.
        spreadRateOver(
          Math.max(constants.mediaUpload.maxVideoDurationSeconds, reportedSeconds ?? 0)
        ),
      ],
    };
  const coverage = coverageBeyond(
    Math.max(durationSeconds + REPORTED_LONGER_TOLERANCE_SECONDS, SPREAD_MIN_DURATION_SECONDS)
  );
  if (durationSeconds <= SPREAD_MIN_DURATION_SECONDS) {
    // Beside the usual passes, never in place of one, so a probe that under-reads a longer stream
    // keeps all of their coverage.
    const shortClip =
      durationSeconds < 1 / VIDEO_FRAME_EXTRACTION.frameRate ? [SHORT_CLIP_FRAME_RATE] : [];
    return coverage.length
      ? {
          first: { ...VIDEO_FRAME_EXTRACTION, ...KEEP_EVERY_FRAME },
          spreadRates: [...coverage, ...shortClip],
        }
      : { first: VIDEO_FRAME_EXTRACTION, spreadRates: shortClip };
  }
  return {
    first: VIDEO_FRAME_EXTRACTION,
    spreadRates: [spreadRateOver(durationSeconds), ...coverage],
  };
}

/**
 * The stored (uploader-reported) duration of a video, undefined when it can't be read, and how many
 * times its scan has been retried (0 when unknown, so an unread row is still scanned).
 */
async function storedVideoScanState(imageId: number) {
  try {
    // primary: the scan is submitted right after upload, before the replica may have the row.
    const image = await dbWrite.image.findUnique({
      where: { id: imageId },
      select: { metadata: true, scanJobs: true },
    });
    const retryCount = Number(
      (image?.scanJobs as { retryCount?: unknown } | null)?.retryCount ?? 0
    );
    return {
      reportedSeconds: videoDurationSeconds('video', image?.metadata),
      retryCount: Number.isFinite(retryCount) ? retryCount : 0,
    };
  } catch {
    return { reportedSeconds: undefined, retryCount: 0 };
  }
}

/**
 * The video's duration as the orchestrator's ffprobe measures it (undefined when the probe has no
 * answer), and the uploader-reported duration.
 */
async function probedVideoDuration(imageId: number, url: string) {
  const startedAt = Date.now();
  const [probed, { reportedSeconds, retryCount }] = await Promise.all([
    // A probe error leaves the spread at its fallback spacing; it never fails the scan submit.
    probeVideoDimensions(url, { deadlineMs: SCAN_PROBE_DEADLINE_MS }).catch(() => null),
    storedVideoScanState(imageId),
  ]);
  const probedSeconds = probed?.duration;
  void logToAxiom({
    type: 'info',
    name: 'video-scan-probed-duration',
    imageId,
    durationMs: Date.now() - startedAt,
    payload: { probedSeconds: probedSeconds ?? null, reportedSeconds: reportedSeconds ?? null },
  });
  return { probedSeconds, reportedSeconds, retryCount };
}

function imageScanSteps({
  mediaUrl,
  metadata,
  priority,
  useImageScanning,
}: {
  mediaUrl: MediaUrlRef;
  metadata: Record<string, unknown>;
  priority: Priority;
  useImageScanning: boolean;
}) {
  if (useImageScanning)
    return [
      { $type: 'imageScanning', name: 'scan', metadata, priority, input: { image: mediaUrl } },
    ];

  return [
    {
      $type: 'wdTagging',
      name: 'tags',
      metadata,
      priority,
      input: { mediaUrl, model: IMAGE_TAGGING_MODEL, threshold: IMAGE_TAGGING_THRESHOLD },
    },
    {
      $type: 'mediaRating',
      name: 'rating',
      metadata,
      priority,
      input: {
        mediaUrl,
        engine: 'civitai',
        includeAgeClassification: true,
        includeAIRecognition: false,
        includeFaceRecognition: false,
        includeAnimeRecognition: false,
      },
    },
  ];
}

/**
 * Scans a consumer blob and takes the same perceptual hash as image ingestion: no Image row, no
 * callback. The caller reads the result with getWorkflow. Returns the workflow id, or undefined when the submit failed.
 */
export async function submitSearchUploadScan({ blobUrl }: { blobUrl: string }) {
  // Backstop: the caller has already checked it is an uploaded blob; nothing else is scanned here.
  if (!isTrustedOrchestratorUrl(blobUrl))
    throw new Error('search upload scan refused: not an orchestrator blob'); // never the URL
  const body: WorkflowTemplateWritable = {
    externalId: randomUUID(),
    metadata: { searchUpload: true },
    arguments: {},
    currencies: [],
    steps: [
      { $type: 'imageScanning', name: 'scan', priority: 'normal', input: { image: blobUrl } },
      {
        $type: 'mediaHash',
        name: 'hash',
        priority: 'normal',
        input: { mediaUrl: blobUrl, hashTypes: ['perceptual'] },
      },
    ],
  };
  const result = await submitWorkflowWithRetry(
    { client: internalOrchestratorClient, body },
    { perAttemptTimeoutMs: IMAGE_INGEST_SUBMIT_ATTEMPT_TIMEOUT_MS, source: 'imageIngest' as const }
  );
  return result.data?.id ?? undefined;
}

export async function createImageIngestionRequest({
  imageId,
  url,
  callbackUrl,
  wait,
  priority = 'normal',
  type = 'image',
  operatorInitiated = false,
}: {
  imageId: number;
  url: string;
  callbackUrl?: string;
  wait?: number;
  priority?: Priority;
  type?: MediaType;
  /** Set by server code only: a moderator's rescan or manual ingest, never resubmission by the cron. */
  operatorInitiated?: boolean;
}) {
  // 🔴 This is the funnel for the image-scan INGESTION path. `getEdgeUrl` forwards
  // absolute http(s)/blob: URLs through unmodified, so without this guard every path that
  // reaches `Image.url` from caller input (comics procs, article content media nodes, …)
  // is an SSRF primitive. `ingestImage` pre-checks the same predicate so it can route the
  // rejection through the submit-failure machinery; this throw is the backstop for direct
  // callers.
  //
  // It is not the only place a caller-supplied URL reaches a fetcher, and the others are
  // now on this same predicate rather than left ungated: `getPerceptualHash` below,
  // `resizeBadgeImage` (product-badge.service.ts) and `validateArtwork`
  // (creator-shop.service.ts — a fetch from the WEB pod, not the orchestrator). The full
  // ledger is asserted by `media-fetch-funnel-ledger.test.ts`, which fails when a new
  // funnel appears un-gated, so do not maintain that list by hand here.
  if (!isAllowedImageScanUrl(url)) throw new ImageIngestionUrlBlockedError(url);
  if (type === 'audio') {
    // A song has no frames to extract or tags to read: its own workflow, with its own callback.
    const result = await submitSongScan({
      imageId,
      mediaUrl: getEdgeUrl(normalizeImageScanUrl(url), { type }),
      priority,
    });
    const response = 'response' in result ? result.response : undefined;
    if (!result.data)
      logToAxiom({
        type: 'error',
        name: imageIngestionLogName(false),
        imageId,
        url,
        attempts: result.attempts,
        responseStatus: response?.status,
        error: safeError('error' in result ? result.error : undefined),
      });
    return {
      data: result.data,
      body: 'body' in result ? result.body : undefined,
      error: 'error' in result ? result.error : undefined,
      status: response?.status,
      retryAfter: getRetryAfterSeconds(response),
      useImageScanning: false,
    };
  }

  const metadata = { imageId };
  // Submit the NORMALIZED form: an absolute url goes out as its parsed `href`, so the host
  // this guard validated is the host a downstream RFC-3986 client resolves.
  const edgeUrl = getEdgeUrl(normalizeImageScanUrl(url), { type });
  // Idempotency key: if a submit returns 500 but actually created the workflow
  // server-side, re-submitting with the same `externalId` returns the existing
  // workflow instead of duplicating it (orchestrator dedupes on (userId, externalId)).
  const externalId = randomUUID();
  const useImageScanning = await isFlipt(
    FLIPT_FEATURE_FLAGS.IMAGE_INGESTION_IMAGE_SCANNING,
    String(imageId)
  );
  const mediaUrl = { $ref: '$arguments', path: 'mediaUrl' };
  const durations = type === 'video' ? await probedVideoDuration(imageId, url) : undefined;
  if (
    durations &&
    !operatorInitiated &&
    durations.probedSeconds === undefined &&
    durations.reportedSeconds === undefined &&
    durations.retryCount >= UNMEASURED_SCAN_RETRY_LIMIT
  )
    // The reason classifies permanent, so the ingest cron stops resubmitting.
    return {
      data: undefined,
      body: undefined,
      error: new Error(
        `unscannable: no measurable duration after ${durations.retryCount} scan attempts`
      ),
      status: undefined,
      retryAfter: undefined,
      useImageScanning,
    };
  const sampling = durations
    ? videoFrameSampling(durations.probedSeconds, durations.reportedSeconds)
    : undefined;
  const spreadSteps = (sampling?.spreadRates ?? []).map((frameRate, i) => ({
    name: i === 0 ? 'videoFramesSpread' : 'videoFramesCoverage',
    frameRate,
  }));
  const frameScanRepeats = (frameStep: string) =>
    imageScanSteps({
      mediaUrl: { $ref: 'frame', path: 'url' },
      metadata,
      priority,
      useImageScanning,
    }).map((template) => ({
      $type: 'repeat',
      input: { for: { $ref: frameStep, path: 'output.frames', as: 'frame' }, template },
    }));

  const steps =
    type === 'image'
      ? [
          ...imageScanSteps({ mediaUrl, metadata, priority, useImageScanning }),
          {
            $type: 'mediaHash',
            name: 'hash',
            metadata,
            priority,
            input: { mediaUrl, hashTypes: ['perceptual'] },
          },
        ]
      : [
          {
            $type: 'videoFrameExtraction',
            name: 'videoFrames',
            metadata,
            priority,
            input: { videoUrl: mediaUrl, ...(sampling?.first ?? VIDEO_FRAME_EXTRACTION) },
          },
          ...frameScanRepeats('videoFrames'),
          ...spreadSteps.flatMap(({ name, frameRate }) => [
            {
              $type: 'videoFrameExtraction',
              name,
              metadata,
              priority,
              input: {
                videoUrl: mediaUrl,
                ...VIDEO_FRAME_EXTRACTION,
                ...KEEP_EVERY_FRAME,
                frameRate,
              },
            },
            ...frameScanRepeats(name),
          ]),
        ];

  const body: WorkflowTemplateWritable = {
    externalId,
    metadata,
    arguments: {
      mediaUrl: edgeUrl,
    },
    currencies: [],
    // mediaRating still sends its old input (`mediaUrl` and `engine`, without the newer required
    // `include*` flags), which the typed input does not describe, so these steps are asserted.
    steps: steps as unknown as WorkflowStepTemplateWritable[],
    callbacks: callbackUrl
      ? [
          {
            url: `${callbackUrl}`,
            // Job-level failure events (job:failed/expired/canceled) carry the
            // human `reason` (e.g. "Failed to create container…", "…500 (Internal
            // Server Error)") that workflow-level events + getWorkflow don't expose.
            // The webhook stashes it so the terminal workflow event can classify
            // the failure. Success path is unaffected — no job:succeeded here.
            type: [
              'workflow:succeeded',
              'workflow:failed',
              'workflow:expired',
              'workflow:canceled',
              'job:failed',
              'job:expired',
              'job:canceled',
            ],
          },
        ]
      : undefined,
  };

  // Re-submit transient infra failures (5xx / no-response), reusing the same
  // `externalId` so a 500 that actually created the workflow isn't duplicated.
  const submitStartedAt = Date.now();
  const result = await submitWorkflowWithRetry(
    {
      client: internalOrchestratorClient,
      query: wait ? { wait } : undefined,
      body,
    },
    // `source` labels every submit metric this call produces. Image ingestion is the ONE submit funnel
    // that calls the retry wrapper directly instead of going through `submitWorkflow`, so without this
    // label its submits would be indistinguishable from the generate leg on the shared histogram — and
    // that histogram exists specifically to be compared against generateFromGraph's own wall time.
    {
      ...(wait ? {} : { perAttemptTimeoutMs: IMAGE_INGEST_SUBMIT_ATTEMPT_TIMEOUT_MS }),
      source: 'imageIngest' as const,
    }
  );
  const { data, response, attempts } = result;
  // `error` isn't present on every member of the result union — narrow with `in`.
  const error = 'error' in result ? result.error : undefined;

  const serverTiming = response?.headers.get('Server-Timing') ?? null;

  // Not awaited: the shadow audio scan must not slow or fail the visual submit.
  if (data && type === 'video' && callbackUrl)
    void submitVideoAudioScan({ imageId, mediaUrl: edgeUrl, priority });
  // Not awaited: the shadow scan must not slow or fail the main submit. Its URL is the main scan's.
  if (data && type === 'image' && callbackUrl)
    void submitRatingV2ShadowScan({ imageId, mediaUrl: edgeUrl }).catch((error) =>
      logToAxiom({
        type: 'error',
        name: imageIngestionLogName(useImageScanning),
        imageId,
        error: safeError(new Error('rating-v2 shadow submit failed', { cause: error })),
      })
    );

  if (!data) {
    logToAxiom({
      type: 'error',
      name: imageIngestionLogName(useImageScanning),
      imageId,
      url,
      externalId,
      attempts,
      responseStatus: response?.status,
      serverTiming,
      // JSON.stringify(new Error()) is `{}` — Error carries no enumerable own
      // properties — so logging the error directly recorded nothing at all, and
      // a no-response submit is exactly the case where its name is the whole
      // diagnosis (an abort is not a connection reset).
      error: safeError(error),
      // Wall time across every attempt. Distinguishes three per-attempt aborts
      // (~45s) from a fast rejection, which the attempt count alone does not.
      elapsedMs: Date.now() - submitStartedAt,
    });
  }

  return {
    data,
    // The request as sent, callbacks included: it must never reach a client unredacted.
    body,
    error,
    status: response?.status,
    retryAfter: getRetryAfterSeconds(response),
    useImageScanning,
  };
}

const PERCEPTUAL_HASH_WAIT_SECONDS = 30;
// A `wait: 30` request still unanswered at 45s is a socket the orchestrator
// accepted and abandoned; without this the promise never settles, leaking a
// pending write-path hash and permanently occupying a backfill slot.
const PERCEPTUAL_HASH_ABORT_MS = 45_000;

export function computePerceptualHash(perceptual?: string) {
  if (!perceptual) return undefined;
  return BigInt.asIntN(64, BigInt('0x' + perceptual));
}

/**
 * Perceptual hash for an arbitrary image, without creating an `Image` row.
 *
 * Submits a one-step `mediaHash` workflow and blocks for the result rather than
 * routing through the scan-result webhook, which can only address images by id.
 *
 * Results are comparable ONLY to other hashes produced by this same `mediaHash`
 * step. Most `Image.pHash` rows predate it and came from a different algorithm —
 * comparing across the two yields ~32-bit Hamming distances (i.e. noise) with no
 * error to signal it. Verified against prod: same-lane rows matched exactly,
 * legacy rows were uncorrelated.
 *
 * Returns the raw hex the orchestrator produced, or `undefined` on any failure —
 * a hash is a signal, not a gate, so callers persist what they get and leave the
 * rest for a sweep. An all-zero hash is a legitimate result (a flat or
 * mostly-transparent image), so test against `undefined`, not falsiness.
 *
 * `hashType` selects the lane. Widths and algorithms differ between lanes and
 * their outputs are not comparable, so whatever a caller stores it must also
 * record which lane produced it.
 */
export async function getPerceptualHash(
  url: string,
  hashType: MediaHashType = 'perceptual'
): Promise<string | undefined> {
  // 🔴 Same SSRF boundary as `createImageIngestionRequest` above, and it is reached from a
  // LOWER rung than that one: `queueCosmeticPerceptualHash` is called from
  // creator-shop's submit path (any signed-in user with the `creatorShop` flag), and the
  // `cosmetic-phash-sweep` cron replays whatever was stored in `Cosmetic.data.url`, so an
  // off-allowlist URL that got persisted once is re-submitted on a schedule.
  //
  // Unlike the ingestion funnel this returns `undefined` rather than throwing: every other
  // failure here is already soft ("a hash is a signal, not a gate" — see the docblock), and
  // the sweep counts a thrown error as a dead row it will retry forever. A refusal is
  // logged so it is not a silent zero.
  if (!isAllowedImageScanUrl(url)) {
    logToAxiom({
      type: 'error',
      name: 'perceptual-hash',
      message: 'Refusing to hash an off-allowlist media url',
      reason: 'url-not-allowed',
      url,
    }).catch(() => null);
    return undefined;
  }

  // The old `url.startsWith('http') ? url : getEdgeUrl(url, …)` ternary was a no-op —
  // `getEdgeUrl` forwards a passthrough src unmodified on exactly that predicate — and it
  // was a fourth open-coded spelling of it. Submit the NORMALIZED form for the same reason
  // `createImageIngestionRequest` does: the host this guard validated is then the host a
  // downstream RFC-3986 client resolves.
  const mediaUrl = getEdgeUrl(normalizeImageScanUrl(url), { type: 'image' });

  // getEdgeUrl drops a missing NEXT_PUBLIC_IMAGE_LOCATION from the join instead
  // of failing, yielding a relative path the orchestrator can't fetch. Outside
  // Next (a script importing this) that env can be unset, and every call would
  // otherwise fail one orchestrator round-trip at a time with nothing to read.
  if (!mediaUrl.startsWith('http')) {
    logToAxiom({
      type: 'error',
      name: 'perceptual-hash',
      message: `Refusing to hash a relative media url (${mediaUrl}) — NEXT_PUBLIC_IMAGE_LOCATION is unset`,
      url,
    }).catch(() => null);
    console.error(
      `[perceptual-hash] NEXT_PUBLIC_IMAGE_LOCATION is unset; resolved "${url}" to "${mediaUrl}"`
    );
    return undefined;
  }

  try {
    const { data } = await submitWorkflow({
      client: internalOrchestratorClient,
      query: { wait: PERCEPTUAL_HASH_WAIT_SECONDS },
      signal: AbortSignal.timeout(PERCEPTUAL_HASH_ABORT_MS),
      body: {
        tags: ['perceptual-hash'],
        currencies: [],
        steps: [
          {
            $type: 'mediaHash',
            input: { mediaUrl, hashTypes: [hashType] },
          } as MediaHashStepTemplate,
        ],
      },
    });

    // A `wait` that elapses returns 202 with the workflow still running, so an
    // unfinished step is indistinguishable from a failed one here — both are
    // "no hash yet".
    const step = data?.steps?.[0] as MediaHashStep | undefined;
    if (data?.status !== 'succeeded' || step?.status !== 'succeeded') return undefined;

    const hex = step.output?.hashes?.[hashType];
    return hex ? hex.toLowerCase() : undefined;
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'perceptual-hash',
      url,
      error: error instanceof Error ? error.message : String(error),
    }).catch(() => null);
    return undefined;
  }
}

export type XGuardLabelOverride = {
  label: string;
  action: string;
  threshold: number;
  policy: string;
};

/**
 * Overrides are part of what was scanned, so they belong in the dedup key: the check below
 * answers a request from an earlier workflow scored under whatever policy was in force
 * then, and leaving them out answers the first request under a new policy with the old
 * one's verdict. Empty when absent, so hashes already written stay valid.
 */
function labelOverrideHashSuffix(overrides: XGuardLabelOverride[] | undefined) {
  if (!overrides?.length) return '';
  const canonical = overrides
    .map((o) => [o.label, o.action, o.threshold, o.policy].join('\u0001'))
    .sort()
    .join('\u0002');
  return `\u0000${canonical}`;
}

type XGuardModerationArgs = {
  /**
   * Optional entity reference. When present, the webhook updates
   * `EntityModeration` and dispatches the entity-type handler. When omitted
   * (e.g. ad-hoc generator-prompt scans with no persistent entity), only the
   * audit-write path runs.
   */
  entityType?: string;
  entityId?: number;
  /** A shadow-evaluation marker carried on the workflow metadata; the webhook routes on it. */
  shadow?: Record<string, unknown>;
  /** Optional. When present, the moderator-review UI can link the scanned
   * content to a user for follow-up investigation. Travels on workflow
   * metadata only — not stored in the ClickHouse audit table. */
  userId?: number;
  labels?: string[];
  /** Per-label policy/threshold/action overrides for this single request.
   * Merges with the orchestrator's default registry. Lets a debug path
   * or a single surface run a candidate policy
   * without editing the registry every text consumer shares. */
  labelOverrides?: XGuardLabelOverride[];
  /** Override the default audit-result callback URL. Omit to use the standard
   * `/api/webhooks/text-moderation-result` endpoint (which is what makes audit
   * rows land in `scanner_label_results`). Pass `null` to suppress the
   * callback entirely — only useful for synchronous-wait callers that handle
   * the audit write themselves (e.g. `/api/admin/test`). */
  callbackUrl?: string | null;
  wait?: number;
  priority?: Priority;
  /**
   * When true, the webhook handler will persist this scan's results to the
   * scanner audit store (ClickHouse + Postgres review tables) for prompt
   * tuning. Default false. Plumbed through workflow metadata so the webhook
   * doesn't need any other signal.
   */
  recordForReview?: boolean;
  /**
   * Skip the contentHash dedup check and always submit a fresh workflow.
   * Default false. Pass `true` for moderator-initiated rescans where the
   * previous verdict shouldn't be reused even though the content hasn't
   * changed (e.g. `rescanArticle`, manual rechecks after policy updates).
   * Only meaningful when `entityType` + `entityId` are set.
   */
  forceRescan?: boolean;
  /**
   * A fresh submit, not a retry: reset the row's retry budget. Without it a row the retry cron
   * parked at its cap stays excluded, so a lost callback for this workflow is never retried.
   */
  rearmRetries?: boolean;
} & (
  | { mode: 'text'; content: string }
  /** Rates `content`'s language 0-2 (`languageLevel`); never blocks, and asks no labels. */
  | { mode: 'profanity'; content: string }
  | {
      mode: 'prompt';
      positivePrompt: string;
      negativePrompt?: string;
      instructions?: string;
    }
);

export async function createXGuardModerationRequest(args: XGuardModerationArgs) {
  const {
    entityType,
    entityId,
    userId,
    labels,
    labelOverrides,
    callbackUrl,
    wait,
    priority = 'normal',
    recordForReview = false,
    rearmRetries = false,
  } = args;

  // Default callback fires the standard text-moderation webhook, which is
  // what triggers `recordXGuardScanFromWorkflow`. Callers can override the URL
  // or pass `null` to skip the callback entirely.
  const effectiveCallbackUrl =
    callbackUrl === undefined
      ? env.TEXT_MODERATION_CALLBACK ??
        `${env.NEXTAUTH_URL}/api/webhooks/text-moderation-result?token=${env.WEBHOOK_TOKEN}`
      : callbackUrl;

  const metadata: Record<string, unknown> = {
    ...(args.shadow && { shadow: args.shadow }),
    mode: args.mode,
    recordForReview,
    version: '1',
  };
  if (entityType) metadata.entityType = entityType;
  if (entityId !== undefined) metadata.entityId = entityId;
  if (userId !== undefined) metadata.userId = userId;

  // contentHash dedup: skip the orchestrator round-trip when this entity
  // already has a Succeeded EM row for the same content. Authors save
  // articles multiple times per lifecycle (draft, edits, publish, metadata
  // tweaks) — without this guard, every save burns an audit. Wildcards get
  // the same treatment for free.
  //
  // Guards:
  //   - `existing.status === Succeeded`: don't skip on Pending (might be
  //     stuck in flight) or terminal failures (we want to retry those).
  //   - `existing.contentHash === currentHash`: content actually unchanged.
  //   - `existing.workflowId`: backfilled rows have null workflowIds and we
  //     can't return a meaningful id from those; treat as cache miss.
  //   - `!forceRescan`: caller-side escape hatch for moderator-initiated
  //     rechecks (`rescanArticle`, policy-version-bump rescans, etc.).
  const contentHash =
    args.mode === 'text'
      ? hashContent(args.content + labelOverrideHashSuffix(labelOverrides))
      : args.mode === 'profanity'
      ? hashContent(args.content)
      : undefined;
  if (!args.forceRescan && entityType && entityId !== undefined && contentHash) {
    const existing = await dbRead.entityModeration.findUnique({
      where: { entityType_entityId: { entityType, entityId } },
      select: { status: true, contentHash: true, workflowId: true },
    });
    if (
      existing?.status === EntityModerationStatus.Succeeded &&
      existing.contentHash === contentHash &&
      existing.workflowId
    ) {
      // Return a stand-in shaped like `submitWorkflow`'s data so callers
      // (which only read `.id`) see no difference between a fresh submission
      // and a cache hit.
      return { id: existing.workflowId } as Awaited<ReturnType<typeof submitWorkflow>>['data'];
    }
  }

  // Pass `labels` through as a filter so the orchestrator only evaluates the
  // ones we ask about. Policies + thresholds + actions are owned orchestrator-
  // side; per-label policyHash comes back on each result and is what we record
  // as the per-label `version` column in the audit log.
  const input =
    args.mode === 'profanity'
      ? {
          mode: 'profanity' as const,
          text: args.content,
          storeFullResponse: false,
          includeReasoning: false,
        }
      : args.mode === 'text'
      ? {
          mode: 'text' as const,
          text: args.content,
          labels,
          labelOverrides,
          storeFullResponse: false,
          includeReasoning: false,
        }
      : {
          mode: 'prompt' as const,
          positivePrompt: args.positivePrompt,
          negativePrompt: args.negativePrompt ?? null,
          instructions: args.instructions ?? null,
          labels,
          labelOverrides,
          storeFullResponse: false,
          includeReasoning: false,
        };

  // The orchestrator submit can either return `{ data: null, error }` for a
  // controlled failure (4xx/5xx surfaced through the client) or throw for an
  // uncontrolled one (network timeout, DNS, etc.). Both are equivalent from
  // our perspective — "no workflow created" — so we normalize via try/catch
  // and let the unified branch below write the terminal Failed state. If we
  // let the throw escape, the EM upsert never runs and the row stays in
  // whatever pre-submit state it had (Pending+NULL in the retry-cron path),
  // which leaks rows that look like stuck in-flight workflows.
  let data: Awaited<ReturnType<typeof submitWorkflow>>['data'] = undefined;
  let response: Awaited<ReturnType<typeof submitWorkflow>>['response'] | undefined;
  let error: unknown = null;
  try {
    const result = await submitWorkflow({
      client: internalOrchestratorClient,
      query: wait ? { wait } : undefined,
      body: {
        metadata,
        currencies: [],
        steps: [
          {
            $type: 'xGuardModeration',
            name: `${args.mode}Moderation`,
            metadata,
            priority,
            input,
          } as XGuardModerationStepTemplate,
        ],
        callbacks: effectiveCallbackUrl
          ? [
              {
                url: effectiveCallbackUrl,
                type: [
                  'workflow:succeeded',
                  'workflow:failed',
                  'workflow:expired',
                  'workflow:canceled',
                ],
              },
            ]
          : undefined,
      },
    });
    data = result.data;
    response = result.response;
    error = result.error;
  } catch (e) {
    error = e;
  }

  const serverTiming = response?.headers?.get('Server-Timing');
  const submitSucceeded = !!data?.id;

  if (!submitSucceeded) {
    logToAxiom({
      type: 'error',
      name: 'xguard-moderation',
      mode: args.mode,
      entityType,
      entityId,
      responseStatus: response?.status,
      serverTiming,
      error: error instanceof Error ? error.message : error,
    });
  }

  // Centralized EntityModeration bookkeeping. The success path writes
  // Pending with the new workflowId in one statement; the failure path
  // writes a terminal Failed status with retryCount incremented so the
  // existing `retry-failed-text-moderation` cron picks it up with backoff
  // and respects the 9-retry cap.
  //
  // Gated on (entityType, entityId): ad-hoc scans (e.g. the prompt shadow
  // scan from orchestration-new.service.ts which passes entityType='prompt'
  // with no entityId) get no EM row, matching prior behavior.
  // On submit success, write Pending with the new workflow id and reset
  // the result fields (preparing for the new workflow's callback). On
  // submit failure, write Failed with retryCount incremented so the retry
  // cron's terminal-failure branch picks it up with backoff and respects
  // the 9-retry cap. The result fields are left alone in the failure
  // branch — preserving any prior verdict until the rescan lands.
  if (entityType && entityId !== undefined) {
    const workflowId = submitSucceeded ? data?.id ?? null : null;
    const status = submitSucceeded ? EntityModerationStatus.Pending : EntityModerationStatus.Failed;
    await dbWrite.entityModeration
      .upsert({
        where: { entityType_entityId: { entityType, entityId } },
        create: {
          entityType,
          entityId,
          workflowId,
          contentHash,
          status,
          ...(submitSucceeded ? {} : { retryCount: 1 }),
        },
        update: {
          workflowId,
          contentHash,
          status,
          ...(submitSucceeded
            ? {
                blocked: null,
                triggeredLabels: [],
                result: Prisma.JsonNull,
                ...(rearmRetries ? { retryCount: 0 } : {}),
              }
            : { retryCount: rearmRetries ? 1 : { increment: 1 } }),
        },
      })
      .catch((e) =>
        logToAxiom({
          type: 'error',
          name: 'xguard-moderation',
          message: `failed to upsert EntityModeration on submit ${
            submitSucceeded ? 'success' : 'failure'
          }`,
          entityType,
          entityId,
          workflowId,
          error: e instanceof Error ? e.message : String(e),
        }).catch(() => undefined)
      );
  }

  return withoutCallbacks(data);
}

/**
 * Thrown by createModelFileScanRequest when submission can't proceed. The
 * `code` lets callers branch their recovery:
 *   - 'not-found': pre-flight download-URL resolution failed twice AND the retry
 *     failed with an absence status (404/410) reported by the authority that can
 *     actually see the file — i.e. absence was positively established. Caller may mark ModelFile.exists=false to exit the scan retry loop.
 *     🔴 That tombstone is PERMANENT and also permanently exempts the file from
 *     scanning, so this code must mean "absence was proven", never "we could not
 *     ask". It is emitted only via `isDefiniteNotFound`.
 *   - 'transient': submitWorkflow itself failed (5xx, network, auth, etc.), OR
 *     pre-flight failed in any way that does not prove absence. Caller should
 *     leave `exists` alone and rely on retry.
 *
 * Why pre-flight (not orchestrator response): submitWorkflow only enqueues —
 * orchestrator validates the AIR-fetchable file later, asynchronously, in
 * the workflow steps themselves. There's no synchronous "file missing"
 * signal at submit time. So we mirror legacy `requestScannerTasks`: resolve
 * the download URL ourselves before submitting, and treat resolution failure
 * as the file-gone signal.
 */
export class ModelFileScanSubmissionError extends Error {
  constructor(
    message: string,
    public readonly code: 'not-found' | 'transient',
    public readonly status?: number,
    public readonly orchestratorMessages?: string[],
    /** Seconds from a 429's Retry-After. */
    public readonly retryAfter?: number
  ) {
    super(message);
    this.name = 'ModelFileScanSubmissionError';
  }
}

export async function createModelFileScanRequest({
  fileId,
  modelVersionId,
  modelId,
  modelType,
  baseModel,
  url,
  preflight = true,
  priority = 'normal',
  op,
  expectedSha256,
}: {
  fileId: number;
  modelVersionId: number;
  modelId: number;
  modelType: ModelType;
  baseModel: string;
  /** S3 URL for the file. Used by the pre-flight download-URL resolver to
   * confirm the file exists before submitting a workflow. */
  url: string;
  /** Default true. Pass false from `createFileHandler` (inline post-upload)
   * to avoid a possible 60s sync-lag retry blocking the upload response —
   * the file just landed, so existence is near-certain, and if it really
   * is missing the 5-min `scanFilesFallbackJob` will catch and tombstone it. */
  preflight?: boolean;
  priority?: Priority;
  /** Read back from the workflow, never from the callback, so only a submitter can set it. */
  op?: typeof SCAN_ONLY_RESCAN_OP | typeof MAINTENANCE_RESCAN_OP;
  /** Required with MAINTENANCE_RESCAN_OP: the SHA256 the served file must hash to. */
  expectedSha256?: string;
}) {
  if (op === 'maintenance-rescan' && !expectedSha256)
    throw new Error('A maintenance rescan needs the expected SHA256');

  // Dev skip: only when BOTH (a) we're in non-prod AND (b) no token is
  // configured. In prod a missing token MUST surface as a real submitWorkflow
  // failure — we never silently fake-success virus scans. In non-prod with a
  // configured token, we still want real submissions so the new flow can be
  // tested locally against a dev orchestrator.
  if (!isProd && !isSystemOrchestratorConfigured()) {
    console.log('skipping orchestrator scan in non-prod without access token');
    const now = new Date();
    await dbWrite.modelFile.update({
      where: { id: fileId },
      data: {
        scanRequestedAt: now,
        scannedAt: now,
        virusScanResult: ScanResultCode.Success,
        pickleScanResult: ScanResultCode.Success,
      },
    });
    await dbWrite.modelFileHash.upsert({
      where: { fileId_type: { fileId, type: ModelHashType.SHA256 } },
      create: { fileId, type: ModelHashType.SHA256, hash: '0'.repeat(64) },
      update: { hash: '0'.repeat(64) },
    });
    return;
  }

  // Pre-flight: confirm the file is actually fetchable before submitting an
  // orchestrator workflow. Mirrors legacy `requestScannerTasks` (`scan-files.ts`):
  //
  //   1) try storage-resolver / delivery-worker (resolveDownloadUrl)
  //   2) on failure, wait 60s and retry once (covers registration sync lag
  //      for recently-uploaded files)
  //   3) on second failure, classify via isDefiniteNotFound: absence must be
  //      POSITIVELY reported (404/410) by the authority that can see the file
  //      ('not-found', caller tombstones). Everything else — 5xx, auth, rate
  //      limit, timeout, transport reject — is 'transient' and gets retried.
  //
  // 🔴 Step 3 used to treat EVERY second failure as 'not-found'. That is how a
  // resolver outage became a permanent `ModelFile.exists=false` tombstone, which
  // `scanFilesFallbackJob` then excludes from its retry query forever — leaving a
  // Published, Public file downloadable and permanently unscanned. Measured
  // 2026-08-20: 41 of 41 readable tombstoned files were still fully downloadable
  // (across 51 uploaders), and the tombstones arrived in bursts (top 5 hours held
  // 52% of them) rather than spread out as independent file losses would be.
  if (preflight) {
    try {
      await resolveDownloadUrl(fileId, url, undefined, {
        caller: 'orchestrator-preflight',
        actor: 'internal',
      });
    } catch (firstError) {
      await new Promise((r) => setTimeout(r, 60_000));
      try {
        await resolveDownloadUrl(fileId, url, undefined, {
          caller: 'orchestrator-preflight',
          actor: 'internal',
        });
      } catch (retryError) {
        // Classify on the RETRY's failure: it is the most recent evidence, and
        // the first failure may have been the transient one that the retry
        // exists to absorb.
        const code = isDefiniteNotFound(retryError) ? 'not-found' : 'transient';
        // The verdict turns on WHICH component reported what, and both message
        // fields below carry the DELIVERY WORKER's text — so without these the
        // decision input is invisible in production and no one can confirm after
        // the fact whether a given tombstone was justified.
        const resolverFailure =
          retryError instanceof DeliveryWorkerError ? retryError.resolverError : undefined;
        // Status only exists when the resolver answered with one. A pod outage
        // rejects at the transport layer instead, which is the very case this
        // change is about — so log the error itself too, or that case arrives
        // with no resolver signal at all.
        const resolverStatus =
          resolverFailure instanceof StorageResolverError ? resolverFailure.statusCode : undefined;
        const resolverError =
          resolverFailure === undefined
            ? undefined
            : resolverFailure instanceof Error
            ? `${resolverFailure.name}: ${resolverFailure.message}`
            : String(resolverFailure);
        logToAxiom({
          type: 'error',
          name: 'model-file-scan',
          message: `Pre-flight download URL resolution failed for file ${fileId}`,
          fileId,
          modelVersionId,
          submissionErrorCode: code,
          deliveryWorkerStatus:
            retryError instanceof DeliveryWorkerError ? retryError.statusCode : undefined,
          resolverStatus,
          resolverError,
          firstError: firstError instanceof Error ? firstError.message : String(firstError),
          retryError: retryError instanceof Error ? retryError.message : String(retryError),
        });
        throw new ModelFileScanSubmissionError(
          code === 'not-found'
            ? `Pre-flight resolution reported the file absent for file ${fileId}`
            : `Pre-flight resolution failed for file ${fileId} without proving absence; treating as transient`,
          code
        );
      }
    }
  }

  const air = modelFileScanAir({ fileId, modelVersionId, modelId, modelType, baseModel });

  const metadata = {
    fileId,
    modelVersionId,
    ...(op && { op }),
    ...(op === 'maintenance-rescan' && { expectedUrl: url, expectedSha256 }),
  };
  const callbackUrl = `${env.NEXTAUTH_URL}/api/webhooks/model-file-scan-result?token=${env.WEBHOOK_TOKEN}`;

  const { data, error, response } = await submitWorkflow({
    client: internalOrchestratorClient,
    signal: AbortSignal.timeout(MODEL_FILE_SCAN_SUBMIT_TIMEOUT_MS),
    body: {
      metadata,
      currencies: [],
      tags: ['civitai', 'model-scan'],
      steps: [
        {
          $type: 'modelClamScan',
          name: 'clamScan',
          metadata,
          priority,
          input: { model: air },
        },
        {
          $type: 'modelPickleScan',
          name: 'pickleScan',
          metadata,
          priority,
          input: { model: air },
        },
        {
          $type: 'modelHash',
          name: 'hash',
          metadata,
          priority,
          input: { model: air },
        },
        {
          $type: 'modelParseMetadata',
          name: 'parseMetadata',
          metadata,
          priority,
          input: { model: air },
        },
      ],
      callbacks: [
        {
          url: callbackUrl,
          type: ['workflow:succeeded', 'workflow:failed', 'workflow:expired', 'workflow:canceled'],
        },
      ],
    },
  });

  if (!data) {
    // submitWorkflow only enqueues — orchestrator can't tell us the file is
    // missing here (that surfaces later in the workflow steps). Anything that
    // gets us here is transient: 5xx, network, auth, malformed payload. The
    // caller's retry policy applies; 'not-found' is reserved for the
    // pre-flight resolution-failure path above.
    logToAxiom({
      type: 'error',
      name: 'model-file-scan',
      fileId,
      modelVersionId,
      air,
      responseStatus: response.status,
      submissionErrorCode: 'transient',
      error,
    });

    throw new ModelFileScanSubmissionError(
      `Failed to submit model file scan workflow for file ${fileId}` +
        (response?.status ? ` (status ${response.status})` : ''),
      'transient',
      response?.status,
      undefined,
      getRetryAfterSeconds(response)
    );
  }

  // Mark the file as in-flight so concurrent paths (scanFilesFallbackJob's
  // next tick, an overlapping rescan, etc.) don't double-submit while the
  // orchestrator works on it. The webhook callback will set scannedAt later.
  await dbWrite.modelFile.update({
    where: { id: fileId },
    data: { scanRequestedAt: new Date() },
  });

  return withoutCallbacks(data);
}
