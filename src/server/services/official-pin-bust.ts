import type { RedisKeyTemplateCache } from '~/server/redis/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';

/**
 * Busts of the resource picker's official-pin record cache (officialPinRecordsCache in
 * resource-select.service.ts; feed-go reads the same entries). A leaf module on purpose: the
 * takedown, showcase-hold and image-block paths call it, and importing the picker's service from
 * those modules, even lazily, grows their import cycles.
 *
 * A bust writes what that cache's own bust writes, `{ id, debounce: true }` for the window below:
 * a read inside it is built from Postgres and not cached, and feed-go hands the page back. The cache
 * fills with SET NX, so a fill whose read began before the bust cannot overwrite the marker.
 */
export const OFFICIAL_PIN_BUST_SECONDS = 10;

/**
 * The official model ids, as getOfficialModelIds last cached them; null when that entry is absent or
 * unreadable. Read only, never built here: the picker refills it on its next read, which every pinned
 * page makes.
 */
async function cachedOfficialIds(): Promise<number[] | null> {
  const entry = await redis.packed.get<{ data?: { id: number }[] }>(
    REDIS_KEYS.CACHES.OFFICIAL_MODELS
  );
  if (!entry || !Array.isArray(entry.data)) return null;
  return entry.data.map((m) => m.id);
}

async function writeMarkers(ids: number[]) {
  await Promise.all(
    ids.map((id) =>
      redis.packed.set(
        `${REDIS_KEYS.CACHES.RESOURCE_SELECT_OFFICIAL_PIN}:${id}` as RedisKeyTemplateCache,
        { id, debounce: true },
        { EX: OFFICIAL_PIN_BUST_SECONDS }
      )
    )
  );
}

// Fail-open: the callers bust after their own write has committed (a takedown, a hold, a block), and
// a cache error must not fail that request or skip its later steps. The records then leave the pin at
// the cache's 60 s ttl.
async function failOpen(fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err) {
    console.error('official-pin bust failed; the records expire at the ttl', err);
  }
}

/**
 * Drops these models' records. Only official ids are touched (a creator-wide bust can name thousands
 * of models). With the official list not cached nothing is written: every pinned page reads that
 * list (kept 10 min), so with it gone no page has read the pin for longer than the pin's own 60 s
 * entries live, unless the list was just busted (an `isOfficial` change), when the ttl applies.
 */
export async function bustOfficialPinRecords(modelIds: number[]) {
  if (!modelIds.length) return;
  await failOpen(async () => {
    const official = await cachedOfficialIds();
    const ids = modelIds.filter((id) => official?.includes(id));
    if (ids.length) await writeMarkers(ids);
  });
}

/**
 * Drops every official model's record: for an image block, whose images may sit in any of them (a
 * showcase, or a featured community cover). The set is small, so this costs less than mapping the
 * blocked images to their models. With the official list not cached nothing is written (as above).
 */
export async function bustAllOfficialPinRecords() {
  await failOpen(async () => {
    const ids = await cachedOfficialIds();
    if (ids?.length) await writeMarkers(ids);
  });
}
