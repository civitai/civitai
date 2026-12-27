import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { getFeatureFlagsLazy } from '~/server/services/feature-flags.service';
import { createCaseRoute } from '~/server/takedown-requests/case-route';
import { withPreviewApiGate } from '~/server/auth/preview-api-gate';

// Room for a full links answer (200 links of 2,000 characters) in any alphabet, past Next's 1mb default.
export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

export default withPreviewApiGate(
  createCaseRoute({
    formsOpen: async (req, res) => {
      const session = await getApiAuthSession({ req, res }, { whenBanned: 'anonymous' });
      return !!getFeatureFlagsLazy({ user: session?.user, req }).takedownRequests;
    },
  })
);
