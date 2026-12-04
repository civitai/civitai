import client from 'prom-client';
import type { Counter } from 'prom-client';
import {
  PROM_PREFIX,
  instrumentationRegistry,
  registerInstrumentationMetric,
} from '@civitai/telemetry/client';
import { parseVerifiedBotHeader, VERIFIED_BOT_HEADER } from '~/server/utils/bot-detection/header';
import { isNextDataRequest } from '~/server/utils/next-data-request';

// Server-side tRPC calls: procedures a page's getServerSideProps (or an API route) runs in-process
// through the server-side helpers (`getServerProxySSGHelpers`), e.g. a page's
// `ssg.image.getInfinite.prefetchInfinite`. They never cross /api/trpc, so neither the per-route
// request counter nor the procedure histogram's opt-in pools see them, and the SSR pool that runs
// most of them sets neither switch. This counter is ON by default because its label set is small
// and fixed; SSR_PREFETCH_CALL_METRICS=false turns it off.
//
//   `civitai_app_ssr_prefetch_calls_total{path, viewer, request, bot_class}`
//
// CARDINALITY: `path` is the procedure name (the same bounded set as the histogram, and in practice
// only the procedures pages prefetch); `viewer` is api_key, session or anon; `request` is document
// (a full page load), next_data (a client navigation's /_next/data fetch), api (an API route) or
// none (no request on the context); `bot_class` is googlebot, bingbot or none from the verified-bot
// header. Nothing is derived from the URL.

export const SSR_PREFETCH_CALLS_METRIC = PROM_PREFIX + 'ssr_prefetch_calls_total';

export const SSR_PREFETCH_CALL_METRICS_ENABLED = process.env.SSR_PREFETCH_CALL_METRICS !== 'false';

export type SsrPrefetchViewer = 'api_key' | 'session' | 'anon';
export type SsrPrefetchRequest = 'document' | 'next_data' | 'api' | 'none';

type Labels = 'path' | 'viewer' | 'request' | 'bot_class';

function counter(): Counter<Labels> {
  return registerInstrumentationMetric(
    SSR_PREFETCH_CALLS_METRIC,
    () =>
      new client.Counter({
        name: SSR_PREFETCH_CALLS_METRIC,
        help:
          'Server-side tRPC procedure calls (cache: null contexts: page getServerSideProps prefetches ' +
          'and API routes using the server-side helpers), one per call, by procedure path, viewer ' +
          '(api_key, session, anon), request (document, next_data, api, none) and verified bot class',
        labelNames: ['path', 'viewer', 'request', 'bot_class'] as const,
        registers: [instrumentationRegistry],
      })
  );
}

/** The context fields the labels read. All optional. */
export type SsrPrefetchCallInput = {
  apiKeyId?: number | null;
  subject?: unknown;
  user?: unknown;
  req?: { url?: string; headers?: Record<string, string | string[] | undefined> } | null;
};

export function ssrPrefetchViewer(input: SsrPrefetchCallInput): SsrPrefetchViewer {
  if (input.apiKeyId != null || input.subject != null) return 'api_key';
  if (input.user) return 'session';
  return 'anon';
}

export function ssrPrefetchRequest(req: SsrPrefetchCallInput['req']): SsrPrefetchRequest {
  if (!req || !req.headers) return 'none';
  if (isNextDataRequest({ url: req.url, headers: req.headers })) return 'next_data';
  if (typeof req.url === 'string' && req.url.startsWith('/api/')) return 'api';
  return 'document';
}

/** One server-side call of `path`. Never throws. */
export function recordSsrPrefetchCall(path: string, input: SsrPrefetchCallInput) {
  if (!SSR_PREFETCH_CALL_METRICS_ENABLED) return;
  try {
    counter().inc({
      path,
      viewer: ssrPrefetchViewer(input),
      request: ssrPrefetchRequest(input.req),
      bot_class: parseVerifiedBotHeader(input.req?.headers?.[VERIFIED_BOT_HEADER]) ?? 'none',
    });
  } catch {
    // Losing one increment is fine.
  }
}
