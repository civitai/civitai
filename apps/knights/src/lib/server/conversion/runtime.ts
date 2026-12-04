import { createBuzzClient } from '@civitai/buzz';
import { KNIGHTS_GAME_SETTINGS as GAME } from '@civitai/shared/new-order';
import { env } from '$env/dynamic/private';
import { storedSettings } from '../settings/runtime';
import { buzzPort, type BuzzPort } from './buzz';

/**
 * Converting gold to Buzz is on unless the kill switch saved on the moderator Config page is set. Gold still accrues.
 */
export const conversionEnabled = async (): Promise<boolean> =>
  !((await storedSettings()).conversionDisabled ?? GAME.conversionDisabled.default);

/** Closes the shop only, by the same rule as `conversionEnabled`; gold still accrues. Buzz packs have their own switch. */
export const shopEnabled = async (): Promise<boolean> =>
  !((await storedSettings()).shopDisabled ?? GAME.shopDisabled.default);

export const buzzConfigured = () => Boolean(env.BUZZ_ENDPOINT);

// Lazy: a missing BUZZ_ENDPOINT throws on the first conversion, not at boot.
let port: BuzzPort | undefined;

export function getBuzzPort(): BuzzPort {
  if (!port) port = buzzPort(createBuzzClient({ endpoint: env.BUZZ_ENDPOINT }));
  return port;
}
