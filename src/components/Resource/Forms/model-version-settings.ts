import type { ModelVersionUpsertInput } from '~/server/schema/model-version.schema';

type Settings = ModelVersionUpsertInput['settings'];

/**
 * Drops the settings blocks the editor did not render. A value left in the form by a template, a
 * stale draft or a base-model change is a leftover, not a choice, and the server refuses the whole
 * save on it.
 */
export function scopeRecommendedSettings(
  settings: Settings,
  rendered: { samplingModeSection: boolean }
): Settings {
  if (!settings) return settings;
  const samplingMode = rendered.samplingModeSection ? settings.samplingMode : undefined;
  return {
    ...settings,
    samplingMode,
    sampling: samplingMode ? settings.sampling : undefined,
    turbo: undefined,
  };
}
