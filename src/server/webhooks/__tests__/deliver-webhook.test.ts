import { describe, expect, it, vi } from 'vitest';

import { SafeFetchError } from '@civitai/shared/safe-fetch';
import {
  buildWebhookRequest,
  createWebhookDeliverer,
  type RefusedTarget,
  type WebhookSend,
} from '~/server/webhooks/deliver-webhook';

function deliverer(send: WebhookSend) {
  const refused: RefusedTarget[] = [];
  const d = createWebhookDeliverer({ send, onRefused: (r) => refused.push(r) });
  return { ...d, refused };
}

const ITEM = (id: number) =>
  buildWebhookRequest('https://hooks.example.com/in', 'model-added', { id });

describe('buildWebhookRequest', () => {
  it('sends the same URL, method, headers and body as the fetch-based delivery did', () => {
    expect(
      buildWebhookRequest('https://u:p@hooks.example.com/in?k=1', 'model-added', { id: 41 })
    ).toEqual({
      url: 'https://hooks.example.com/in?k=1',
      opts: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Basic dTpw' },
        body: '{"event":"model-added","data":{"id":41}}',
        timeoutMs: 15_000,
        maxRedirects: 20,
      },
    });
  });

  it('adds no Authorization header when the URL has no userinfo', () => {
    expect(
      buildWebhookRequest('https://hooks.example.com/in?k=1', 'model-added', { id: 41 })
    ).toEqual({
      url: 'https://hooks.example.com/in?k=1',
      opts: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"event":"model-added","data":{"id":41}}',
        timeoutMs: 15_000,
        maxRedirects: 20,
      },
    });
  });
});

describe('createWebhookDeliverer', () => {
  it('passes a public target through to the sender unchanged', async () => {
    const send = vi.fn<WebhookSend>().mockResolvedValue({ status: 200 });
    const { deliver, refused } = deliverer(send);
    const request = ITEM(41);

    expect(await deliver(7, request)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('https://hooks.example.com/in', request.opts);
    expect(refused).toEqual([]);
  });

  it.each(['blocked_host', 'invalid_url'] as const)(
    'skips a %s target and reports it once for a webhook with several items',
    async (code) => {
      const send = vi.fn<WebhookSend>().mockRejectedValue(new SafeFetchError(code, 'refused'));
      const { deliver, refused, refusedWebhookIds } = deliverer(send);

      expect(await deliver(7, ITEM(1))).toBe(false);
      expect(await deliver(7, ITEM(2))).toBe(false);
      expect(await deliver(7, ITEM(3))).toBe(false);

      expect(send).toHaveBeenCalledTimes(1);
      expect(refused).toEqual([{ webhookId: 7, code, reason: 'refused' }]);
      expect([...refusedWebhookIds]).toEqual([7]);
    }
  );

  it('reports a refusal once when several sends to the webhook are already in flight', async () => {
    const send = vi
      .fn<WebhookSend>()
      .mockImplementation(async () =>
        Promise.reject(new SafeFetchError('blocked_host', 'refused'))
      );
    const { deliver, refused } = deliverer(send);

    expect(
      await Promise.all([deliver(7, ITEM(1)), deliver(7, ITEM(2)), deliver(7, ITEM(3))])
    ).toEqual([false, false, false]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(refused).toEqual([{ webhookId: 7, code: 'blocked_host', reason: 'refused' }]);
  });

  it('keeps refusals per webhook: another webhook still sends', async () => {
    const send = vi.fn<WebhookSend>(async (url) => {
      if (url.includes('bad')) throw new SafeFetchError('blocked_host', 'refused');
      return { status: 200 };
    });
    const { deliver, refused } = deliverer(send);

    expect(await deliver(7, buildWebhookRequest('https://bad.example.com/in', 'e', 1))).toBe(false);
    expect(await deliver(8, ITEM(1))).toBe(true);
    expect(refused.map((r) => r.webhookId)).toEqual([7]);
  });

  it('rethrows a timeout and a non-SafeFetchError, and reports nothing', async () => {
    const timeout = new SafeFetchError('timeout', 'request timed out');
    const generic = new Error('boom');
    const send = vi.fn<WebhookSend>().mockRejectedValueOnce(timeout).mockRejectedValueOnce(generic);
    const { deliver, refused } = deliverer(send);

    await expect(deliver(7, ITEM(1))).rejects.toBe(timeout);
    await expect(deliver(7, ITEM(2))).rejects.toBe(generic);
    expect(send).toHaveBeenCalledTimes(2);
    expect(refused).toEqual([]);
  });
});
