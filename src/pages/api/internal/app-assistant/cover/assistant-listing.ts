import type { NextApiResponse } from 'next';
import type { AxiomAPIRequest } from '@civitai/next-axiom';
import { withAxiom } from '@civitai/next-axiom';
import * as z from 'zod';
import { LISTING_UNREADABLE } from '@civitai/app-assistant';
import { logToAxiom, safeError } from '~/server/logging/client';
import { openRunnerCover } from '~/server/services/app-assistant/runner-cover';
import { assistantListingReadSchema } from '~/server/schema/blocks/assistant-listing.schema';

/**
 * POST /api/internal/app-assistant/cover/assistant-listing
 *
 * App Assistant's server runner reads, for the user its run grant names, their own store listing
 * for the open app as App Assistant judges it (`readAssistantListing`): what its report_ready,
 * submit_for_review and show_listing read, the same service the page's
 * `appListings.getMyAssistantListing` calls. With `ensure`, the app's draft listing is made first
 * when it has none (only for an app that is one of the user's own sandboxes).
 *
 * Called only by the runner, with `Authorization: Bearer <ASSISTANT_RUNNER_SECRET>`. Body:
 *   { grant, app, ensure, manifest }
 *
 * 200 `{ listing }`, civitai's whole answer (`AssistantListingAnswer`): the listing; `{ refused }`
 * when none can be made (its reasons are `AssistantListingRefusal` in `listing-state.ts`);
 * `{ unlisted: 'approved' }` for an approved app of theirs with no
 * listing row; or null (no listing of theirs, and none was made).
 * Every refusal is `openRunnerCover`'s (secret, method, body, grant, user gates), or 503 `unavailable`.
 */
const body = assistantListingReadSchema.extend({ grant: z.string().min(1).max(4096) });

/**
 * The one failure answer: a fixed message, never anything from the error (which is logged), so no
 * database text reaches the response. The runner reads `unavailable` as unreadable, never as a
 * refusal (a refusal is a 200 `{ listing: { refused } }`).
 */
const UNAVAILABLE = { error: LISTING_UNREADABLE, code: 'unavailable' } as const;

export default withAxiom(async (req: AxiomAPIRequest, res: NextApiResponse) => {
  const opened = await openRunnerCover(req, res, body, 'Expected { grant, app, ensure, manifest }');
  if (!opened) return;
  const { grant } = opened;
  const { app, ensure, manifest } = opened.body;
  try {
    const { assistantListingAccess, readAssistantListing } = await import(
      '~/server/services/app-assistant/assistant-listing.service'
    );
    const listing = await readAssistantListing({
      userId: grant.userId,
      app,
      ensure,
      manifest,
      access: assistantListingAccess({ userId: grant.userId, app, impersonatedBy: null }),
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
});
