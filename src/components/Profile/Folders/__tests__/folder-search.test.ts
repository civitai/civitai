import { describe, expect, test } from 'vitest';
import {
  folderSearchTerms,
  matchesFolderSearch,
  shouldLoadNextPage,
} from '~/components/Profile/Folders/folder-search';

const matches = (query: string, texts: (string | null | undefined)[]) =>
  matchesFolderSearch(folderSearchTerms(query), texts);

describe('folder search', () => {
  test('a blank query has no terms', () => {
    expect(folderSearchTerms('   ')).toEqual([]);
  });

  test('matches regardless of case and accents', () => {
    expect(matches('POKEMON', ['Pokémon Trainer LoRA'])).toBe(true);
    expect(matches('pokémon', ['pokemon style'])).toBe(true);
  });

  test('every word must appear, in any of the texts and any order', () => {
    expect(matches('neon city', ['City at night', 'neon tag'])).toBe(true);
    expect(matches('neon forest', ['City at night', 'neon tag'])).toBe(false);
  });

  test('missing texts are skipped rather than matched as "null"', () => {
    expect(matches('null', [null, undefined, 'portrait'])).toBe(false);
  });
});

describe('shouldLoadNextPage', () => {
  const idle = {
    hasNextPage: true,
    isFetching: false,
    isError: false,
    pagesLoaded: 1,
    maxPages: 5,
  };

  test('keeps paging an idle search with pages left under the cap', () => {
    expect(shouldLoadNextPage(idle)).toBe(true);
  });

  test('stops at the cap, on the last page, while fetching, and after an error', () => {
    expect(shouldLoadNextPage({ ...idle, pagesLoaded: 5 })).toBe(false);
    expect(shouldLoadNextPage({ ...idle, hasNextPage: false })).toBe(false);
    expect(shouldLoadNextPage({ ...idle, isFetching: true })).toBe(false);
    expect(shouldLoadNextPage({ ...idle, isError: true })).toBe(false);
  });
});
