import { describe, expect, it } from 'vitest';
import { collectionFeedSpansLandscape } from '~/components/Collections/collection-feed.utils';
import { CollectionMode } from '~/shared/utils/prisma/enums';

describe('which collection feeds span wide images', () => {
  it('a regular image collection, such as Featured Images, spans them', () => {
    expect(collectionFeedSpansLandscape({ mode: null })).toBe(true);
  });

  it('a bookmark collection spans them', () => {
    expect(collectionFeedSpansLandscape({ mode: CollectionMode.Bookmark })).toBe(true);
  });

  it('a contest collection keeps one entry per column', () => {
    expect(collectionFeedSpansLandscape({ mode: CollectionMode.Contest })).toBe(false);
  });
});
