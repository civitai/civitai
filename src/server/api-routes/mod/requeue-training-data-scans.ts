import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import {
  requeueGivenUpTrainingDataScans,
  requeuePendingTrainingDataScans,
  reverifyTrainingDataScans,
} from '~/server/services/training-data-scan.service';
import { ModEndpoint } from '~/server/utils/endpoint-helpers';

/**
 * Submits Training Data zips to their virus scan, one page per call. GET counts and submits
 * nothing; POST submits the page. Pass the returned `nextAfterId` for the next one.
 *
 *   ?limit=&afterId=              the zips still Pending; an unreadable one is given up on
 *   ?givenUp=1&limit=&afterId=    the zips given up on (self-heal or above), put back to Pending first
 *   ?reverify=1&limit=&afterId=[&from=&to=]
 *                                 Success zips whose stored scan did not read all of them, and any
 *                                 Success written between `from` and `to`, put back to Pending first
 */
const schema = z
  .object({
    // Each zip is copied in full inside this request, so pages stay small.
    limit: z.coerce.number().int().min(1).max(25).default(10),
    afterId: z.coerce.number().int().optional(),
    givenUp: z.literal('1').optional(),
    reverify: z.literal('1').optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .refine((q) => !(q.givenUp && q.reverify), 'Pass givenUp or reverify, not both')
  .refine((q) => (q.from === undefined) === (q.to === undefined), 'Pass from and to together')
  .refine((q) => q.from === undefined || q.reverify, 'from and to apply to reverify only')
  .refine((q) => !q.from || !q.to || q.from < q.to, 'from must be before to');

export default ModEndpoint(
  async function requeueTrainingDataScans(req: NextApiRequest, res: NextApiResponse) {
    const { limit, afterId, givenUp, reverify, from, to } = schema.parse(req.query);
    const page = { limit, afterId, dryRun: req.method !== 'POST' };
    const result = givenUp
      ? await requeueGivenUpTrainingDataScans(page)
      : reverify
      ? await reverifyTrainingDataScans({ ...page, window: from && to ? { from, to } : undefined })
      : await requeuePendingTrainingDataScans(page);
    res.status(200).json(result);
  },
  ['GET', 'POST']
);
