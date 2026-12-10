import { TRPCError } from '@trpc/server';
import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { instrumentApiResponse } from '~/server/prom/http-errors';
import {
  isMissingColumnError,
  isMissingTableError,
} from '~/server/services/blocks/missing-table-error';
import {
  FpEraseRefusal,
  recordFpAuthorErase,
  verifyFpAuthorErase,
} from '~/server/services/feature-pages/author-erase';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import { sendRestRateLimited } from '~/server/utils/endpoint-helpers';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';

export const config = { api: { bodyParser: { sizeLimit: '16kb' } } };

const RATE_LIMIT = {
  keyName: 'webhooks:featurePagesAuthorErase',
  rules: [{ limit: 30, period: 60 }],
};
const RATE_LIMIT_LOG_SAMPLE = 10;

const bodySchema = z.object({ jws: z.string().min(1).max(8_192) });

const log = (data: MixedObject) => logToAxiom({ name: 'fp-author-erase', ...data }, 'webhooks');

/**
 * The data platform's signed author erasure (author.erase@1), recorded so its reads leave out the
 * author's comments. Refusals carry their code; 503 means the platform should retry.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  instrumentApiResponse(req, res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end('Method Not Allowed');
  }
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.FEATURE_PAGES_AUTHOR_ERASE)))
    return res.status(503).json({ error: 'disabled' });

  try {
    const record = await claimRateLimitAttempt({ ...RATE_LIMIT, user: undefined, req });
    await record();
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'TOO_MANY_REQUESTS') {
      if (Math.random() * RATE_LIMIT_LOG_SAMPLE < 1)
        await log({ outcome: 'refused', refusal: 'rate_limited' });
      const rateLimit = rateLimitMetaOf(error);
      return rateLimit
        ? sendRestRateLimited(res, 'rate_limited', rateLimit)
        : res.status(429).json({ error: 'rate_limited' });
    }
    throw error;
  }

  const body = bodySchema.safeParse(req.body);
  if (!body.success) {
    await log({ outcome: 'refused', refusal: 'malformed' });
    return res.status(400).json({ error: 'malformed' });
  }

  let verified: Awaited<ReturnType<typeof verifyFpAuthorErase>>;
  try {
    verified = await verifyFpAuthorErase(body.data.jws);
  } catch (error) {
    if (!(error instanceof FpEraseRefusal)) throw error;
    await log({ outcome: 'refused', refusal: error.code });
    return res.status(error.status).json({ error: error.code });
  }

  const { userId, kid } = verified;
  try {
    const result = await recordFpAuthorErase(verified);
    if ('capped' in result) {
      await log({ type: 'error', outcome: 'capped', userId, kid });
      return res.status(503).json({ error: 'rate_capped' });
    }
    if ('handleKept' in result) {
      await log({ type: 'error', outcome: 'handle_kept', userId, kid });
      return res.status(503).json({ error: 'cache_unavailable' });
    }
    await log({ outcome: result.recorded, userId, kid, marked: result.marked });
    return res.status(200).json({ userId, recorded: result.recorded });
  } catch (error) {
    if (isMissingTableError(error) || isMissingColumnError(error)) {
      await log({ type: 'error', outcome: 'not_migrated', userId, kid });
      return res.status(503).json({ error: 'not_configured' });
    }
    await log({ type: 'error', outcome: 'failed', userId, kid, error: (error as Error).message });
    return res.status(500).json({ error: 'internal' });
  }
}
