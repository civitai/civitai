import type { SamplingMode, Sampling } from '@civitai/shared/basemodel2';

const samplingModeNames: Record<SamplingMode, string> = {
  turbo: 'Turbo',
  lightning: 'Lightning',
  hyper: 'Hyper',
  lcm: 'LCM',
};

export const samplingModeName = (mode: SamplingMode) => samplingModeNames[mode];

/** The name uploaders use for a mode's LoRAs, e.g. "Turbo LoRA". */
export const samplingModeLoraLabel = (mode: SamplingMode) => `${samplingModeNames[mode]} LoRA`;

export type LoraSamplingMode = { mode: SamplingMode; sampling?: Partial<Sampling> };

type StoredSettings = {
  samplingMode?: SamplingMode | null;
  sampling?: Partial<Sampling> | null;
  turbo?: Partial<Sampling> | null;
};

/**
 * The sampling mode a LoRA version switches its checkpoint to, with its own band over the mode's.
 * `samplingMode` decides, even when null. Settings saved before it have only a turbo block, which
 * reads as mode turbo with the block as its band.
 */
export function getLoraSamplingMode(settings: unknown): LoraSamplingMode | null {
  const s = readSamplingModeSettings(settings as StoredSettings | null | undefined);
  return s?.samplingMode
    ? { mode: s.samplingMode, ...(s.sampling && { sampling: s.sampling }) }
    : null;
}

/**
 * Stored settings as the editor holds them: the sampling mode and its band, under `samplingMode`
 * only, with no turbo block.
 */
export function readSamplingModeSettings<T extends StoredSettings | null | undefined>(
  settings: T
): T {
  if (!settings || !('samplingMode' in settings || 'turbo' in settings)) return settings;
  const { turbo, ...rest } = settings;
  if ('samplingMode' in rest) return rest as T;
  if (!turbo) return rest as T;
  return { ...rest, samplingMode: 'turbo', sampling: turbo } as T;
}

/**
 * The settings a save writes. A turbo LoRA also keeps a full turbo block, its own band over
 * `turboPreset` (the mode's catalogue band), so code that reads only that block still reads it as
 * turbo: a server or client from the previous release mid-deploy, or after a rollback.
 */
export function writeSamplingModeSettings<T extends StoredSettings | null | undefined>(
  settings: T,
  turboPreset: Sampling | undefined
): T {
  const read = readSamplingModeSettings(settings);
  if (!read || read.samplingMode !== 'turbo' || !turboPreset) return read;
  // A blank band parses to a key holding undefined, which would spread over the preset's.
  const own = Object.fromEntries(Object.entries(read.sampling ?? {}).filter(([, v]) => v));
  const turbo = { ...turboPreset, ...own };
  if (!turbo.steps || !turbo.cfgScale) return read;
  return { ...read, turbo } as T;
}
