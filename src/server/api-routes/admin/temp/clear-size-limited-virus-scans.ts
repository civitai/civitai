/**
 * Temporary: runs clearSizeLimitedVirusScans for the named model files. Remove it, with
 * scripts/oneoffs/clear-size-limited-virus-scans.ts, once the run has been read back.
 *
 * POST { fileIds: number[] (1-50), dryRun?: boolean (default true), maxCleared?: number (required to write) }
 * 400: bad input. 409: a stop fired (`refused` names it) and nothing was written. 500: the run
 * stopped at a file it could not clear (`failed`). 200 otherwise.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  clearSizeLimitedVirusScans,
  clearSizeLimitedVirusScansSchema,
} from '~/server/services/size-limited-virus-scan.service';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';

export default WebhookEndpoint(
  async (req: NextApiRequest, res: NextApiResponse) => {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const input = clearSizeLimitedVirusScansSchema.safeParse(req.body);
    if (!input.success)
      return res.status(400).json({ error: 'Invalid request', issues: input.error.issues });

    const result = await clearSizeLimitedVirusScans(input.data);
    return res.status(result.refused ? 409 : result.failed.length ? 500 : 200).json(result);
  },
  { audit: 'clear-size-limited-virus-scans' }
);
