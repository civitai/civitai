import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';
import { LISTING_UNREADABLE } from '@civitai/app-assistant';
import { logToAxiom, safeError } from '~/server/logging/client';
import { assistantListingReadSchema } from '~/server/schema/blocks/assistant-listing.schema';
import type {
  assistantListingAccess,
  readAssistantListing,
} from '~/server/services/app-assistant/assistant-listing.service';
import { openRunnerCover } from '~/server/services/app-assistant/runner-cover';

const body = assistantListingReadSchema.extend({ grant: z.string().min(1).max(4096) });

/**
 * The one failure answer: a fixed message, never anything from the error (which is logged), so no
 * database text reaches the response. The runner reads `unavailable` as unreadable, never as a
 * refusal (a refusal is a 200 `{ listing: { refused } }`).
 */
export const UNAVAILABLE = { error: LISTING_UNREADABLE, code: 'unavailable' } as const;

/** The service the route calls; passed in by tests. */
export interface RunnerAssistantListingDeps {
  read: typeof readAssistantListing;
  access: typeof assistantListingAccess;
}

async function serviceDeps(): Promise<RunnerAssistantListingDeps> {
  const { assistantListingAccess, readAssistantListing } = await import(
    '~/server/services/app-assistant/assistant-listing.service'
  );
  return { read: readAssistantListing, access: assistantListingAccess };
}

/**
 * `POST /api/internal/app-assistant/cover/assistant-listing`: App Assistant's server runner reads
 * the store listing of the user its run grant names (never a user the body names), as
 * `readAssistantListing` judges it, behind `openRunnerCover`'s gates (secret, method, body, grant,
 * user). A run grant never impersonates. 200 `{ listing }` carries the service's whole answer,
 * refusals included; a failure is 503 {@link UNAVAILABLE}.
 */
export function runnerAssistantListingRoute(deps?: RunnerAssistantListingDeps) {
  return async (req: NextApiRequest, res: NextApiResponse) => {
    const opened = await openRunnerCover(
      req,
      res,
      body,
      'Expected { grant, app, ensure, manifest }'
    );
    if (!opened) return;
    const { grant } = opened;
    const { app, ensure, manifest } = opened.body;
    try {
      const { read, access } = deps ?? (await serviceDeps());
      const listing = await read({
        userId: grant.userId,
        app,
        ensure,
        manifest,
        access: access({ userId: grant.userId, app, impersonatedBy: null }),
      });
      return res.json({ listing });
    } catch (err) {
      logToAxiom({
        type: 'app-assistant.runner-assistant-listing.failed',
        message: `App Assistant runner listing read failed for user ${grant.userId}`,
        userId: grant.userId,
        grantId: grant.grantId,
        error: safeError(err),
      });
      return res.status(503).json(UNAVAILABLE);
    }
  };
}
