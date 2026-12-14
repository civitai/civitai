import type { SafeRequestOptions } from '@civitai/shared/safe-fetch';
import { SafeFetchError } from '@civitai/shared/safe-fetch';

/** Plain `fetch` followed up to 20 redirects; every hop here is still re-validated and pinned. */
const WEBHOOK_MAX_REDIRECTS = 20;
const WEBHOOK_TIMEOUT_MS = 15_000;
const REFUSED_TARGET_CODES = new Set(['invalid_url', 'blocked_host']);

export type WebhookRequest = { url: string; opts: SafeRequestOptions };

/** The request for one event item; URL userinfo becomes a Basic `Authorization` header. */
export function buildWebhookRequest(
  webhookUrl: string,
  event: string,
  data: unknown
): WebhookRequest {
  let requestUrl = webhookUrl;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  const { username, password } = new URL(webhookUrl);
  if (username || password) {
    requestUrl = requestUrl.replace(`${username}:${password}@`, '');
    headers['Authorization'] = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }

  return {
    url: requestUrl,
    opts: {
      method: 'POST',
      headers,
      body: JSON.stringify({ event, data }),
      timeoutMs: WEBHOOK_TIMEOUT_MS,
      maxRedirects: WEBHOOK_MAX_REDIRECTS,
    },
  };
}

export type WebhookSend = (url: string, opts: SafeRequestOptions) => Promise<unknown>;
export type RefusedTarget = { webhookId: number; code: string; reason: string };

/**
 * Delivers webhook requests through `send`. A target refused as non-public is skipped for the rest
 * of the run and reported to `onRefused` once per webhook; any other failure is rethrown.
 */
export function createWebhookDeliverer({
  send,
  onRefused,
}: {
  send: WebhookSend;
  onRefused: (refused: RefusedTarget) => void;
}) {
  const refusedWebhookIds = new Set<number>();

  async function deliver(webhookId: number, request: WebhookRequest): Promise<boolean> {
    if (refusedWebhookIds.has(webhookId)) return false;
    try {
      await send(request.url, request.opts);
      return true;
    } catch (e) {
      if (!(e instanceof SafeFetchError) || !REFUSED_TARGET_CODES.has(e.code)) throw e;
      // Concurrent sends to the same webhook can all fail before the first records the refusal.
      if (refusedWebhookIds.has(webhookId)) return false;
      refusedWebhookIds.add(webhookId);
      onRefused({ webhookId, code: e.code, reason: e.message });
      return false;
    }
  }

  return { deliver, refusedWebhookIds };
}
