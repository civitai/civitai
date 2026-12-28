import { useEffect, useMemo, useState } from 'react';
import type * as DisplayKeys from '~/shared/generation/display-keys';
import type { DisplayResource } from '~/shared/generation/display-keys';

type DisplayKeysModule = typeof DisplayKeys;

/** The fields of `image.getGenerationData` that on-site display keys are computed from. */
export type ClientDisplayKeysInput = {
  type?: string;
  onSite?: boolean;
  meta?: Record<string, unknown> | null;
  displayKeys?: string[] | null;
  resources?: {
    modelVersionId: number;
    baseModel?: string | null;
    modelType: string;
    strength?: number | null;
  }[];
};

/**
 * The resources the server hands `getGenerationDisplayKeys`, rebuilt from the response. The response
 * carries strength divided by 100, and only for LoRA-like types; the graph parse only checks that a
 * strength is a number when present, so the scale does not change the keys. `baseModel` is passed as
 * served (null included), as the server passes it.
 */
export function toDisplayResources(
  resources: NonNullable<ClientDisplayKeysInput['resources']>
): DisplayResource[] {
  return resources.map((r) => ({
    id: r.modelVersionId,
    baseModel: r.baseModel,
    model: { type: r.modelType },
    strength: r.strength ?? undefined,
  }));
}

/**
 * Whether the client has to compute display keys: an on-site generation whose response did not
 * compute them (`undefined`; the Go feed service omits them). `null` means the server computed them
 * and the graph could not resolve the meta: show all keys, nothing to compute. Songs never list
 * display keys.
 */
export function needsClientDisplayKeys(data: ClientDisplayKeysInput | undefined) {
  return !!data?.onSite && data.displayKeys === undefined && !!data.meta && data.type !== 'audio';
}

let loadedModule: DisplayKeysModule | undefined;
let loading: Promise<DisplayKeysModule> | undefined;

// Lazy: the module pulls in the generation graph, which the image detail page does not otherwise load.
function loadDisplayKeysModule() {
  loading ??= import('~/shared/generation/display-keys').then(
    (mod) => (loadedModule = mod),
    (error) => {
      loading = undefined; // let a later mount retry
      throw error;
    }
  );
  return loading;
}

function compute(mod: DisplayKeysModule, data: ClientDisplayKeysInput) {
  return mod.getGenerationDisplayKeys(
    data.meta as Record<string, unknown>,
    toDisplayResources(data.resources ?? [])
  );
}

export type ClientDisplayKeys =
  /** The response's own keys apply (off-site, or the server sent them). */
  | { status: 'not-needed' }
  /** The display-keys module is still loading. */
  | { status: 'loading' }
  /** Computed. `keys` is null when the graph cannot resolve the meta: show all keys. */
  | { status: 'ready'; keys: string[] | null }
  /** The module failed to load: show all keys. */
  | { status: 'failed' };

const NOT_NEEDED: ClientDisplayKeys = { status: 'not-needed' };
const LOADING: ClientDisplayKeys = { status: 'loading' };

/**
 * On-site display keys for a `image.getGenerationData` response that omits them, computed with the
 * same function and inputs the server uses. Starts as `loading` until the module arrives (also on
 * the server render, so hydration matches), then `ready`.
 */
export function useClientDisplayKeys(data: ClientDisplayKeysInput | undefined): ClientDisplayKeys {
  const needed = needsClientDisplayKeys(data);
  const [result, setResult] = useState<{ for: unknown; value: ClientDisplayKeys } | undefined>();
  // Once an earlier mount has loaded the module, compute during render: no empty frame. Never on
  // the server render or at hydration, where nothing has loaded it yet.
  const cached = useMemo<ClientDisplayKeys | undefined>(
    () =>
      needed && data && loadedModule
        ? { status: 'ready', keys: compute(loadedModule, data) }
        : undefined,
    [needed, data]
  );

  useEffect(() => {
    if (!needed || !data || cached) return;
    let cancelled = false;
    const settle = (value: ClientDisplayKeys) => {
      if (!cancelled) setResult({ for: data, value });
    };
    if (loadedModule) settle({ status: 'ready', keys: compute(loadedModule, data) });
    else
      loadDisplayKeysModule().then(
        (mod) => settle({ status: 'ready', keys: compute(mod, data) }),
        () => settle({ status: 'failed' })
      );
    return () => {
      cancelled = true;
    };
  }, [needed, data, cached]);

  if (!needed) return NOT_NEEDED;
  if (cached) return cached;
  if (result && result.for === data) return result.value;
  return LOADING;
}
