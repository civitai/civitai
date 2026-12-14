import { debouncedQuote } from '$lib/debounced-quote.svelte';
import { backend } from '$lib/host';

/**
 * Select's live check of the pasted custom base AIRs (the submit runs the same check again). A
 * failed lookup is no verdict, so it never holds the user; only a refusal does.
 */
export function customModelCheck(getAirs: () => string[]) {
  const distinct = () => [...new Set(getAirs())].sort();
  const verdicts = debouncedQuote<Record<string, string | null>>(
    () => (distinct().length > 0 ? distinct().join('\n') : null),
    async () =>
      Object.fromEntries(
        await Promise.all(
          distinct().map(async (air) => [
            air,
            await backend()
              .customModelProblem(air)
              .catch(() => null),
          ])
        )
      )
  );
  return {
    /** A pasted AIR is waiting on its check. */
    get pending() {
      return getAirs().length > 0 && verdicts.value === undefined;
    },
    /** Why this AIR can't be trained on; null while unchecked, when it can, or when the check failed. */
    problem(air: string | undefined): string | null {
      return air ? verdicts.value?.[air.trim()] ?? null : null;
    },
  };
}
