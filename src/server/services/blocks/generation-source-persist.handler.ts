import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import {
  parseSubjectUserId,
  type BlockScopedNextApiRequest,
  type BlockTokenClaims,
} from '~/server/middleware/block-scope.middleware';
import { handleEndpointError } from '~/server/utils/endpoint-helpers';

const bodySchema = z.object({
  workflowId: z.string().min(1).max(64),
  imageIndex: z.number().int().nonnegative(),
});

export interface PersistGenerationSourceDeps {
  persist(
    claims: BlockTokenClaims,
    userId: number,
    input: z.infer<typeof bodySchema>
  ): Promise<unknown>;
}

const liveDeps: PersistGenerationSourceDeps = {
  // Imported on use: the blocks router is large, and this route needs one function of it.
  persist: async (claims, userId, input) => {
    const { persistGenerationSourceForToken } = await import('~/server/routers/blocks.router');
    return persistGenerationSourceForToken(claims, userId, input);
  },
};

/**
 * `POST /api/v1/blocks/generation-sources/persist { workflowId, imageIndex }` — a delegate agent
 * keeps one of its app's own finished outputs as a PRIVATE, scanned generation source, as the
 * page's `PERSIST_GENERATION_SOURCE` does (`blocks.persistGenerationSource`), with the same body:
 * ownership, a finished workflow, and a refusal for an output whose scan is blocked, pending or
 * restricted. The page's procedure binds the token to a browser session; an agent has none, so
 * this route admits a delegate token only, whose grant `withBlockScope` re-checks per request.
 */
export async function handlePersistGenerationSource(
  req: NextApiRequest,
  res: NextApiResponse,
  deps: PersistGenerationSourceDeps = liveDeps
): Promise<void> {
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
    res.status(200).json(await deps.persist(claims, userId, parsed.data));
  } catch (error) {
    return handleEndpointError(res, error);
  }
}
