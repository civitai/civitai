/**
 * READ-HOOKED ENDS. A collection whose approved manifest declares a `readHook`
 * (`manifestDeclaresReadHook`) is served by the site's REST read only: that is the one place a read
 * hook runs. None of the adapter's document feeds can run it (a level stream is shared by every
 * viewer, so it cannot even be shaped per viewer), so each of them ENDS such a stream
 * `{reason: "read_hooked"}` and never emits one of its documents:
 *
 *   feed      where                                               which manifest
 *   private   `private-feed.ts` advance, after the access decision  the collection's own app's
 *   import    the same, a `grant` decision                          the SOURCE app's
 *   level     `level-feed.ts` advance, once resolved                the collection's own app's
 *   viewer    `viewer-feed.ts` advance, after the access decision   the collection's own app's
 *
 * Every check runs on every poll, so a LIVE stream ends on the first poll after an approval adds a
 * hook, as the other approval-driven ends do (`not_resolved`, `levels_on`/`levels_off`). The registry
 * export (`resolveFromCatalog`) resolves no read-hooked collection at all: submit already refuses
 * `readHook` beside `registry`, and this is the second guard.
 *
 * app-data-go reads the end: a private read goes to the site's REST read, a shared one is refused
 * `503 read_hooked` (`apps/app-data-go/internal/api`).
 */
import type { Registry } from 'prom-client';
import { Counter } from 'prom-client';
import { StreamEnd } from '~/server/registry-adapter/protocol';

/** The `end` reason a read-hooked stream is ended with. */
export const READ_HOOKED_REASON = 'read_hooked';

/** The feeds that end a read-hooked stream: the `feed` label of the counter. */
export const READ_HOOKED_FEEDS = ['private', 'import', 'level', 'viewer'] as const;
export type ReadHookedFeed = (typeof READ_HOOKED_FEEDS)[number];

/** Told each time a feed ends a stream `read_hooked`. */
export type OnReadHooked = (feed: ReadHookedFeed) => void;

/** The `end` a read-hooked stream is answered with. */
export const readHookedEnd = () => new StreamEnd({ reason: READ_HOOKED_REASON });

/**
 * `registry_adapter_read_hooked_ends_total{feed}`: streams ended because their collection declares a
 * read hook. Every feed's series exists from the start (0). No label names an app or a collection.
 */
export function createReadHookedMetrics(registry: Registry) {
  const ends = new Counter({
    name: 'registry_adapter_read_hooked_ends_total',
    help: 'Document streams ended read_hooked: the collection declares a read hook, which only the site runs.',
    labelNames: ['feed'],
    registers: [registry],
  });
  for (const feed of READ_HOOKED_FEEDS) ends.inc({ feed }, 0);
  return { ends, onReadHooked: ((feed) => ends.inc({ feed })) as OnReadHooked };
}
