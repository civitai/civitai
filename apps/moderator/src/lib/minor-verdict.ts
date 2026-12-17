import { MINOR_PLAIN_ACCEPT_CLEARS_AT } from '@civitai/shared/minor-review-activity';

/**
 * What the minor queue's plain Accept does to the flag, named on its button. The server decides it
 * from the image's rating (`acceptImageUnder`): it keeps the flag below R and clears it at R and above,
 * so a moderator reading "Accept" as "not a minor" upheld the flag on every PG and PG-13 image.
 */
export const UPHOLD_MINOR_LABEL = 'Uphold minor flag';
export const CLEAR_MINOR_PLAIN_LABEL = 'Accept, not a minor (clears flag)';

const clearsOnPlainAccept = (nsfwLevel: number) => nsfwLevel >= MINOR_PLAIN_ACCEPT_CLEARS_AT;

export function minorPlainAcceptLabel(nsfwLevel: number) {
  return clearsOnPlainAccept(nsfwLevel) ? CLEAR_MINOR_PLAIN_LABEL : UPHOLD_MINOR_LABEL;
}

/** The selection bar's plain Accept over images at these ratings; a mixed batch says how it splits. */
export function minorBulkAcceptLabel(nsfwLevels: number[]) {
  const clears = nsfwLevels.filter(clearsOnPlainAccept).length;
  const keeps = nsfwLevels.length - clears;
  if (!clears) return `${UPHOLD_MINOR_LABEL} (${keeps})`;
  if (!keeps) return `Accept ${clears}, not a minor (clears flag)`;
  return `Accept ${nsfwLevels.length}: uphold ${keeps}, clear ${clears} (R+)`;
}
