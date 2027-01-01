import { useMemo } from 'react';
import { expandHiddenPreferences } from '~/shared/hidden-preferences/compact';
import { useShellSeedsPending } from '~/components/Shell/shell-bootstrap-context';
import { trpc } from '~/utils/trpc';

export const useQueryHiddenPreferences = () => {
  // On a shell boot the page data's `trpcState` carries them, as a full render's does.
  const held = useShellSeedsPending();
  const { data, ...query } = trpc.hiddenPreferences.getHidden.useQuery(undefined, {
    trpc: { context: { skipBatch: true } },
    enabled: !held,
  });
  // Held is still loading: a query that is off reports `isLoading` false, and the hidden filters
  // must not read as settled before the viewer's preferences are in.
  const rest = { ...query, isLoading: query.isLoading || held };
  // `getHidden` may return the COMPACT wire shape (id-only arrays, flag-gated by
  // `hiddenPrefsCompact`) or the legacy object shape. `expandHiddenPreferences`
  // normalizes BOTH — plus undefined and older-field-missing responses — into
  // the legacy `HiddenPreferenceTypes` shape so downstream consumers are
  // untouched. Per-field coalescing (every key defaults to `[]`) is preserved:
  // rolling deploys / stale SSR hydration can serve a response that predates a
  // field (e.g. `hiddenModel3Ds`), which would otherwise crash a consumer on
  // `.map(...)`. This makes THIS bundle (and any later one) robust to either
  // shape — but a PRE-PR bundle has no expander and breaks on the compact shape,
  // so the `hiddenPrefsCompact` Flipt ramp must wait until this bundle is
  // deployed everywhere (see `~/shared/hidden-preferences/compact`).
  const _data = useMemo(() => expandHiddenPreferences(data), [data]);
  return { data: _data, ...rest };
};

export const useHiddenPreferencesData = () => {
  const { data } = useQueryHiddenPreferences();
  return data;
};
