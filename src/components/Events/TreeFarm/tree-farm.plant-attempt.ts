/**
 * The plant's attempt key, kept in localStorage until the plant settles, so a retry after a lost
 * response or a reload is charged once, not twice. Every access is guarded: storage can be missing
 * or throw (private mode, blocked site data), and then the key lives only as long as the dialog.
 */
type KeyStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const storageKey = (userId: number, colours: readonly string[]) =>
  `tree-farm-plant-attempt:${userId}:${[...colours].sort().join(',')}`;

function localStore(): KeyStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The stored key for this user and colour set, or a new one, stored. */
export function loadPlantAttemptId(
  userId: number,
  colours: readonly string[],
  store: KeyStore | null = localStore()
): string {
  const key = storageKey(userId, colours);
  try {
    const stored = store?.getItem(key);
    if (stored) return stored;
  } catch {}
  const attemptId = crypto.randomUUID();
  try {
    store?.setItem(key, attemptId);
  } catch {}
  return attemptId;
}

export function clearPlantAttemptId(
  userId: number,
  colours: readonly string[],
  store: KeyStore | null = localStore()
) {
  try {
    store?.removeItem(storageKey(userId, colours));
  } catch {}
}

/**
 * Whether a failed plant settled with no charge standing. Only a BAD_REQUEST does: a refusal before
 * the charge, a declined charge, or a claim that failed and was refunded. Anything else (a 5xx "may
 * have gone through", a timeout, a rate limit, a dropped connection) keeps the key, so the retry
 * finds the charge instead of making a second one.
 */
export const plantErrorSettled = (code: string | undefined) => code === 'BAD_REQUEST';
