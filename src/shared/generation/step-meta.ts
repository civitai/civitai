import type { CivitaiResource } from '~/server/schema/image.schema';
import type { NormalizedWorkflowMetadata } from '~/server/services/orchestrator';
import { isRawAirResource } from '~/shared/utils/air';
import { removeEmpty } from '~/utils/object-helpers';
import { parseAIR } from '~/utils/string-helpers';

/**
 * The post meta for a generated output, from its step's params and resources. Shared because the
 * generator builds it in the browser and `post.addGeneratedMedia` builds it on the server, and the
 * two have to agree on what a post records about a generation.
 */
export function getStepMeta(step?: {
  params?: Partial<NormalizedWorkflowMetadata['params']>;
  resources?: NormalizedWorkflowMetadata['resources'];
}): any {
  if (!step) return;
  const metaParams = step.params;
  const metaResources = step.resources;
  // Raw-AIR training epochs have no ModelVersion: their blob key parses to a NaN version id,
  // which fails civitaiResourceSchema and blocks posting the image.
  const civitaiResources = metaResources
    ?.filter((args) => !isRawAirResource(args))
    .map((args): CivitaiResource => {
      if ('air' in args && typeof args.air === 'string') {
        const { version, type } = parseAIR(args.air);
        return { modelVersionId: version, type, weight: args.strength };
      } else {
        return { modelVersionId: args.id, type: args.model.type, weight: args.strength };
      }
    });
  // remove 'resources' due to property being set on video gen
  const { resources, ...params } = (metaParams ?? {}) as Record<string, unknown> & {
    resources: any;
  };

  return removeEmpty({
    ...params,
    civitaiResources,
  });
}
