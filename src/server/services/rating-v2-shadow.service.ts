import { getWorkflow } from '@civitai/orchestration-client';
import type { WorkflowStepTemplate, WorkflowTemplate } from '@civitai/orchestration-client';
import { randomUUID } from 'crypto';
import { env } from '~/env/server';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { ratingV2ShadowWebhookCounter } from '~/server/prom/rating-v2-shadow.metrics';
import {
  isNsfwAxesMissing,
  logAxesFailure,
  nsfwAxesShadowValue,
  readRatingAxes,
} from '~/server/services/image-nsfw-axes';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { submitWorkflowWithRetry } from '~/server/services/orchestrator/workflows';
import { RATER_V2 } from '~/server/services/rating-v2.constants';

export const RATING_V2_SHADOW_TAG = 'rating-v2-shadow';
const SUBMIT_ATTEMPT_TIMEOUT_MS = 15_000;

/**
 * Submits a shadow scan of an ingested image on the v2 rater, as its own workflow on the system
 * token, while the flag passes for the image. Its result writes only `"nsfwAxes"`. Throws on a
 * failed submit; the caller owns logging it.
 */
export async function submitRatingV2ShadowScan({
  imageId,
  mediaUrl,
}: {
  imageId: number;
  mediaUrl: string;
}) {
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.IMAGE_AXIS_SHADOW_SCAN, String(imageId)))) return;

  const metadata = { imageId };
  const body: WorkflowTemplate = {
    externalId: randomUUID(),
    tags: [RATING_V2_SHADOW_TAG],
    metadata,
    currencies: [],
    steps: [
      {
        $type: 'imageScanning',
        name: 'scan',
        metadata,
        // `rater-model` is not in the client's ImageScanningInput type yet.
        input: { image: mediaUrl, 'rater-model': RATER_V2 },
      },
    ] as unknown as WorkflowStepTemplate[],
    callbacks: [
      {
        url: `${env.NEXTAUTH_URL}/api/webhooks/rating-v2-shadow?token=${env.WEBHOOK_TOKEN}`,
        type: ['workflow:succeeded', 'workflow:failed', 'workflow:expired', 'workflow:canceled'],
      },
    ],
  };
  const { data, response } = await submitWorkflowWithRetry(
    { client: internalOrchestratorClient, body },
    { perAttemptTimeoutMs: SUBMIT_ATTEMPT_TIMEOUT_MS }
  );
  if (!data?.id)
    throw new Error(`rating-v2 shadow submit failed (${response?.status ?? 'no response'})`);
}

type ShadowStep = { $type?: string; status?: string; metadata?: unknown; output?: unknown };
type ShadowResult =
  | 'written'
  | 'no_rating'
  | 'mismatch'
  | 'not_succeeded'
  | 'deleted_skip'
  | 'error';

/**
 * Stores the axes of a shadow scan's callback. The workflow is read back on the system token and
 * acted on only when it is a shadow scan, of one image, that succeeded. Throws when the read-back or
 * the write fails, so the orchestrator retries; a missing "nsfwAxes" column is acknowledged instead.
 */
export async function processRatingV2ShadowCallback(workflowId: unknown): Promise<ShadowResult> {
  try {
    const result = await storeShadowAxes(workflowId);
    ratingV2ShadowWebhookCounter.inc({ result });
    return result;
  } catch (error) {
    ratingV2ShadowWebhookCounter.inc({ result: 'error' });
    throw error;
  }
}

async function storeShadowAxes(workflowId: unknown): Promise<ShadowResult> {
  if (typeof workflowId !== 'string' || !workflowId) return 'mismatch';

  const { data } = await getWorkflow({
    client: internalOrchestratorClient,
    path: { workflowId },
  });
  if (!data) throw new Error(`could not find workflow: ${workflowId}`);

  const imageId = (data.metadata as { imageId?: unknown } | null | undefined)?.imageId;
  const steps = (data.steps ?? []) as ShadowStep[];
  const [step] = steps;
  if (
    !data.tags?.includes(RATING_V2_SHADOW_TAG) ||
    typeof imageId !== 'number' ||
    !Number.isInteger(imageId) ||
    steps.length !== 1 ||
    step.$type !== 'imageScanning' ||
    (step.metadata as { imageId?: unknown } | null | undefined)?.imageId !== imageId
  )
    return 'mismatch';
  if (step.status !== 'succeeded') return 'not_succeeded';

  const axes = readRatingAxes((step.output as { ratingV2?: unknown } | null | undefined)?.ratingV2);
  if (!axes) return 'no_rating';

  try {
    const updated = await dbWrite.$executeRaw`
      UPDATE "Image" SET "nsfwAxes" = ${nsfwAxesShadowValue(axes)} WHERE id = ${imageId}`;
    if (!updated) return 'deleted_skip';
    // Which rater checkpoint wrote the value: "nsfwAxes" does not record it.
    logToAxiom(
      {
        name: 'image-nsfw-axes',
        type: 'info',
        message: 'rating axes stored',
        imageId,
        workflowId,
        details: { modelRef: axes.rater, checkpointSha256: axes.raterVersion },
      },
      'webhooks'
    );
    return 'written';
  } catch (error) {
    if (!isNsfwAxesMissing(error)) throw error;
    // Acknowledged so a flag turned on before the migration does not retry forever.
    logAxesFailure(imageId, workflowId, error);
    return 'error';
  }
}
