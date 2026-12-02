import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { mainAppBase, mainAppIsInternal, mainAppPublicHost } from '../main-app-base';
import {
  hostSessionCookieName,
  parseCookieHeader,
  readSessionToken,
  sessionCookieNameForSlot,
  type CookieSlot,
} from '@civitai/auth';
import { OverrideWriteError } from './override-error';

const TIMEOUT_MS = 8000;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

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

/**
 * Writes an image's level as the acting moderator's ruling, through the main app so its side effects run (the moderator
 * activity record, caches, search). Forwards only that moderator's session cookie, and nothing without one; never follows
 * a redirect. Throws an `OverrideWriteError` when the main app refuses (`ambiguous` false) or gives no answer in time
 * (`ambiguous` true: it may have taken the level).
 */
export async function setImageLevelAsModerator({
  cookie,
  slot,
  imageId,
  level,
}: {
  cookie: string | null;
  /** The slot whose session signed the moderator in; without it, the slot a cookie read picks. */
  slot?: CookieSlot;
  imageId: number;
  level: number;
}): Promise<{ ok: true } | { ok: false; reason: 'no-session' }> {
  // A host-mode Knights holds its session in the host-only cookie alone.
  const name = slot
    ? sessionCookieNameForSlot(slot)
    : cookie
    ? readSessionToken(parseCookieHeader(cookie), { host: null })?.name
    : undefined;
  // The segment as the browser sent it, never decoded and re-encoded.
  const session = name
    ? cookie
        ?.split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${name}=`))
        ?.slice(name.length + 1)
    : undefined;
  if (!session || /[;\r\n]/.test(session)) return { ok: false, reason: 'no-session' };
  const url = `${httpsMainAppBase()}/api/mod/image/set-nsfw-level`;
  // Sent as the host-only slot: the main app reads it in every cookie mode.
  const headers = {
    'content-type': 'application/json',
    cookie: `${hostSessionCookieName()}=${session}`,
  };
  // Settles the image's rating requests, so they stop counting toward the moderators' rating queue.
  const body = JSON.stringify({ items: [{ imageId, nsfwLevel: level }], status: 'Actioned' });
  const noAnswer = (error: unknown) => {
    throw new OverrideWriteError(
      `main app did not answer the rating (${(error as Error)?.name ?? 'error'})`,
      true
    );
  };
  const status = mainAppIsInternal()
    ? await postWithPublicHost(url, headers, body).catch(noAnswer)
    : (
        await fetch(url, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }).catch(noAnswer)
      ).status;
  // A redirect is not followed: the next hop would not get the session.
  if (status >= 300 && status < 400) noAnswer(new Error('redirect'));
  if (status < 200 || status >= 300) {
    throw new OverrideWriteError(`main app refused the rating (${status})`, status >= 500, status);
  }
  return { ok: true };
}

/**
 * POSTs to the in-cluster address with the public Host (`mainAppPublicHost`), which `fetch` cannot send. Resolves to the
 * status; never follows a redirect; rejects when no answer arrives within `TIMEOUT_MS`.
 */
function postWithPublicHost(
  url: string,
  headers: Record<string, string>,
  body: string
): Promise<number> {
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
        res.resume();
        resolve(res.statusCode ?? 0);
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
