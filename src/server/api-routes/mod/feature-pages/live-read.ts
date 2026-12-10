import { TRPCError } from '@trpc/server';
import { featurePageLiveCountSchema } from '~/server/schema/feature-pages.schema';
import { runLiveReadDiagnostic } from '~/server/services/feature-pages/live-read';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('featurePages.liveRead', {
  method: 'GET',
  summary:
    "Proves the data platform's connector serves Feature Pages comments: discovery, then the signed comment count for one subject, through the relay.",
  returns:
    "{ verdict: 'serving' | 'not_configured' | 'failing', steps: { discovery, count: { ok, httpStatus?, elapsedMs, code?, reason?, verified?, body? } } }",
  notes: [
    'Read-only. 200 only when the count answer verified; 503 with the same body otherwise.',
    'Does not need the feature-pages-live-read flag. With FEATURE_PAGES_CONN_URL or FEATURE_PAGES_CONN_KEYS unset it answers not_configured.',
    'The count step returns the raw count entity with its meta, verified or not. The list view is never called.',
    'A timeout from every step: check that the serving pod can reach the relay before blaming the connector.',
  ],
  rateLimit: { max: 10, windowSeconds: 60 },
  // Any subject URN of the right shape: a count of 0 for an unknown one still proves the read.
  input: featurePageLiveCountSchema,
  async handler({ subject }) {
    const result = await runLiveReadDiagnostic(subject);
    // A 503's message is sent as the JSON body (handleEndpointError), so the body survives.
    if (result.verdict !== 'serving')
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: JSON.stringify(result) });
    return result;
  },
});
