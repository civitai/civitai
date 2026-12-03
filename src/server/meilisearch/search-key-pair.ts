import { env } from '~/env/server';
import { logToAxiom } from '~/server/logging/client';

/**
 * A search key and, while the backend's keys are being rotated, the key that replaces it.
 *
 * Meilisearch derives every key's value from its master key, so rotating the master changes every
 * key value at once (the uids stay). To rotate with no downtime a server-side client holds both
 * values and uses whichever the backend accepts. It starts on `current`; a request refused with
 * `invalid_api_key` is resent once with the other key, and when the backend accepts that one the
 * pair switches to it. The switch holds for the process and goes back the same way, so a rollback
 * heals itself too.
 *
 * With no `next` key nothing changes: `key` is `current`, and nothing is resent or probed.
 */
export type SearchKeySlot = 'current' | 'next';

/** Meilisearch's error code for a key it does not know: a key, or a token signed with one. */
export const INVALID_API_KEY_CODE = 'invalid_api_key';

/** Whether a response says the key it carried is not one the backend knows. */
export function isInvalidApiKey(status: number, code: unknown) {
  return (status === 401 || status === 403) && code === INVALID_API_KEY_CODE;
}

/** The longest a process goes between checks of a pair's active key (`verify`). */
export const SEARCH_KEY_VERIFY_INTERVAL_MS = 30_000;

/** A probe's answer for one key: accepted, refused as unknown, or anything else (no verdict). */
export type SearchKeyProbeResult = 'ok' | 'invalid' | 'error';

export class SearchKeyPair {
  private slot: SearchKeySlot = 'current';
  private verifiedAt = -Infinity;
  private verifying: Promise<void> | undefined;
  private bothRefusedLogged = false;

  constructor(
    readonly name: string,
    readonly current: string | undefined,
    readonly next: string | undefined
  ) {}

  /** Whether there are two keys to choose from. */
  get rotating() {
    return !!this.current && !!this.next && this.current !== this.next;
  }

  get activeSlot(): SearchKeySlot {
    return this.slot;
  }

  /** The key to send now. */
  get key() {
    return this.keyOf(this.slot);
  }

  private keyOf(slot: SearchKeySlot) {
    return slot === 'next' ? this.next : this.current;
  }

  private switchTo(slot: SearchKeySlot, reason: 'request' | 'probe') {
    if (this.slot === slot) return;
    this.slot = slot;
    // The slot only, never a key value.
    logToAxiom({
      type: 'info',
      name: 'search-key-pair',
      message: 'Search key switched',
      payload: { pair: this.name, active: slot, reason },
    });
  }

  /**
   * A request sent with `usedKey` was answered `status` with error `code`. Returns the other key to
   * resend it with, once, or `undefined` for none: only an `invalid_api_key` refusal of one of the
   * pair's keys is resent. Report the resend's answer with `resent`.
   */
  retryKey(usedKey: string | undefined, status: number, code: unknown): string | undefined {
    if (!this.rotating || !isInvalidApiKey(status, code)) return undefined;
    if (usedKey === this.current) return this.next;
    if (usedKey === this.next) return this.current;
    return undefined;
  }

  /**
   * The answer to a request resent with `key` (from `retryKey`). Unless the backend refused that key
   * as unknown too, it is the one the backend knows, and the pair switches to it. Both refused
   * means the refusal was not about which key (a key that lacks the permission is refused with the
   * same code), so the pair stays as it is.
   */
  resent(key: string, refusedAsUnknown: boolean) {
    if (refusedAsUnknown) return;
    if (key === this.next) this.switchTo('next', 'request');
    else if (key === this.current) this.switchTo('current', 'request');
  }

  /**
   * Checks the active key with `probe`, at most once per SEARCH_KEY_VERIFY_INTERVAL_MS, so a key
   * the backend no longer knows is noticed before it signs anything. Refused as unknown, the other
   * key is probed and the pair switches to it if it is accepted. Both refused, the pair stays as it
   * is and says so once. Callers that arrive while a check runs wait for it.
   */
  verify(probe: (key: string) => Promise<SearchKeyProbeResult>, now = Date.now()): Promise<void> {
    if (!this.rotating) return Promise.resolve();
    if (this.verifying) return this.verifying;
    if (now - this.verifiedAt < SEARCH_KEY_VERIFY_INTERVAL_MS) return Promise.resolve();
    this.verifiedAt = now;
    this.verifying = this.runVerify(probe).finally(() => {
      this.verifying = undefined;
    });
    return this.verifying;
  }

  private async runVerify(probe: (key: string) => Promise<SearchKeyProbeResult>) {
    const run = (slot: SearchKeySlot) =>
      probe(this.keyOf(slot) as string).catch((): SearchKeyProbeResult => 'error');
    const active = this.slot;
    const first = await run(active);
    if (first === 'ok') this.bothRefusedLogged = false;
    if (first !== 'invalid') return;

    const other: SearchKeySlot = active === 'current' ? 'next' : 'current';
    const second = await run(other);
    if (second === 'ok') {
      this.bothRefusedLogged = false;
      if (this.slot === active) this.switchTo(other, 'probe');
    } else if (second === 'invalid' && !this.bothRefusedLogged) {
      this.bothRefusedLogged = true;
      logToAxiom({
        type: 'error',
        name: 'search-key-pair',
        message: 'Search backend refused both keys',
        payload: { pair: this.name, active: this.slot },
      });
    }
  }
}

// One pair per key, for the life of the process, so a switch one caller learns holds for every
// caller of that key. Rebuilt only when the configured values differ (tests set them per file).
const pairs = new Map<string, SearchKeyPair>();

function pairFor(name: string, current: string | undefined, next: string | undefined) {
  const existing = pairs.get(name);
  if (existing && existing.current === current && existing.next === next) return existing;
  const pair = new SearchKeyPair(name, current, next);
  pairs.set(name, pair);
  return pair;
}

/** SEARCH_API_KEY / SEARCH_API_KEY_NEXT: the server's `searchClient`. */
export const searchApiKeys = () => pairFor('search', env.SEARCH_API_KEY, env.SEARCH_API_KEY_NEXT);

/** SEARCH_TOKEN_API_KEY / SEARCH_TOKEN_API_KEY_NEXT: browser search tokens and `/api/search`. */
export const searchTokenKeys = () =>
  pairFor('search-token', env.SEARCH_TOKEN_API_KEY, env.SEARCH_TOKEN_API_KEY_NEXT);

/** `/api/search`'s key: SEARCH_TOKEN_API_KEY when set (even empty), else SEARCH_API_KEY. */
export const siteSearchKeys = () =>
  env.SEARCH_TOKEN_API_KEY !== undefined ? searchTokenKeys() : searchApiKeys();
