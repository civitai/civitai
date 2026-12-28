import type { InstantSearchProps } from 'react-instantsearch';
import { emptyMeiliResults } from '~/components/Search/emptySearchClient';
import { createResilientSearchClient } from '~/components/Search/resilientSearchClient';
import { autocompleteAvailability } from '~/components/Search/search-availability.store';
import { withSemanticArticleSearch } from '~/components/Search/semanticArticleSearchClient';
import { withSemanticComicSearch } from '~/components/Search/semanticComicSearchClient';
import { withSemanticImageSearch } from '~/components/Search/semanticImageSearchClient';
import { withSemanticModel3DSearch } from '~/components/Search/semanticModel3DSearchClient';
import { createSongSearch, withSongSearch } from '~/components/Search/songSearchClient';
import { withUserHydration } from '~/components/Search/userHydration';

type SearchClient = NonNullable<InstantSearchProps['searchClient']>;

/**
 * Wrapped so a Meili outage degrades to empty results instead of an uncaught
 * `MeiliSearchCommunicationError`. On fallback it flips the autocomplete availability flag so the
 * dropdown shows its "Error" item (the swallowed error never reaches `useInstantSearch().status`).
 */
export function createAutocompleteSearchClient(
  meilisearch: SearchClient,
  searchSongs = createSongSearch(),
  searchModels3D?: Parameters<typeof withSemanticModel3DSearch>[1]
): SearchClient {
  return withUserHydration(
    createResilientSearchClient(
      withSemanticModel3DSearch(
        withSongSearch(
          withSemanticComicSearch(
            withSemanticArticleSearch(
              withSemanticImageSearch({
                ...meilisearch,
                search(requests) {
                  // Prevent making a request if there is no query
                  // @see https://www.algolia.com/doc/guides/building-search-ui/going-further/conditional-requests/react/#detecting-empty-search-requests
                  // @see https://github.com/algolia/react-instantsearch/issues/1111#issuecomment-496132977
                  if (requests.every(({ params }) => !params?.query)) {
                    return Promise.resolve(emptyMeiliResults(requests));
                  }

                  return meilisearch.search(requests);
                },
              })
            )
          ),
          searchSongs
        ),
        searchModels3D
      ),
      {
        onError: () => autocompleteAvailability.setUnavailable(true),
        onSuccess: () => {
          autocompleteAvailability.setUnavailable(false);
          autocompleteAvailability.setRefusedQuery(null);
        },
        onRefused: (query) => autocompleteAvailability.setRefusedQuery(query ?? null),
      }
    )
  );
}
