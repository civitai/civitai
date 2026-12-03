import type { NextApiRequest, NextApiResponse } from 'next';
import { withAxiom } from '@civitai/next-axiom';
import * as z from 'zod';

import {
  parseSubjectUserId,
  withBlockScope,
  type BlockScopedNextApiRequest,
} from '~/server/middleware/block-scope.middleware';
import { persistGenerationSourceForToken } from '~/server/routers/blocks.router';
import { handleEndpointError } from '~/server/utils/endpoint-helpers';

/**
 * `POST /api/v1/blocks/generation-sources/persist { workflowId, imageIndex }` — a delegate agent
 * keeps one of its app's own finished outputs as a PRIVATE, scanned generation source, as the
 * page's `PERSIST_GENERATION_SOURCE` does (`blocks.persistGenerationSource`), with the same body:
 * ownership, a finished workflow, and a refusal for an output whose scan is blocked, pending or
 * restricted. The page's procedure binds the token to a browser session; an agent has none, so
 * this route admits a delegate token only, whose grant `withBlockScope` re-checks per request.
 */
export const config = { api: { bodyParser: { sizeLimit: '4kb' } } };

const bodySchema = z.object({
  workflowId: z.string().min(1).max(64),
  imageIndex: z.number().int().nonnegative(),
});

export const baseHandler = withAxiom(async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const claims = (req as BlockScopedNextApiRequest).blockClaims;
  if (!claims || claims.mintOrigin !== 'delegate') {
    res.status(401).json({ error: 'Delegate block token required' });
    return;
  }

  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request body', details: parsed.error.flatten() });
    return;
  }

  try {
    const userId = parseSubjectUserId(claims.sub);
    if (userId == null) {
      res.status(401).json({ error: 'Delegate block token required' });
      return;
    }
    const result = await persistGenerationSourceForToken(claims, userId, parsed.data);
    res.status(200).json(result);
    return;
  } catch (error) {
    return handleEndpointError(res, error);
  }
});

export default withBlockScope(baseHandler, {
  endpoint: 'generation_source_persist',
  requiredScope: 'ai:write:budgeted',
  admitDelegate: true,
  // An agent calls this server to server with no Origin; the bearer block token is the authority.
  allowOpaqueOrigin: true,
});
