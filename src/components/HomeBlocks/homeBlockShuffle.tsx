import { createContext, useContext, useMemo, useState } from 'react';
import { shuffle } from '~/utils/array-helpers';

/**
 * The home page's shuffle seed for this page view, when its server render has one.
 *
 * The home blocks show their items in a new order on every visit. A random order differs between
 * the server render and the browser's first render, so a block the server renders (its content
 * prefetched) would not hydrate. With a seed, both renders shuffle the same way.
 */
const HomeBlockShuffleSeedContext = createContext<number | undefined>(undefined);

/**
 * Holds the first `seed` it is given for as long as the page is mounted. A client navigation to the
 * same page (the logo, clicked on `/`) re-runs its server props without a server render, so without
 * a seed; switching to none would reshuffle every block on screen.
 */
export function HomeBlockShuffleSeedProvider({
  seed,
  children,
}: React.PropsWithChildren<{ seed: number | undefined }>) {
  const [pageSeed] = useState(seed);
  return (
    <HomeBlockShuffleSeedContext.Provider value={pageSeed}>
      {children}
    </HomeBlockShuffleSeedContext.Provider>
  );
}

/** A 32-bit rank for `id` under `seed`: a murmur3-style mix, the same on the server and in the browser. */
function shuffleRank(seed: number, id: number) {
  let h = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ id;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) ^ seed;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * A new array holding `items` in an order fixed by `seed`; `items` is not changed.
 *
 * Each item is ranked by its `id` under the seed, rather than placed by a shuffle of the whole
 * list, so the order of any subset is the full list's order with the other items taken out: the
 * server render can carry only a block's first items (`home-page-ssr`) and, once the browser has
 * the whole block, those items keep their places at its front. Equal ranks keep the input order.
 */
export function seededShuffle<T extends { id: number }>(items: readonly T[], seed: number) {
  return items
    .map((item, index) => ({ item, index, rank: shuffleRank(seed, item.id) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
}

/** The seed one block is shuffled by: the page's seed salted by the block's `dedupeOrder`. */
export function homeBlockShuffleSeed(pageSeed: number, salt: number) {
  return (pageSeed + salt) | 0;
}

/** A 31-bit seed for one page view. */
export function newHomeBlockShuffleSeed() {
  return Math.floor(Math.random() * 0x7fffffff);
}

/**
 * `items` in this visit's order for one block, as a new array (the input often belongs to the
 * query cache). `salt` tells the blocks apart, so they are not all shuffled the same way; pass the
 * block's `dedupeOrder`. Without a page seed the order is random and `salt` is ignored, so a block
 * that moves keeps its order.
 */
export function useHomeBlockShuffle<T extends { id: number }>(items: readonly T[], salt: number) {
  const seed = useContext(HomeBlockShuffleSeedContext);
  const seedSalt = seed === undefined ? 0 : salt;
  return useMemo(
    () =>
      seed === undefined
        ? shuffle([...items])
        : seededShuffle(items, homeBlockShuffleSeed(seed, seedSalt)),
    [items, seed, seedSalt]
  );
}
