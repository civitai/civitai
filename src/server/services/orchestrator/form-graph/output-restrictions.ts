import {
  baseModelsOfSpelling,
  isMatureRestricted,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
import { workflowConfigByKey } from '~/shared/generation/config/workflows';

const restrictsGeneration = (baseModel: string | undefined) =>
  isMatureRestricted(baseModel, 'generation');

// SDXL holds SDXL Turbo but is not restricted: an ecosystem restricts only when every base in it does.
const ecosystemRestrictsGeneration = (ecosystem: string) => {
  const bases = baseModelsOfSpelling(ecosystem);
  return bases.length > 0 && bases.every(restrictsGeneration);
};

/**
 * Whether a submit's output is held to PG-13 with mature content refused: the caller flags a
 * private generation, the `workflow` is `sfwOnly`, the selected `baseModel` or the
 * `ecosystem` restricts it, or any resource's base model does. The selection counts even with
 * resources, so a request on a restricted base model stays capped whatever its resources are
 * labelled, raw-AIR epochs (which carry no base model) included.
 */
export function capsGenerationOutput({
  isPrivateGeneration = false,
  workflow,
  baseModels,
  baseModel,
  ecosystem,
}: {
  isPrivateGeneration?: boolean;
  workflow?: string;
  baseModels: (string | undefined)[];
  /** The generator's selection, or the ecosystem key an older client or family sends in its place. */
  baseModel?: string;
  /** An older ecosystem key or an AIR, in any case, from a caller naming no base model. */
  ecosystem?: string;
}) {
  if (isPrivateGeneration) return true;
  if (workflow && workflowConfigByKey.get(workflow)?.sfwOnly) return true;
  if (restrictsGeneration(resolveBaseModel(baseModel))) return true;
  if (ecosystem && ecosystemRestrictsGeneration(ecosystem)) return true;
  return baseModels.some(restrictsGeneration);
}

/**
 * The maturity fields of a submit body: the cap when `capOutput`, else the caller's refusal. A
 * submit never asks for mature content outright; the orchestrator decides it when the flag is unset.
 */
export function outputRestrictions(capOutput: boolean, allowMatureContent: boolean | undefined) {
  if (capOutput) return { nsfwLevel: 'pg13' as const, allowMatureContent: false };
  return allowMatureContent === false ? { allowMatureContent: false } : {};
}
