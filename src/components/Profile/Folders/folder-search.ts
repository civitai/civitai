import { foldDiacritics } from '~/utils/fold-diacritics';

/** Items fetched per request by a folder search. */
export const folderSearchPageSize = 100;
/**
 * Images have no text filter scoped to a collection, so their search pages the folder in and matches
 * on the client; this caps how many pages one step of that loads.
 */
export const folderSearchImagePages = 5;

const fold = (text: string) => foldDiacritics(text).toLowerCase();

/** The query's words, case- and accent-folded; empty when there is nothing to search for. */
export function folderSearchTerms(query: string) {
  return fold(query).split(/\s+/).filter(Boolean);
}

/** True when every term appears in at least one of the item's texts. */
export function matchesFolderSearch(terms: string[], texts: (string | null | undefined)[]) {
  const haystack = fold(texts.filter(Boolean).join(' '));
  return terms.every((term) => haystack.includes(term));
}

/** Whether the client-side image search should fetch another page on its own. */
export function shouldLoadNextPage({
  hasNextPage,
  isFetching,
  isError,
  pagesLoaded,
  maxPages,
}: {
  hasNextPage: boolean;
  isFetching: boolean;
  isError: boolean;
  pagesLoaded: number;
  maxPages: number;
}) {
  return hasNextPage && !isFetching && !isError && pagesLoaded < maxPages;
}
