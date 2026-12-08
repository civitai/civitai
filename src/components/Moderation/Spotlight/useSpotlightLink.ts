import { useCallback, useEffect, useRef, useState } from 'react';
import type { SpotlightSurface } from '~/components/Moderation/Spotlight/spotlight.api';
import { resolveSpotlightLink } from '~/components/Moderation/Spotlight/spotlight.api';
import type { ResolvedSpotlight } from '~/server/schema/landing-spotlight.schema';

export const SPOTLIGHT_RESOLVE_DEBOUNCE_MS = 400;

type LinkState = {
  /** The link `result` or `error` belongs to. */
  url: string;
  result: ResolvedSpotlight | null;
  error: string | null;
};
const EMPTY: LinkState = { url: '', result: null, error: null };

/**
 * Resolves `url` once it has been still for the debounce, or at once through `resolveNow` (a paste).
 * Only the latest request's answer is kept: an older one that arrives later is dropped.
 */
export function useSpotlightLink(
  surface: SpotlightSurface,
  url: string,
  target: 'entity' | 'article' = 'entity'
) {
  const [state, setState] = useState<LinkState>(EMPTY);
  const latest = useRef(0);
  const requested = useRef<string | null>(null);

  const resolveNow = useCallback(
    async (value: string) => {
      const link = value.trim();
      if (link === requested.current) return;
      requested.current = link;
      const request = ++latest.current;
      if (!link) return setState(EMPTY);
      try {
        const result = await resolveSpotlightLink(surface, link, target);
        if (request === latest.current) setState({ url: link, result, error: null });
      } catch (e) {
        if (request === latest.current)
          setState({ url: link, result: null, error: (e as Error).message });
      }
    },
    [surface, target]
  );

  useEffect(() => {
    const timer = setTimeout(() => resolveNow(url), SPOTLIGHT_RESOLVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [url, resolveNow]);

  const current = state.url === url.trim();
  return {
    result: current ? state.result : null,
    error: current ? state.error : null,
    loading: !!url.trim() && !current,
    resolveNow,
  };
}
