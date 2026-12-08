import { createHash } from 'node:crypto';
import { safeFetch, SafeFetchError } from '@civitai/shared/safe-fetch';
import { env } from '$env/dynamic/private';
import { isCivitaiHost } from '$lib/v3-lab';

const MAX_BYTES = 20 * 1024 * 1024;

/** Our own image origin's host, which a URL source may not name: an image there is scored by its id. */
function imageOriginHost(): string | null {
  try {
    return env.PUBLIC_IMAGE_LOCATION ? new URL(env.PUBLIC_IMAGE_LOCATION).hostname : null;
  } catch {
    return null;
  }
}

const allowedHost = (host: string) => !isCivitaiHost(host) && host !== imageOriginHost();

/** The host a URL source is recorded under, or null when the Lab will not fetch from it. */
export function urlSourceHost(url: string): string | null {
  const host = new URL(url).hostname.toLowerCase();
  return allowedHost(host) ? host : null;
}

/**
 * 🔴 Fetches a pasted link through `safeFetch` (public hosts only, every redirect re-checked, size
 * and type capped) and returns the final URL to embed with the SHA-256 of the bytes it read. Null when
 * the link is not an image the Lab may fetch; a redirect onto a Civitai host counts as that.
 */
export async function fetchUrlSource(
  url: string,
  deadlineMs: number
): Promise<{ finalUrl: string; sha256: string } | null> {
  if (deadlineMs <= 0) return null;
  try {
    const { finalUrl, bytes } = await safeFetch(url, {
      timeoutMs: deadlineMs,
      deadlineMs,
      maxBytes: MAX_BYTES,
      allowedContentTypes: ['image/'],
      maxRedirects: 2,
      allowUrl: (u) => allowedHost(u.hostname.toLowerCase()),
    });
    return { finalUrl, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (e) {
    if (e instanceof SafeFetchError) return null;
    throw e;
  }
}
