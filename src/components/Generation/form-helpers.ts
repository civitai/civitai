/**
 * Resource shaping and the last-used/prefetch version lookups for the generation form.
 */

import { scopedAddress } from 'form-graph';
import { allDefaultVersionIds, getSurfaces } from '@civitai/shared/basemodel2';
import type { ResourceData } from '~/shared/form-graph/generation/defs';
import { isRawAirResource } from '~/shared/utils/air';
import type { GenerationResourceValue } from '~/shared/types/generation.types';

export const GENERATION_FORM_STORAGE_KEY = 'form-graph:generation';

/**
 * Every model version id to prefetch for the compatibility modal: the default checkpoints and the
 * last-used checkpoint on every surface. GenerationTabs (prefetch) and the modal both use it, so
 * their query keys match and the modal opens on a cache hit.
 */
export function getAllSurfaceVersionIdsForPrefetch(): number[] {
  const ids = new Set(allDefaultVersionIds);
  const record = readGenerationFormRecord();
  for (const { key } of getSurfaces()) {
    const lastUsedId = getLastUsedCheckpointIdFor(key, record);
    if (lastUsedId) ids.add(lastUsedId);
  }
  return [...ids];
}

/** The form's persisted record, parsed; empty where there is none. Pass it to each lookup in a loop. */
export function readGenerationFormRecord(): Record<string, unknown> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const record = JSON.parse(localStorage.getItem(GENERATION_FORM_STORAGE_KEY) ?? '{}');
    return record && typeof record === 'object' ? record : {};
  } catch {
    return {};
  }
}

/** The model version last used on a surface, from the form's record; undefined if none. */
export function getLastUsedCheckpointIdFor(
  surface: string,
  record: Record<string, unknown> = readGenerationFormRecord()
): number | undefined {
  const model = record[scopedAddress('model', surface)] as number | { id?: unknown } | undefined;
  const id = typeof model === 'number' ? model : model?.id;
  return typeof id === 'number' ? id : undefined;
}

/** Convert a GenerationResourceValue to the form-graph ResourceData.
 * Resources arriving from the cross-domain handoff or storage may be partially
 * hydrated — `trainedWords` and `model.type` can be missing — so guard both. */
export function toResourceData(r: GenerationResourceValue): ResourceData {
  if (r.epochDetails) return r; // Shouldn't need to get fresh data for resources with epochDetails since they have all necessary info for compatibility checks (type, baseModel, epochNumber) and aren't selectable in the UI
  if (isRawAirResource(r)) return r; // Raw-AIR resources are self-contained (no ModelVersion row) — pass through whole so air/workflowId survive to submission
  return {
    id: r.id,
    baseModel: r.baseModel,
    // model.id rides along in form state (the output schema drops it); families key behaviour off it.
    model: { id: r.model?.id, type: r.model?.type } as ResourceData['model'],
    strength: r.strength,
    ...(r.samplingMode
      ? { samplingMode: r.samplingMode }
      : r.turbo && { samplingMode: 'turbo' as const }),
    ...(r.recommendedSettings && { recommendedSettings: r.recommendedSettings }),
    trainedWords: r.trainedWords && r.trainedWords.length > 0 ? r.trainedWords : undefined,
    ...(r.fileId != null && { fileId: r.fileId }),
  };
}
