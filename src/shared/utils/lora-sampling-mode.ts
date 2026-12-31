import type { SamplingMode, Sampling } from '@civitai/shared/basemodel';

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
};

/** The sampling mode a LoRA version switches its checkpoint to, with its own band over the mode's. */
export function getLoraSamplingMode(settings: unknown): LoraSamplingMode | null {
  const s = settings as StoredSettings | null | undefined;
  return s?.samplingMode
    ? { mode: s.samplingMode, ...(s.sampling && { sampling: s.sampling }) }
    : null;
}
