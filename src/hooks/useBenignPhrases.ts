import { useMemo } from 'react';
import { buildBenignPhraseRegex, stripBenignPhrasesWith } from '~/shared/utils/benign-phrases';
import { trpc } from '~/utils/trpc';

/**
 * The moderator benign lists for gates that run in the browser: the POI / minor checks, and the
 * profanity check where the server runs none (see `getClientBenignLists`). Edge-cached and
 * refetched, so an addition and a removal both reach an open search box within minutes.
 *
 * Pass `enabled: false` while there is no text to judge. The search box mounts in the header of
 * every page, and a list that only matters once someone types is not worth a request on every page
 * load. Disabled, the hook still returns a list another caller already loaded; with none loaded it
 * strips nothing and `settled` stays false, exactly the state before the fetch lands.
 */
export function useBenignPhrases({ enabled = true }: { enabled?: boolean } = {}) {
  // Finite staleTime, deliberately. The reason a moderator DELETES a benign phrase is that it
  // stripped too much — under `staleTime: Infinity` that deletion never reaches an open tab,
  // so a revocation had no propagation bound at all while an addition was capped at the
  // edge's TTL.
  const { data, isFetched } = trpc.system.getBenignPhrases.useQuery(undefined, {
    staleTime: 10 * 60 * 1000,
    gcTime: Infinity,
    enabled,
  });

  const promptPattern = useMemo(() => buildBenignPhraseRegex(data?.prompt ?? []), [data?.prompt]);
  const profanityWords = data?.profanityWords;

  return useMemo(
    () => ({
      // `?? null`, NOT `?? []`. The two mean different things downstream: `null` is "no
      // moderator row, use the list shipped in the bundle", `[]` is "a moderator deleted every
      // entry, honour that". Collapsing them here would re-read three ordinary states — before
      // the query resolves, after a failed fetch, and before the seed migration is applied —
      // as a deliberate emptying, dropping the shipped words on every one of them.
      profanityWords: profanityWords ?? null,
      /**
       * Whether the fetch has SETTLED — not whether it succeeded. Until it settles, `strip` is
       * the identity function and the gates judge the RAW query; that direction is safe (they
       * flag more, not less), but a caller with a side effect — a tracking event, a report —
       * should wait, since firing one for a phrase a moderator whitelisted is the thing this
       * exists to stop.
       *
       * On `isSuccess` this would stay false forever after a failed fetch, silently
       * suppressing that side effect for the life of the session. A failed fetch means there
       * IS no whitelist, which is exactly when there is no reason to withhold.
       */
      settled: isFetched,
      /** Blank whitelisted phrases before a detection check — never for display or query. */
      strip: (text: string | undefined) => stripBenignPhrasesWith(text, promptPattern),
    }),
    [promptPattern, profanityWords, isFetched]
  );
}
