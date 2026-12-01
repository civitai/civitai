import { logToAxiom } from '~/server/logging/client';
import { noSelector, runCurationExclusion } from '~/server/services/curation-exclusion.service';
import { createJob } from './job';

// Default-off: `flag-off` until CURATION_EXCLUSION_AUTO_FEATURE is on, and `no-selector` until a
// selector is wired, so this applies nothing as shipped.
export const curationExclusionAutoFeature = createJob(
  'curation-exclusion-auto-feature',
  '40 * * * *',
  async () => {
    const result = await runCurationExclusion(noSelector);
    if ('reason' in result) {
      if (result.reason !== 'flag-off')
        logToAxiom({
          type: 'job-misconfigured',
          name: 'curation-exclusion-auto-feature',
          reason: result.reason,
        });
    } else
      logToAxiom({
        type: 'job-summary',
        name: 'curation-exclusion-auto-feature',
        payload: { applied: result.applied, selected: result.selected },
      });
    return result;
  }
);
