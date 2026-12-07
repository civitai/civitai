import * as z from 'zod';
import { SignalMessages, SignalTopic } from '~/server/common/enums';
import { logToAxiom, safeError } from '~/server/logging/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import type { SiteStatusState } from '~/shared/utils/site-status';
import {
  currentDot,
  nextSiteStatus,
  SITE_STATUS_OVERALL,
  SITE_STATUS_STALE_MS,
} from '~/shared/utils/site-status';
import { signalClient } from '~/utils/signal-client';

const STATUS_URL = 'https://status.civitai.com/api/status.json';
// Outlives the stale window so a stopped poller reads as stale rather than missing.
const STATE_TTL_SECONDS = (SITE_STATUS_STALE_MS / 1000) * 1.5;

// `overall` is the only field the dot reads: `incidents` also carries maintenance notices and
// announcements, which must not paint it.
const statusResponseSchema = z.object({ overall: z.enum(SITE_STATUS_OVERALL) });

async function readState() {
  return (await redis.packed.get<SiteStatusState>(REDIS_KEYS.SITE_STATUS)) ?? null;
}

export async function pollSiteStatus() {
  const res = await outboundFetch(STATUS_URL, { timeoutMs: 10_000 });
  if (!res.ok) throw new Error(`status.json returned ${res.status}`);
  const { overall } = statusResponseSchema.parse(await res.json());

  const now = Date.now();
  const prev = await readState();
  const next = nextSiteStatus(prev, overall, now);
  await redis.packed.set(REDIS_KEYS.SITE_STATUS, next, { EX: STATE_TTL_SECONDS });

  const prevDot = currentDot(prev, now);
  if (prevDot !== next.dot) {
    await signalClient
      .topicSend({
        topic: SignalTopic.SiteStatus,
        target: SignalMessages.SiteStatusUpdate,
        data: { dot: next.dot },
      })
      .catch((e) =>
        logToAxiom({
          name: 'site-status',
          type: 'error',
          message: 'broadcast failed',
          error: safeError(e),
        })
      );
  }
  return { overall, dot: next.dot, prevDot };
}

export async function getSiteStatus() {
  return { dot: currentDot(await readState(), Date.now()) };
}
