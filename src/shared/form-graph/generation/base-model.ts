import { getBaseModel, getSurfaceKeyFor, resolveBaseModel } from '@civitai/shared/basemodel2';
import { legacyEcosystemsOf } from '~/shared/generation/gates';

/**
 * A raw payload's selection as a base model key. Older params, presets and callers send an
 * ecosystem key, in `ecosystem` or in the legacy `baseModel` field, so a `baseModel` that is no
 * base model key yields to `ecosystem`, read by `resolveBaseModel`. Idempotent.
 */
export function normalizeSelection<R extends Record<string, unknown>>(
  raw: R
): R & { baseModel?: string } {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const given = str(raw.baseModel);
  const baseModel =
    (given && getBaseModel(given) ? given : undefined) ??
    resolveBaseModel(str(raw.ecosystem)) ??
    resolveBaseModel(given);
  if (!('ecosystem' in raw) && (!baseModel || baseModel === given)) return raw;
  const { ecosystem: _legacy, ...rest } = raw;
  return (baseModel ? { ...rest, baseModel } : rest) as unknown as R;
}

/**
 * `values` with the ecosystem key of their base model beside it, for the release before base
 * models, which reads only `ecosystem`: on submits and price checks that reach one of its servers
 * mid-deploy, and on stored params and presets it reads after a rollback. `normalizeSelection`
 * drops it again.
 */
export function withLegacyEcosystem<T extends Record<string, unknown>>(
  values: T
): T & { ecosystem?: string } {
  const baseModel = typeof values.baseModel === 'string' ? values.baseModel : undefined;
  const ecosystem = baseModel && legacyEcosystemsOf([baseModel])[0];
  return ecosystem ? { ...values, ecosystem } : values;
}

/** The surface stored params name, whether they record a base model or an older ecosystem key. */
export function surfaceOfParams(params: Record<string, unknown>): string | undefined {
  return getSurfaceKeyFor(normalizeSelection(params).baseModel as string | undefined);
}

/**
 * The computed keys stripped from stored params, minus `baseModel`: LTX's and Wan's computed value
 * is the base model the run used.
 */
export function storedComputedKeys(keys: readonly string[] | undefined): Set<string> {
  const stripped = new Set(keys);
  stripped.delete('baseModel');
  return stripped;
}

/**
 * The surface a saved preset shows under, read from its ecosystem key: every release writes that
 * column, while one without `surface` can change a row's ecosystem and leave its surface stale.
 * `surface` answers only for a key the catalogue no longer resolves.
 */
export function presetSurfaceOf(preset: { surface?: string | null; ecosystem: string }): string {
  return getSurfaceKeyFor(preset.ecosystem) ?? preset.surface ?? preset.ecosystem;
}
