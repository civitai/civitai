// What the two App Storage run services share: the schema-migration run
// (`storage-migration-run.service.ts`) and the erase run (`storage-erase-run.service.ts`). A leaf
// (no static imports), so the erase run needs no edge into the migration run's import graph.

/** Documents per page (one `migrateDocuments` call). */
export const STORAGE_RUN_PAGE = 100;
/** Pages one invocation runs at most before it hands the rest to the next job run. */
export const STORAGE_RUN_MAX_PAGES = 50;
/** A `running` row whose heartbeat is older than this is taken to be abandoned and re-claimed. */
export const STORAGE_RUN_STALE_MINUTES = 15;
/** Consecutive failed attempts after which a run is `failed` and the job stops picking it. */
export const STORAGE_RUN_MAX_ATTEMPTS = 5;
/** Store error codes that are transient or the platform's own state: never counted as an attempt. */
export const TRANSIENT_STORE_CODES = [
  'storage_disabled',
  'service_unavailable',
  'rate_limited',
] as const;
/** Failed documents kept on a run's row, across pages. */
export const FAILURE_SAMPLES_KEPT = 20;

/**
 * A per-app Flipt flag (entityId = the app block id, no context). Never rejects: absent, off,
 * unreachable or an error reads as off.
 */
export async function isAppFlagOn(
  flag:
    | 'APP_BLOCKS_STORAGE_MIGRATION_HOLD'
    | 'APP_BLOCKS_STORAGE_INDEX_BACKFILL'
    | 'APP_BLOCKS_STORAGE_ERASE'
    | 'APP_BLOCKS_STORAGE_SERVE_TIME',
  appBlockId: string
): Promise<boolean> {
  try {
    const { FLIPT_FEATURE_FLAGS, isFlipt } = await import('~/server/flipt/client');
    return (await isFlipt(FLIPT_FEATURE_FLAGS[flag], appBlockId)) === true;
  } catch {
    return false;
  }
}

/**
 * A per-app Flipt flag read FAIL-CLOSED: true or false when Flipt answered, null when it could not
 * be read (unreachable with no snapshot, an unknown key, an error). For a decision that must not
 * default to "off": a null is never read as either answer.
 */
export async function readAppFlag(
  flag:
    | 'APP_BLOCKS_STORAGE_MIGRATION_HOLD'
    | 'APP_BLOCKS_STORAGE_SERVE_TIME'
    | 'APP_BLOCKS_STORAGE_STAMP_BACKFILL',
  appBlockId: string
): Promise<boolean | null> {
  try {
    const { FLIPT_FEATURE_FLAGS, readFliptBoolean } = await import('~/server/flipt/client');
    return (await readFliptBoolean(FLIPT_FEATURE_FLAGS[flag], appBlockId)) ?? null;
  } catch {
    return null;
  }
}
