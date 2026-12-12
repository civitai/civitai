import { describe, expect, it } from 'vitest';
import { verifySignedRequest } from '@civitai/shared/request-signing';
import { ACTOR_SIGNATURE_HEADERS, createModeratorClient } from '../index';

// The client's half of the signed acting moderator: what it sends must verify, under the shared
// verifier, over exactly the bytes and path the spoke receives.
function capture(actorSigningKey?: string) {
  const sent: { url: string; init: RequestInit }[] = [];
  const client = createModeratorClient({
    endpoint: 'https://moderator.test',
    token: 'bearer-token',
    actorSigningKey,
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response('{"result":{"ok":true}}', { status: 200 });
    }) as typeof fetch,
  });
  return { client, sent };
}

const input = { ids: [5], reviewAction: 'block' as const, userId: 2 };

describe('createModeratorClient with an actor signing key', () => {
  it('sends a signature that verifies over the exact body sent to the action path', async () => {
    const { client, sent } = capture('actor-key');
    await client.imageModerate(input);
    const { url, init } = sent[0];
    const headers = init.headers as Record<string, string>;
    const body = init.body as string;
    const verdict = verifySignedRequest({
      secrets: ['actor-key'],
      method: 'POST',
      path: new URL(url).pathname,
      timestamp: headers[ACTOR_SIGNATURE_HEADERS.timestamp],
      signature: headers[ACTOR_SIGNATURE_HEADERS.signature],
      body,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    expect(verdict).toEqual({ ok: true });
    expect(JSON.parse(body)).toMatchObject(input);
  });

  it('CONTROL: the same signature does not verify under another key', async () => {
    const { client, sent } = capture('actor-key');
    await client.imageModerate(input);
    const headers = sent[0].init.headers as Record<string, string>;
    expect(
      verifySignedRequest({
        secrets: ['other-key'],
        method: 'POST',
        path: '/api/mod/image-moderate',
        timestamp: headers[ACTOR_SIGNATURE_HEADERS.timestamp],
        signature: headers[ACTOR_SIGNATURE_HEADERS.signature],
        body: sent[0].init.body as string,
        nowSeconds: Math.floor(Date.now() / 1000),
      }).ok
    ).toBe(false);
  });

  it('sends no signature without a key', async () => {
    const { client, sent } = capture();
    await client.imageModerate(input);
    const headers = sent[0].init.headers as Record<string, string>;
    expect(headers[ACTOR_SIGNATURE_HEADERS.signature]).toBeUndefined();
    expect(headers.authorization).toBe('Bearer bearer-token');
  });
});
