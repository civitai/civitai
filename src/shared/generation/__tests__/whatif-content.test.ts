import { omit } from 'lodash-es';
import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { reconcileSelectors } from '~/shared/form-graph/generation/reconcile';
import { getBaseModelsForWorkflow } from '~/shared/generation/config/workflow-availability';
import { workflowConfigsArray } from '~/shared/generation/config/workflows';
import type { GenerationCtx } from '~/shared/generation/context';
import { WHAT_IF_CONTENT_DEFAULTS, WHAT_IF_CONTENT_KEYS } from '../whatif-content';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

const audio = workflowConfigsArray
  .filter((w) => w.category === 'audio')
  .flatMap((w) => getBaseModelsForWorkflow(w.key).map((baseModel) => [w.key, baseModel] as const));

// The client drops the content keys from a cost estimate; the server must put back every one a
// graph requires, or the estimate fails to parse and the form shows no price.
describe('whatIf content defaults', () => {
  it.each(audio)(
    '%s on %s parses with its content left out, in every mode',
    (workflow, baseModel) => {
      const store = generationHub.createStore({ ext: EXT });
      store.set({ workflow, baseModel });
      const modes = store.getSnapshot().keys.includes('musicMode') ? ['simple', 'custom'] : [];
      for (const patch of [{}, ...modes.map((musicMode) => ({ musicMode }))]) {
        store.set(patch);
        const filled = Object.fromEntries(
          store
            .getSnapshot()
            .keys.filter((k) => WHAT_IF_CONTENT_KEYS.includes(k))
            .map((k) => [k, 'x'])
        );
        store.set(filled);
        const sent = omit(
          store.getSnapshot().state as Record<string, unknown>,
          WHAT_IF_CONTENT_KEYS
        );
        const result = generationHub.parse(
          reconcileSelectors({ ...WHAT_IF_CONTENT_DEFAULTS, ...sent }).raw,
          EXT
        );
        expect(result.success ? [] : Object.keys(result.errors), JSON.stringify(patch)).toEqual([]);
      }
    }
  );
});
