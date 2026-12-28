import { afterEach, describe, expect, it, vi } from 'vitest';
import { articlesRankingRules } from '~/server/search-index/ranking-rules';
import type * as MeiliClientModule from '~/server/meilisearch/client';
import type * as MeiliUtilModule from '~/server/meilisearch/util';

// `reset()` builds the `_NEW` index through `onIndexSetup` and swaps it in, so a lost ranking-rules
// write would quietly restore Meilisearch's default order (sort after relevance) on the next reindex.
const probe = vi.hoisted(() => {
  const settings: { rankingRules?: string[] } = {};
  const updateRankingRules = vi.fn(async () => ({ taskUid: 0 }));
  const noop = async () => ({ taskUid: 0 });
  return {
    settings,
    updateRankingRules,
    index: {
      getSettings: async () => settings,
      updateSearchableAttributes: noop,
      updateSortableAttributes: noop,
      updateFilterableAttributes: noop,
      updateRankingRules,
    },
  };
});

vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<typeof MeiliClientModule>()),
  // `onIndexSetup` returns early without a client.
  searchClient: {} as unknown as typeof MeiliClientModule.searchClient,
}));

vi.mock('~/server/meilisearch/util', async (importOriginal) => ({
  ...(await importOriginal<typeof MeiliUtilModule>()),
  getOrCreateIndex: async () => probe.index,
}));

const MEILISEARCH_DEFAULT_RULES = ['words', 'typo', 'proximity', 'attribute', 'sort', 'exactness'];

async function runSetup() {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const { onIndexSetup } = await import('~/server/search-index/articles.search-index');
  await onIndexSetup({ indexName: 'articles_TEST' });
}

describe('articles onIndexSetup ranking rules', () => {
  afterEach(() => {
    probe.updateRankingRules.mockClear();
    vi.restoreAllMocks();
  });

  it('writes the articles rules over Meilisearch defaults', async () => {
    probe.settings.rankingRules = MEILISEARCH_DEFAULT_RULES;

    await runSetup();

    expect(probe.updateRankingRules).toHaveBeenCalledTimes(1);
    expect(probe.updateRankingRules.mock.calls[0]).toEqual([[...articlesRankingRules]]);
  });

  it('writes nothing when the index already has them', async () => {
    probe.settings.rankingRules = [...articlesRankingRules];

    await runSetup();

    expect(probe.updateRankingRules).not.toHaveBeenCalled();
  });
});
