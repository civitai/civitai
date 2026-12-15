import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { jwkThumbprint } from '~/server/registry-adapter/signing';
import { entityPayload } from '~/server/services/blocks/recipe-runs.origin-sig';
import { CONN_ISSUER, CONN_SCHEMAS } from '~/server/services/feature-pages/live-read';

// The data platform's connector as the relay serves it, for the live-read tests: a signing key,
// signed comment and count entities, and a local HTTP relay (a real socket, no fetch mock).

export const connSeq = (ms = Date.now()) => String(ms).padStart(16, '0');

export function connKey() {
  const pair = generateKeyPairSync('ed25519');
  const x = (pair.publicKey.export({ format: 'jwk' }) as { x: string }).x;
  return { privateKey: pair.privateKey, x, kid: jwkThumbprint(x) };
}
export type ConnKey = ReturnType<typeof connKey>;

type Entity = { urn: string; schemas: unknown; rev: unknown; body: Record<string, unknown> };

/** `meta.signing` as the connector host signs it. */
export function connSigning(
  e: Entity,
  key: { privateKey: KeyObject; kid: string },
  opts: { seq?: string; iss?: string; kid?: string } = {}
) {
  const seq = opts.seq ?? connSeq();
  const header = Buffer.from(
    JSON.stringify({ alg: 'EdDSA', iss: opts.iss ?? CONN_ISSUER, kid: opts.kid ?? key.kid })
  ).toString('base64url');
  const payload = Buffer.from(entityPayload(e, seq)).toString('base64url');
  const sig = sign(null, Buffer.from(`${header}.${payload}`), key.privateKey);
  return { seq, jws: `${header}..${sig.toString('base64url')}` };
}

export function signedComment(
  key: ConnKey,
  id: number,
  body: { subject: string; text?: string; authorName?: string },
  meta: { after?: string } = {}
) {
  const e = {
    urn: `urn:conn.data.civitai.com:comments/${id}`,
    schemas: [CONN_SCHEMAS.comment],
    rev: `rev-${id}`,
    body: {
      subject: body.subject,
      author: `h1:${id.toString(16).padStart(64, '0')}`,
      authorName: body.authorName ?? `user-${id}`,
      text: body.text ?? `comment ${id}`,
      at: '2026-12-01T00:00:00.000Z',
    },
  };
  return { ...e, meta: { signing: connSigning(e, key), ...meta } };
}

export function signedCount(key: ConnKey, subject: string, count: number) {
  const e = {
    urn: 'urn:conn.data.civitai.com:comment-counts/35ec3812ffde208518ae5a9b',
    schemas: [CONN_SCHEMAS.count],
    rev: 'rev-count',
    body: { subject, count },
  };
  return { ...e, meta: { signing: connSigning(e, key) } };
}

export const upsertFrame = (entity: object) =>
  `event: upsert\ndata: ${JSON.stringify({ entity })}\n\n`;
export const LIVE = 'event: live\ndata: {}\n\n';
export const END = 'event: end\ndata: {}\n\n';
export const viewAnswer = (entities: object[]) => entities.map(upsertFrame).join('') + LIVE + END;

/**
 * A local relay. `answer` gets the request's query and writes the response; the default writes
 * `body` as an event stream.
 */
export async function startRelay(
  answer: (query: URLSearchParams, res: ServerResponse) => void | Promise<void>
) {
  const seen: URLSearchParams[] = [];
  const server = createServer((req, res) => {
    const query = new URL(req.url ?? '/', 'http://relay').searchParams;
    seen.push(query);
    void answer(query, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const sendStream = (res: ServerResponse, text: string) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(text);
};
