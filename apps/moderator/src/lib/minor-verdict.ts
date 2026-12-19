import { MINOR_PLAIN_ACCEPT_CLEARS_AT } from '@civitai/shared/minor-review-activity';

/**
 * What the minor queue's plain Accept does to the flag, named on its button. The server decides it
 * from the image's rating (`acceptImageUnder`): it sets the flag below R and clears it at R and above,
 * so a moderator reading "Accept" as "not a minor" left the flag set on every PG and PG-13 image.
 */
export const UPHOLD_MINOR_LABEL = 'Uphold minor flag';
export const MARK_MINOR_LABEL = 'Mark as minor';
export const CLEAR_MINOR_PLAIN_LABEL = 'Accept, not a minor (clears flag)';

export const clearsOnPlainAccept = (nsfwLevel: number) => nsfwLevel >= MINOR_PLAIN_ACCEPT_CLEARS_AT;

/** Button colour follows the effect on the flag: green clears it, amber leaves it set. */
export const MINOR_CLEARS_CLASS = 'border-emerald-600/40 text-emerald-400 hover:bg-emerald-500/10';
export const MINOR_KEEPS_CLASS = 'border-amber-600/40 text-amber-400 hover:bg-amber-500/10';

/** A mixed batch is amber: some of it sets the flag. */
export function minorPlainAcceptClass(nsfwLevels: number[]) {
  return nsfwLevels.every(clearsOnPlainAccept) ? MINOR_CLEARS_CLASS : MINOR_KEEPS_CLASS;
}

/** Below R the plain Accept sets the flag whatever it was, so on an unflagged image it marks it. */
export function minorPlainAcceptLabel(nsfwLevel: number, flagged: boolean) {
  if (clearsOnPlainAccept(nsfwLevel)) return CLEAR_MINOR_PLAIN_LABEL;
  return flagged ? UPHOLD_MINOR_LABEL : MARK_MINOR_LABEL;
}

/** A second, explicit clear is redundant at R+; it stays where the plain Accept refuses (owner self-flag). */
export function offersClearMinor(nsfwLevels: number[], selfFlagged: boolean) {
  return selfFlagged || !nsfwLevels.every(clearsOnPlainAccept);
}

/** The selection bar's plain Accept over images at these ratings; a mixed batch says how it splits. */
export function minorBulkAcceptLabel(nsfwLevels: number[]) {
  const clears = nsfwLevels.filter(clearsOnPlainAccept).length;
  const keeps = nsfwLevels.length - clears;
  if (!clears) return `Set minor flag (${keeps})`;
  if (!keeps) return `Accept ${clears}, not a minor (clears flag)`;
  return `Accept ${nsfwLevels.length}: set flag on ${keeps}, clear ${clears} (R+)`;
}
