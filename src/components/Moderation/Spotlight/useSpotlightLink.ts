import { useDebouncedValue } from '@mantine/hooks';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { SpotlightSurface } from '~/components/Moderation/Spotlight/spotlight.api';
import { resolveSpotlightLink } from '~/components/Moderation/Spotlight/spotlight.api';

export const SPOTLIGHT_RESOLVE_DEBOUNCE_MS = 400;

/**
 * Resolves `url` once it has been still for the debounce, at once through `resolveNow` (a paste), and
 * at once for the link the form opened with. Each link is its own query, so an older link's answer
 * never shows for a newer one.
 */
export function useSpotlightLink(
  surface: SpotlightSurface,
  url: string,
  target: 'entity' | 'article' = 'entity'
) {
  const link = url.trim();
  const [committed, setCommitted] = useState(link);
  const [debounced] = useDebouncedValue(link, SPOTLIGHT_RESOLVE_DEBOUNCE_MS);
  useEffect(() => setCommitted(debounced), [debounced]);

  const query = useQuery({
    queryKey: ['spotlight-resolve', surface, target, committed],
    queryFn: () => resolveSpotlightLink(surface, committed, target),
    enabled: !!committed,
    retry: false,
  });

  const current = !!link && committed === link;
  return {
    result: current ? query.data ?? null : null,
    error: current && query.error ? query.error.message : null,
    loading: !!link && (!current || query.isPending),
    resolveNow: (value: string) => setCommitted(value.trim()),
  };
}
