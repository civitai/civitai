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

/**
 * The stored key for this user and colour set, or a new one. A stored key is a plant that was sent
 * and did not settle (`resumed`): a key is stored only when its plant is sent (`savePlantAttemptId`).
 */
export function loadPlantAttemptId(
  userId: number,
  colours: readonly string[],
  store: KeyStore | null = localStore()
): { attemptId: string; resumed: boolean; accountType?: string; expectedPrice?: number } {
  try {
    const stored = store?.getItem(storageKey(userId, colours));
    if (stored) {
      const [attemptId, accountType, price] = stored.split('|');
      return {
        attemptId,
        resumed: true,
        ...(accountType ? { accountType } : {}),
        ...(price ? { expectedPrice: Number(price) } : {}),
      };
    }
  } catch {}
  return { attemptId: crypto.randomUUID(), resumed: false };
}

/**
 * Called as the plant is sent, so a reload or another tab continues from its charge. The colour
 * the player picked is kept with the key and sent again on every retry: a retry naming other
 * colours could charge a second leg under the same key while the first is still in flight. So is
 * the price they were shown: a resume must not be charged a price the player never saw.
 */
export function savePlantAttemptId(
  userId: number,
  colours: readonly string[],
  attemptId: string,
  store: KeyStore | null = localStore(),
  accountType?: string,
  expectedPrice?: number
) {
  try {
    store?.setItem(
      storageKey(userId, colours),
      [attemptId, accountType ?? '', expectedPrice ?? ''].join('|').replace(/\|+$/, '')
    );
  } catch {}
}

/** Drops the stored key only while it is still `attemptId`: another tab's newer key is left alone. */
export function clearPlantAttemptId(
  userId: number,
  colours: readonly string[],
  attemptId: string,
  store: KeyStore | null = localStore()
) {
  const key = storageKey(userId, colours);
  try {
    if (store?.getItem(key)?.split('|')[0] === attemptId) store.removeItem(key);
  } catch {}
}

/**
 * Whether a failed plant settled with no charge standing. Only a BAD_REQUEST does: the server
 * answers one only with nothing held under the key (`plantPrivateTree`). Anything else (a
 * 5xx "may have gone through", a timeout, a rate limit, a dropped connection) keeps the key, so the
 * retry finds the charge instead of making a second one.
 */
export const plantErrorSettled = (code: string | undefined) => code === 'BAD_REQUEST';

/**
 * Whether the plant dialog shows the farm full instead of a plant button. Never for a resumed
 * plant: it may hold a charge, and its retry is what refunds it on a full day.
 */
export const showFarmFull = (farmFull: boolean | undefined, resumed: boolean) =>
  !!farmFull && !resumed;
