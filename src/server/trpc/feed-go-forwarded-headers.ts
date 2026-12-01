import { pickSessionCookies } from '~/server/utils/session-cookies';

/**
 * The request headers feed-go's answer depends on, as every caller of its internal listener forwards
 * them: the shadow sampler and the Go-first probe (`feed-go-shadow.ts`), and the thin forwarder
 * (`feed-go-forwarder.ts`, which sends these and more to the public route). One list, so they cannot
 * drift apart: a sample and a forwarded call describe the same viewer the same way.
 *
 * Its own module, free of `prom-client`, so a module a page imports can use it without pulling the
 * metrics registry into the page's client test graph.
 *
 * 🔴 The forwarded session cookie is a bearer credential: it may only be sent to feed-go's in-cluster
 * internal listener (`FEED_GO_SHADOW_URL`), never to a public hostname.
 */

/** Headers forwarded verbatim when present. */
export const FEED_GO_FORWARDED_HEADERS = [
  'host',
  'cf-ipcountry',
  'cf-region-code',
  'x-isuk',
  'x-civitai-verified-bot',
] as const;

/** What the forwarded headers are read from: a request's headers and its parsed query. */
export type ForwardedRequestLike = {
  headers: Record<string, string | string[] | undefined>;
  query: Partial<Record<string, string | string[]>>;
};

export function headerValue(v: string | string[] | undefined): string | undefined {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.join(', ');
  return undefined;
}

/** Whether the request carries an API credential (a bearer header or `?token=`). */
export function hasApiCredential(req: ForwardedRequestLike) {
  return !!headerValue(req.headers.authorization) || req.query.token !== undefined;
}

/** The headers feed-go needs, and nothing else (see the module doc). */
export function pickShadowHeaders(req: ForwardedRequestLike): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FEED_GO_FORWARDED_HEADERS) {
    const v = headerValue(req.headers[name]);
    if (v) out[name] = v;
  }
  const cookie = pickSessionCookies(headerValue(req.headers.cookie));
  if (cookie) out.cookie = cookie;
  // feed-go falls back on ANY API credential (bearer header or `?token=`); only presence matters,
  // so the credential itself is never forwarded.
  if (hasApiCredential(req)) out.authorization = 'present';
  return out;
}
