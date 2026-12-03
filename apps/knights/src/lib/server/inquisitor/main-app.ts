import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { env } from '$env/dynamic/private';
import { exchangeSessionToken } from '@civitai/auth';
import {
  mainAppBase,
  mainAppIsInternal,
  mainAppPublicHost,
  mainAppPublicOrigin,
} from '../main-app-base';
import { OverrideWriteError } from './override-error';

const TIMEOUT_MS = 8000;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const RATING_PATH = '/api/mod/image/set-nsfw-level';
// Enough of the main app's answer to read its `error`; the rest is drained unread.
const MAX_BODY_BYTES = 4096;

/** The main app's origin; refuses a public one that is not https, except on a local host. */
function httpsMainAppBase(): string {
  const base = mainAppBase();
  // The in-cluster address never leaves the cluster network, so it may be plain http.
  if (mainAppIsInternal()) return base;
  const url = new URL(base);
  if (url.protocol !== 'https:' && !LOCAL_HOSTS.includes(url.hostname)) {
    throw new OverrideWriteError('CIVITAI_APP_URL must be https', false);
  }
  return base;
}

/** The claims of a token the hub just minted. Not verified here: the main app verifies it. */
function mintedClaims(token: string): Record<string, unknown> | null {
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()
    );
    return claims && typeof claims === 'object' ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Writes an image's level as the acting moderator's ruling, through the main app so its side effects run (the moderator
 * activity record, caches, search). Exchanges the moderator's verified session at the hub for a token good for this one
 * image at the rating endpoint, and sends only that token; never a cookie, never following a redirect. Throws an
 * `OverrideWriteError` when the level was not written (`ambiguous` false) or gives no answer in time (`ambiguous` true:
 * it may have taken the level).
 */
export async function setImageLevelAsModerator({
  sessionToken,
  moderatorId,
  imageId,
  level,
}: {
  /** The session the guard signed the moderator in with (`locals.sessionToken`). */
  sessionToken: string | undefined;
  moderatorId: number;
  imageId: number;
  level: number;
}): Promise<{ ok: true } | { ok: false; reason: 'no-session' }> {
  if (!sessionToken) return { ok: false, reason: 'no-session' };
  const base = httpsMainAppBase();
  const clientId = env.AUTH_CLIENT_ID;
  const clientSecret = env.AUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new OverrideWriteError('no hub client to exchange the session with', false);
  }

  // A failed exchange never reached the main app, so nothing was written.
  const { accessToken } = await exchangeSessionToken({
    clientId,
    clientSecret,
    sessionToken,
    resource: `${mainAppPublicOrigin()}${RATING_PATH}`,
    imageId,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((error: unknown) => {
    const code = (error as { code?: unknown })?.code;
    throw new OverrideWriteError(
      `hub did not exchange the session (${typeof code === 'string' ? code : 'no answer'})`,
      false
    );
  });
  const claims = mintedClaims(accessToken);
  if (
    claims?.sub !== String(moderatorId) ||
    claims.client_id !== clientId ||
    claims.image_id !== imageId
  ) {
    throw new OverrideWriteError('the exchanged token is not for this rating', false);
  }

  const url = `${base}${RATING_PATH}`;
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${accessToken}`,
  };
  // Settles the image's rating requests, so they stop counting toward the moderators' rating queue.
  const body = JSON.stringify({ items: [{ imageId, nsfwLevel: level }], status: 'Actioned' });
  const noAnswer = (error: unknown): never => {
    throw new OverrideWriteError(
      `main app did not answer the rating (${(error as Error)?.name ?? 'error'})`,
      true
    );
  };
  const answer = mainAppIsInternal()
    ? await postWithPublicHost(url, headers, body).catch(noAnswer)
    : await fetch(url, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
        .then(async (res) => ({ status: res.status, error: errorOf(await res.text()) }))
        .catch(noAnswer);
  const { status } = answer;
  if (status >= 300 && status < 400) noAnswer(new Error('redirect'));
  if (status < 200 || status >= 300) {
    // The main app records the token as used just before the write, so this 503 wrote nothing.
    const unwritten = status === 503 && answer.error === 'exchange-unavailable';
    throw new OverrideWriteError(
      `main app refused the rating (${status})`,
      status >= 500 && !unwritten,
      status
    );
  }
  return { ok: true };
}

function errorOf(text: string): string | undefined {
  try {
    const error = (JSON.parse(text) as { error?: unknown })?.error;
    return typeof error === 'string' ? error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * POSTs to the in-cluster address with the public Host (`mainAppPublicHost`), which `fetch` cannot send. Resolves to the
 * status and the answer's `error`; never follows a redirect; rejects when no answer arrives within `TIMEOUT_MS`.
 */
function postWithPublicHost(
  url: string,
  headers: Record<string, string>,
  body: string
): Promise<{ status: number; error: string | undefined }> {
  const target = new URL(url);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      target,
      {
        method: 'POST',
        headers: {
          ...headers,
          host: mainAppPublicHost(),
          'content-length': Buffer.byteLength(body),
        },
        // TLS checks the in-cluster name; Node would otherwise take it from the Host header.
        servername: target.hostname,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (text.length < MAX_BODY_BYTES) text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, error: errorOf(text) }));
        res.on('error', reject);
      }
    );
    const timer = setTimeout(
      () => req.destroy(new DOMException('timed out', 'TimeoutError')),
      TIMEOUT_MS
    );
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(body);
  });
}
