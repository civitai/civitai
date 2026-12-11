import { describe, expect, it } from 'vitest';
import {
  articleCollectionSortOptions,
  contestArticleSorts,
  contestModelSorts,
  contestPostSorts,
  imageCollectionSortOptions,
  modelCollectionSortOptions,
  postCollectionSortOptions,
  resolveImageCollectionSort,
  resolveSelectModeSort,
} from '~/components/Collections/collection-sort';
import {
  ArticleSort,
  ArticleSortHidden,
  CollectionItemSort,
  ImageSort,
  ImageSortHidden,
  ModelSort,
  ModelSortHidden,
  PostSort,
  PostSortHidden,
} from '~/server/common/enums';
import { CollectionType } from '~/shared/utils/prisma/enums';

// Every service 400s `Recently Added` when it arrives without a collectionId, so the general
// menus must never offer it and the collection menus must.
const feeds = [
  {
    name: 'images',
    all: Object.values(ImageSort),
    hidden: Object.values(ImageSortHidden),
    collectionOptions: imageCollectionSortOptions,
    recentlyAdded: ImageSort.RecentlyAdded,
  },
  {
    name: 'models',
    all: Object.values(ModelSort),
    hidden: Object.values(ModelSortHidden),
    collectionOptions: modelCollectionSortOptions,
    recentlyAdded: ModelSort.RecentlyAdded,
  },
  {
    name: 'posts',
    all: Object.values(PostSort),
    hidden: Object.values(PostSortHidden),
    collectionOptions: postCollectionSortOptions,
    recentlyAdded: PostSort.RecentlyAdded,
  },
  {
    name: 'articles',
    all: Object.values(ArticleSort),
    hidden: Object.values(ArticleSortHidden),
    collectionOptions: articleCollectionSortOptions,
    recentlyAdded: ArticleSort.RecentlyAdded,
  },
] as const;

describe('collection sort options', () => {
  // SortFilter's `sortOptions` map is module-private, so this asserts the input it
  // subtracts — a dropped `.filter` there is not covered.
  it.each(feeds)(
    '$name hides Recently Added from the general feed menu via *SortHidden',
    (feed) => {
      expect(feed.hidden).toContain(feed.recentlyAdded);
    }
  );

  it.each(feeds)('$name offers Recently Added first inside a collection', (feed) => {
    expect(feed.collectionOptions[0]).toBe(feed.recentlyAdded);
  });

  // Images and models are both deliberate subsets, asserted exactly further down.
  it.each(feeds.filter((f) => f.name !== 'images' && f.name !== 'models'))(
    '$name collection menu still offers every general sort',
    (feed) => {
      const generalMenu = feed.all.filter((x) => !feed.hidden.includes(x as never));
      for (const sort of generalMenu) expect(feed.collectionOptions).toContain(sort);
    }
  );

  // Hot is browse-only: it must not reach a collection menu or the contest re-roll. These
  // two are what stop a later `...spread` from re-coupling the menus to the enum.
  it('keeps Hot out of the model collection menu while the general feed offers it', () => {
    const generalMenu = Object.values(ModelSort).filter(
      (x) => !Object.values(ModelSortHidden).includes(x)
    );
    expect(generalMenu).toContain(ModelSort.Hot);
    expect(modelCollectionSortOptions).not.toContain(ModelSort.Hot);

    for (const sort of generalMenu.filter((x) => x !== ModelSort.Hot))
      expect(modelCollectionSortOptions).toContain(sort);
  });

  it('keeps Hot out of the contest re-roll pool', () => {
    expect(contestModelSorts as readonly string[]).not.toContain(ModelSort.Hot);
  });

  // Recently Added is opt-in for every collection type, images included: no viewer gets a
  // reordered feed without asking.
  it('defaults an image collection to Newest, like the other three types', () => {
    expect(resolveImageCollectionSort({})).toBe(ImageSort.Newest);
  });

  it('lets the URL override the default, but only with a sort this menu serves', () => {
    expect(resolveImageCollectionSort({ querySort: ImageSort.Oldest })).toBe(ImageSort.Oldest);
    expect(resolveImageCollectionSort({ querySort: ImageSort.RecentlyAdded })).toBe(
      ImageSort.RecentlyAdded
    );
    // MostReactions is a real ImageSort the collection menu does not offer, so it falls back
    // rather than reaching a service that would order on a column the CTE never selected.
    expect(resolveImageCollectionSort({ querySort: ImageSort.MostReactions })).toBe(
      ImageSort.Newest
    );
  });

  it('gives a contest collection Random, whatever the URL says', () => {
    expect(resolveImageCollectionSort({ isContest: true })).toBe(ImageSort.Random);
    expect(resolveImageCollectionSort({ querySort: ImageSort.Newest, isContest: true })).toBe(
      ImageSort.Random
    );
  });

  it('keeps the image collection menu to the three sorts it can serve', () => {
    expect(imageCollectionSortOptions).toEqual([
      ImageSort.RecentlyAdded,
      ImageSort.Newest,
      ImageSort.Oldest,
    ]);
  });
});

