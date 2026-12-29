import type { WorkflowCallback } from '@civitai/orchestration-client';
import { env } from '~/env/server';
import { CacheTTL } from '~/server/common/constants';
import { SignalMessages } from '~/server/common/enums';
import { logToAxiom, safeError } from '~/server/logging/client';
import { REDIS_KEYS } from '~/server/redis/client';
import { isSignalsClientConfigured, signalsFetch } from '~/server/signals/signals-fetch';
import { withSignals } from '~/server/signals/wrapper';
import { fetchThroughCache } from '~/server/utils/cache-helpers';

/**
 * The url the orchestrator posts `topic` events for `userId` to. With the signals client configured
 * it is one signals signed for that user and signal type, which is all it lets its holder publish;
 * the plain url is honoured only until signals requires credentials.
 */
async function signalCallbackUrl(userId: number, topic: SignalMessages): Promise<string> {
  const url = `${env.SIGNALS_ENDPOINT}/users/${userId}/signals/${topic}`;
  if (!isSignalsClientConfigured()) return url;
  try {
    // Signals signs for 30 days, so a cached url has at least 29 left when a workflow takes it.
    return await fetchThroughCache(
      `${REDIS_KEYS.CACHES.SIGNALS_SIGNED_URL}:${userId}:${topic}`,
      async () => {
        const response = await withSignals(() => signalsFetch(`${url}/signedUrl`));
        if (!response.ok) throw new Error(`signals refused to sign a url: ${response.status}`);
        const { url: signed }: { url: string } = await response.json();
        return signed;
      },
      { ttl: CacheTTL.day }
    );
  } catch (error) {
    // Generation does not wait on live updates: the workflow is submitted with the plain url.
    logToAxiom({
      ...safeError(error),
      name: 'signals-fail-soft',
      type: 'warning',
      subtype: 'signed-url-degraded',
      userId,
      topic,
    });
    return url;
  }
}

const stepCallbacks = (userId: number, topics: SignalMessages[]): Promise<WorkflowCallback[]> =>
  Promise.all(
    topics.map(async (topic) => ({
      url: await signalCallbackUrl(userId, topic),
      type: ['step:*' as const],
    }))
  );

export async function getOrchestratorCallbacks(
  userId: number,
  { remixApp = false }: { remixApp?: boolean } = {}
): Promise<Array<WorkflowCallback> | undefined> {
  if (!env.SIGNALS_ENDPOINT) return;
  const topics = [SignalMessages.TextToImageUpdate];
  if (remixApp) topics.push(SignalMessages.RemixAppUpdate);
  return stepCallbacks(userId, topics);
}

/** Generic workflow callbacks — used for non-generation workflows (prompt enhancement, etc.) */
export async function getWorkflowCallbacks(
  userId: number
): Promise<Array<WorkflowCallback> | undefined> {
  if (!env.SIGNALS_ENDPOINT) return;
  return stepCallbacks(userId, [SignalMessages.WorkflowUpdate]);
}

/**
 * Progress goes to the buyer's user channel, not a model-version group: a `WorkflowStepEvent`
 * carries `workflowId`, which the orchestrator names `<userId>-<timestamp>` (see
 * `workflowOwnerId`), so a broadcast would tell every watcher who paid. Showing a load to
 * bystanders needs a server-side hop to strip identity first.
 *
 * `step:*` because the orchestrator's callback-type enum has no `step:preparing`.
 */
export async function getResourceLoadCallbacks(
  userId: number
): Promise<Array<WorkflowCallback> | undefined> {
  if (!env.SIGNALS_ENDPOINT) return;
  return stepCallbacks(userId, [SignalMessages.ResourceLoadUpdate]);
}

/** POSTs to the signals group endpoint — everyone subscribed to the topic receives it, not one user. */
export async function sendSignalToTopic(topic: string, message: SignalMessages, data: unknown) {
  if (!env.SIGNALS_ENDPOINT) return;
  await withSignals(() =>
    signalsFetch(`${env.SIGNALS_ENDPOINT}/groups/${topic}/signals/${message}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
  );
}
