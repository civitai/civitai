import { getGateRuleState } from '~/server/services/generation/generation.service';
import { pushGatedBaseModels } from '~/server/services/orchestrator/models';
import { createJob } from './job';

/**
 * Re-sends the orchestrator's gated base-model list from the stored gate rules. A gate save pushes
 * it too; this repairs a push that failed or was skipped, two saves whose pushes landed out of
 * order, and seeds the list after a deploy.
 */
export const pushGatedBaseModelsJob = createJob(
  'push-gated-base-models',
  '*/10 * * * *',
  async () => ({ pushed: await pushGatedBaseModels(await getGateRuleState()) })
);
