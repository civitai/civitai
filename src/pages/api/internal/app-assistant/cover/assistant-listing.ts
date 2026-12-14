import { withAxiom } from '@civitai/next-axiom';
import { runnerAssistantListingRoute } from '~/server/services/app-assistant/runner-assistant-listing-route';

/**
 * POST /api/internal/app-assistant/cover/assistant-listing — the server runner's read of the run
 * user's store listing for the open app. Contract: `runnerAssistantListingRoute`.
 */
export default withAxiom(runnerAssistantListingRoute());
