import type { AcceleratorKind, Sampling } from '@civitai/shared/basemodel2';

const acceleratorNames: Record<AcceleratorKind, string> = {
  turbo: 'Turbo',
  lightning: 'Lightning',
  hyper: 'Hyper',
  lcm: 'LCM',
};

export const acceleratorName = (kind: AcceleratorKind) => acceleratorNames[kind];

/** The name uploaders use for a kind's LoRAs, e.g. "Turbo LoRA". */
export const acceleratorLoraLabel = (kind: AcceleratorKind) => `${acceleratorNames[kind]} LoRA`;

export type LoraAccelerator = { kind: AcceleratorKind; sampling?: Partial<Sampling> };

type StoredSettings = {
  accelerator?: AcceleratorKind | null;
  sampling?: Partial<Sampling> | null;
  turbo?: Partial<Sampling> | null;
};

/**
 * The accelerator a LoRA version is a variant of, with its own band over the target's. Settings
 * saved before `accelerator` existed have no such key, and their turbo block reads as kind turbo
 * with the block as its band.
 */
export function getLoraAccelerator(settings: unknown): LoraAccelerator | null {
  const s = settings as StoredSettings | null | undefined;
  if (s && 'accelerator' in s)
    return s.accelerator
      ? { kind: s.accelerator, ...(s.sampling && { sampling: s.sampling }) }
      : null;
  if (s?.turbo) return { kind: 'turbo', sampling: s.turbo };
  return null;
}

/**
 * Stored settings as the editor holds them: the accelerator and its band, no turbo block. An
 * `accelerator` key, even null, decides; only settings saved before it existed have none.
 */
export function readAcceleratorSettings<T extends StoredSettings | null | undefined>(
  settings: T
): T {
  if (!settings || !('turbo' in settings)) return settings;
  const { turbo, ...rest } = settings;
  if ('accelerator' in rest || !turbo) return rest as T;
  return { ...rest, accelerator: 'turbo', sampling: turbo } as T;
}

/**
 * The settings a save writes. A turbo LoRA also keeps a full turbo block, its own band over
 * `turboPreset` (the target's catalogue band), so code that predates `accelerator` still reads it
 * as turbo: a server or client from the previous release mid-deploy, or after a rollback.
 */
export function writeAcceleratorSettings<T extends StoredSettings | null | undefined>(
  settings: T,
  turboPreset: Sampling | undefined
): T {
  const read = readAcceleratorSettings(settings);
  if (!read || read.accelerator !== 'turbo' || !turboPreset) return read;
  // A blank band parses to a key holding undefined, which would spread over the preset's.
  const own = Object.fromEntries(Object.entries(read.sampling ?? {}).filter(([, v]) => v));
  const turbo = { ...turboPreset, ...own };
  // The previous release needs both bands.
  if (!turbo.steps || !turbo.cfgScale) return read;
  return { ...read, turbo } as T;
}
