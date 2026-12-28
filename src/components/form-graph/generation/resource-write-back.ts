import {
  needsHydration,
  type PartialResourceValue,
} from '~/components/generation_v2/inputs/resource-select.utils';
import type { ResourceData } from '~/store/resource-data.store';
import { asResourceValue } from '~/shared/utils/resource.utils';
import { withFilePick } from '~/components/generation_v2/inputs/file-pick';

/**
 * The graph reads hydrated data (the checkpoint's base model, a LoRA's sampling mode), but the store
 * holds a default checkpoint, or a resource saved by an earlier release, as a bare id.
 */
export function hydratedResourcesPatch(
  state: Record<string, unknown>,
  getResourceData: (id: number) => ResourceData | undefined
) {
  function hydrated(value: PartialResourceValue | undefined) {
    if (!value?.id || !needsHydration(value)) return undefined;
    const data = getResourceData(value.id);
    return data && withFilePick(asResourceValue(data, value.strength), value);
  }
  const model = hydrated(state.model as PartialResourceValue | undefined);
  const vae = hydrated(state.vae as PartialResourceValue | undefined);
  const resources = Array.isArray(state.resources)
    ? (state.resources as PartialResourceValue[])
    : [];
  const filled = resources.map(hydrated);
  const anyResource = filled.some(Boolean);
  if (!model && !vae && !anyResource) return undefined;
  return {
    ...(model && { model }),
    ...(vae && { vae }),
    ...(anyResource && { resources: resources.map((r, i) => filled[i] ?? r) }),
  };
}
