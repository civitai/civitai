/**
 * How much of the slide has to be on screen before its stickers start arriving.
 *
 * Most of it, not a sliver: the reveal is worth watching from the moment the
 * slide is the thing you are looking at, and starting it mid-transition spends
 * it on a strip of image sliding past.
 */
export const ARM_AT = 0.6;

/** Armed after the observer reports `ratio` on screen; with `revealOnce`, leaving never disarms. */
export function nextArmed(armed: boolean, ratio: number, revealOnce: boolean) {
  if (ratio >= ARM_AT) return true;
  if (ratio === 0 && !revealOnce) return false;
  return armed;
}
