/**
 * The sampling mode a LoRA version switches its checkpoint to, for the models index's
 * `versions.samplingMode`. The first key present decides, even when null: `samplingMode`, then
 * `accelerator` (its earlier name); settings saved before either carry only a turbo block.
 */
export function getVersionSamplingMode(settings: unknown): string | null {
  const s = settings as
    | { samplingMode?: string | null; accelerator?: string | null; turbo?: unknown }
    | null
    | undefined;
  if (s && 'samplingMode' in s) return s.samplingMode ?? null;
  if (s && 'accelerator' in s) return s.accelerator ?? null;
  return s?.turbo ? 'turbo' : null;
}
