import { describe, expect, it } from 'vitest';
import { searchSongsAsYouTypeSchema } from '~/server/schema/song-search.schema';

// The keystroke procedure runs at the as-you-type limit, so it must never page: paging there would
// list songs in bulk at that limit.
describe('searchSongsAsYouTypeSchema', () => {
  it('drops paging and listing inputs a direct caller sends', () => {
    const parsed = searchSongsAsYouTypeSchema.parse({
      query: 'night drive',
      cursor: 5000,
      sort: 'newest',
      period: 'Day',
      tagIds: [1],
    });
    expect(parsed).toEqual({ query: 'night drive', limit: 6 });
  });
});
