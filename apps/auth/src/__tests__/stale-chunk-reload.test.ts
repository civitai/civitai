import { describe, expect, it } from 'vitest';
import {
  RELOAD_FLAG_KEY,
  RELOAD_WINDOW_MS,
  claimReload,
  isChunkLoadError,
  type FlagStorage,
} from '$lib/client/stale-chunk-reload';

function memoryStorage(): FlagStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
  };
}

const T0 = 1_000_000;

describe('claimReload', () => {
  it('allows the first reload and records the time', () => {
    const s = memoryStorage();
    expect(claimReload(s, T0)).toBe(true);
    expect(s.data.get(RELOAD_FLAG_KEY)).toBe(String(T0));
  });

  it('refuses a second reload inside the window', () => {
    const s = memoryStorage();
    claimReload(s, T0);
    expect(claimReload(s, T0 + RELOAD_WINDOW_MS - 1)).toBe(false);
  });

  it('allows another reload once the window has passed', () => {
    const s = memoryStorage();
    claimReload(s, T0);
    expect(claimReload(s, T0 + RELOAD_WINDOW_MS)).toBe(true);
  });

  it('does not reload when storage throws', () => {
    const throwing: FlagStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(claimReload(throwing, T0)).toBe(false);
  });

  it('does not reload when storage is unavailable', () => {
    expect(claimReload(null, T0)).toBe(false);
  });

  it('treats a corrupt flag as not-yet-reloaded', () => {
    const s = memoryStorage();
    s.data.set(RELOAD_FLAG_KEY, 'garbage');
    expect(claimReload(s, T0)).toBe(true);
  });
});

describe('isChunkLoadError', () => {
  it.each([
    'Failed to fetch dynamically imported module: https://x/_app/immutable/nodes/3.abc.js',
    'error loading dynamically imported module',
    'Importing a module script failed.',
    'Unable to preload CSS for /_app/immutable/assets/3.css',
  ])('matches %s', (message) => {
    expect(isChunkLoadError(new TypeError(message))).toBe(true);
  });

  it('ignores ordinary errors', () => {
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
  });
});
