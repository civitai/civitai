/**
 * A page whose HTML came from a previous deploy can reference script chunks the current pods no longer
 * serve. Reloading fetches fresh HTML that points at the current chunks. The reload is attempted at most
 * once per window so a chunk that is genuinely missing shows the normal error instead of looping.
 */

export const RELOAD_FLAG_KEY = 'stale-chunk-reload-at';
export const RELOAD_WINDOW_MS = 60_000;

export type FlagStorage = Pick<Storage, 'getItem' | 'setItem'>;

const CHUNK_ERROR_PATTERNS = [
  /Failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /Importing a module script failed/i,
  /Unable to preload CSS/i,
];

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * True when the caller should reload now; records the attempt so the next call within the window returns
 * false. Storage that throws (private mode, blocked) means we cannot prove we have not reloaded, so we do
 * not reload.
 */
export function claimReload(storage: FlagStorage | null | undefined, now: number): boolean {
  try {
    if (!storage) return false;
    const last = Number(storage.getItem(RELOAD_FLAG_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < RELOAD_WINDOW_MS) return false;
    storage.setItem(RELOAD_FLAG_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

function getSessionStorage(): FlagStorage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** Reloads once per window; returns whether it did. */
export function reloadOnceForStaleChunk(): boolean {
  if (!claimReload(getSessionStorage(), Date.now())) return false;
  location.reload();
  return true;
}
