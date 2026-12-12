import {
  getBaseModelsByTrainingAir,
  getSurfaceKeyFor,
  isSupported,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
import {
  parseRawAirResourceUrn,
  rawAirGenerationResource,
  rawAirResourceId,
} from '~/shared/utils/air';
import { generationGraphStore } from '~/store/generation-graph.store';

export interface RawAirSeedRequest {
  air: string;
  workflowId: string;
  name?: string | null;
}

/**
 * The base model an epoch's AIR segment lands on. Several base models train under one segment
 * (`sdxl` also holds Illustrious and Pony), so the surface the segment names comes first (exactly,
 * then by prefix: `wan`), and on each surface its default; the first that generates wins.
 */
export function baseModelForTrainedAir(segment: string): string | undefined {
  const candidates = getBaseModelsByTrainingAir(segment);
  const seg = segment.toLowerCase();
  const surfaceOf = (b: string) => getSurfaceKeyFor(b)?.toLowerCase() ?? '';
  const rank = (b: string) => (surfaceOf(b) === seg ? 0 : surfaceOf(b).startsWith(seg) ? 1 : 2);
  return [...candidates]
    .sort((a, b) => rank(a) - rank(b))
    .flatMap((b) => [resolveBaseModel(getSurfaceKeyFor(b)), b])
    .find((b): b is string => !!b && candidates.includes(b) && isSupported(b, 'generation'));
}

/**
 * Seed the generator with a raw orchestrator blob AIR — a training epoch's
 * weights, no ModelVersion row. The workflowId names the training run the
 * server verifies ownership against. Shared by the `/generate?air=` deep link
 * and the embedded Training Studio's in-place handoff. Returns false when no
 * base model that generates trains under the AIR.
 */
export function seedRawAirResource({ air, workflowId, name }: RawAirSeedRequest): boolean {
  const parsed = parseRawAirResourceUrn(air);
  if (!parsed) return false;
  const baseModel = baseModelForTrainedAir(parsed.ecosystem);
  if (!baseModel) return false;

  const resource = rawAirGenerationResource({
    id: rawAirResourceId(air),
    air,
    workflowId,
    name,
    baseModel,
  });

  generationGraphStore.setData({
    params: { baseModel },
    resources: [resource],
    runType: 'run',
  });
  return true;
}
