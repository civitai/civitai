import { getBaseModel, getSurfaceKeyFor, resolveBaseModel } from '@civitai/shared/basemodel2';

/**
 * The key the generator's arms, family graphs and handlers branch on (`ecosystem`), for a base model
 * or an old ecosystem key: the base model's `legacyEcosystemKey`, else its surface key.
 */
export function familyKeyFor(value: string | null | undefined): string | undefined {
  const baseModel = resolveBaseModel(value);
  if (!baseModel) return undefined;
  return getBaseModel(baseModel)?.legacyEcosystemKey ?? getSurfaceKeyFor(baseModel);
}

/**
 * A raw payload's selection in one shape: `baseModel`, and `ecosystem` as its family key, which the
 * server's pre-parse normalizers read. Older params and callers send an ecosystem key, in
 * `ecosystem` or in the legacy `baseModel` field, so a `baseModel` that is no base model key
 * yields to `ecosystem`. Idempotent.
 */
export function normalizeSelection<R extends Record<string, unknown>>(raw: R): R {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const given = str(raw.baseModel);
  const baseModel =
    (given && getBaseModel(given) ? given : undefined) ??
    resolveBaseModel(str(raw.ecosystem)) ??
    resolveBaseModel(given);
  if (!baseModel) return raw;
  const ecosystem = familyKeyFor(baseModel);
  if (baseModel === given && ecosystem === raw.ecosystem) return raw;
  return { ...raw, baseModel, ecosystem };
}
