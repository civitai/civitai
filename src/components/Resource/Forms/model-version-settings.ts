import type { ModelVersionUpsertInput } from '~/server/schema/model-version.schema';

type Settings = ModelVersionUpsertInput['settings'];

/**
 * The accelerator block belongs to LoRA types on a base model with an accelerator row, and the
 * editor renders it only there. A value left in the form from a template, a stale
 * draft or a base-model change is a leftover, not a choice: sent as-is, the server refuses the
 * whole save, so the blocks the editor did not render are dropped here.
 */
export function scopeRecommendedSettings(
  settings: Settings,
  rendered: { acceleratorSection: boolean }
): Settings {
  if (!settings) return settings;
  const accelerator = rendered.acceleratorSection ? settings.accelerator : undefined;
  return {
    ...settings,
    accelerator,
    sampling: accelerator ? settings.sampling : undefined,
    turbo: undefined,
  };
}
