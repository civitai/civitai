import { env } from '$env/dynamic/private';

const DEFAULT_ORIGIN = 'https://civitai.com';

/** The main app's public origin, from `CIVITAI_URL`: deep links, and server calls unless `CIVITAI_INTERNAL_URL` is set. */
export function mainAppOrigin(value = env.CIVITAI_URL): string {
  try {
    return new URL(value || DEFAULT_ORIGIN).origin;
  } catch {
    return DEFAULT_ORIGIN;
  }
}

/**
 * Where server-to-server calls go: the in-cluster address (`CIVITAI_INTERNAL_URL`) when set, else the
 * public origin. On the public origin Cloudflare can challenge the pods' requests, which then fail as a 403.
 */
export function mainAppServerOrigin(
  internal = env.CIVITAI_INTERNAL_URL,
  publicUrl = env.CIVITAI_URL
): string {
  return internal ? mainAppOrigin(internal) : mainAppOrigin(publicUrl);
}

/**
 * The origin to send the user's session cookie to: https, or plain http only to localhost or
 * 127.0.0.1. Anything else refuses rather than send it.
 */
export function mainAppSessionOrigin(value = env.CIVITAI_URL): string {
  const url = new URL(mainAppOrigin(value));
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !local)
    throw new Error('CIVITAI_URL must be an https origin to send the session to.');
  return url.origin;
}