describe('contest sort pools', () => {
  // Nothing here filters Recently Added explicitly — it is out of the pools only because
  // `visible()` drops `*SortHidden`, so removing it from those maps re-admits it silently.
  it.each([
    { name: 'models', pool: contestModelSorts as readonly string[], sort: ModelSort.RecentlyAdded },
    { name: 'posts', pool: contestPostSorts as readonly string[], sort: PostSort.RecentlyAdded },
    {
      name: 'articles',
      pool: contestArticleSorts as readonly string[],
      sort: ArticleSort.RecentlyAdded,
    },
  ])('$name pool cannot draw Recently Added', ({ pool, sort }) => {
    expect(pool.length).toBeGreaterThan(0);
    expect(pool).not.toContain(sort);
  });

  it('post pool still withholds Oldest', () => {
    expect(contestPostSorts).not.toContain(PostSort.Oldest);
  });
});

describe('select mode sort', () => {
  it.each([
    CollectionType.Model,
    CollectionType.Image,
    CollectionType.Post,
    CollectionType.Article,
  ])('defaults a %s collection to Newest, like its page', (type) => {
    expect(resolveSelectModeSort({ type })).toEqual({
      sort: CollectionItemSort.Newest,
      exact: true,
    });
  });

  it('follows the page sort it can mirror', () => {
    expect(resolveSelectModeSort({ type: CollectionType.Image, querySort: 'Oldest' })).toEqual({
      sort: CollectionItemSort.Oldest,
      exact: true,
    });
    expect(
      resolveSelectModeSort({ type: CollectionType.Post, querySort: PostSort.RecentlyAdded })
    ).toEqual({ sort: CollectionItemSort.RecentlyAdded, exact: true });
  });

  it('falls back to Recently Added, flagged inexact, for a metric sort', () => {
    expect(
      resolveSelectModeSort({ type: CollectionType.Model, querySort: ModelSort.MostLiked })
    ).toEqual({ sort: CollectionItemSort.RecentlyAdded, exact: false });
    expect(
      resolveSelectModeSort({ type: CollectionType.Article, querySort: ArticleSort.MostComments })
    ).toEqual({ sort: CollectionItemSort.RecentlyAdded, exact: false });
  });

  // Mirrors the image page, which serves its default for a sort its menu lacks.
  it('reads an image sort the page does not serve as the page default', () => {
    expect(
      resolveSelectModeSort({ type: CollectionType.Image, querySort: ImageSort.MostReactions })
    ).toEqual({ sort: CollectionItemSort.Newest, exact: true });
  });

  it('gives a contest a stable Recently Added order, flagged inexact', () => {
    expect(
      resolveSelectModeSort({ type: CollectionType.Image, querySort: 'Newest', isContest: true })
    ).toEqual({ sort: CollectionItemSort.RecentlyAdded, exact: false });
  });
});
