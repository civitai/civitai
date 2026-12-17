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

/** A 32-bit seeded generator (mulberry32): the same seed gives the same sequence everywhere. */
function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A new array holding `items` in an order fixed by `seed` (Fisher-Yates); `items` is not changed. */
export function seededShuffle<T>(items: readonly T[], seed: number) {
  const random = seededRandom(seed);
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** A 31-bit seed for one page view. */
export function newHomeBlockShuffleSeed() {
  return Math.floor(Math.random() * 0x7fffffff);
}

/**
 * `items` in this visit's order for one block, as a new array (the input often belongs to the
 * query cache). `salt` tells the blocks apart, so they are not all shuffled the same way; pass the
 * block's `dedupeOrder`. Without a page seed, a random order, as before: shuffled again only when
 * `items` changes, not when the block's `salt` does (a block that moves keeps its order).
 */
export function useHomeBlockShuffle<T>(items: readonly T[], salt: number) {
  const seed = useContext(HomeBlockShuffleSeedContext);
  const seedSalt = seed === undefined ? 0 : salt;
  return useMemo(
    () => (seed === undefined ? shuffle([...items]) : seededShuffle(items, (seed + seedSalt) | 0)),
    [items, seed, seedSalt]
  );
}
