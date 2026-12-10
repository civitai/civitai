import { USERS_SEARCH_INDEX } from '~/server/common/constants';
import { searchClient } from '~/components/Search/search.client';

/**
 * Looks usernames up in the users index. A facet search on `user.username` only returns users
 * with results for the current query; this finds any user.
 */
export async function searchUsernames(query: string): Promise<string[]> {
  if (!query.trim()) return [];
  const { results } = await searchClient.search([
    { indexName: USERS_SEARCH_INDEX, params: { query, hitsPerPage: 20 } },
  ]);
  const hits = (results[0] as { hits?: Array<{ username?: string | null }> } | undefined)?.hits;
  return (hits ?? []).map((hit) => hit.username).filter((name): name is string => !!name);
}
