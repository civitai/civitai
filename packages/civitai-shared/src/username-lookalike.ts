import { foldConfusables } from './confusable-fold';

// Both sides go through the same classes, so `l` and `i` (or `0` and `o`) collapsing together cannot
// make a name match that the reserved one does not also match.
const O_STANDINS = /0/g;
/** The ASCII stand-ins for `i`; the username blocklist folds with the same class. */
export const I_STANDINS = /[1l|!]/g;
const SEPARATORS = /[\s._-]/g;

function lookalikeForm(value: string) {
  return foldConfusables(value)
    .replace(O_STANDINS, 'o')
    .replace(I_STANDINS, 'i')
    .replace(SEPARATORS, '');
}

/**
 * Whether `candidate` reads as `reserved`: the reserved name in any casing, alphabet, digit stand-in or
 * spacing, including with characters added around it. Only the whole reserved name counts; a candidate
 * holding just one part of it does not match.
 */
export function resemblesReservedUsername(candidate: string, reserved: string): boolean {
  const target = lookalikeForm(reserved);
  return target.length > 0 && lookalikeForm(candidate).includes(target);
}
