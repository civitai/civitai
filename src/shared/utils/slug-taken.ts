/**
 * The refusal of a store slug that another listing holds: `submitVersion` and the draft reservation
 * (`draft-listing-reservation.ts`) throw it, and App Assistant's Submit for review card recognises
 * it to show its own rename message. One contract, both sides.
 */
const SLUG_TAKEN_SUFFIX = 'is already taken by another store listing; choose a different blockId';

export const slugTakenMessage = (slug: string) => `store slug "${slug}" ${SLUG_TAKEN_SUFFIX}`;

/** Whether `message` is {@link slugTakenMessage}'s refusal, for any slug. */
export function isSlugTakenMessage(message: string): boolean {
  return /^store slug "[^"]+" /.test(message) && message.endsWith(SLUG_TAKEN_SUFFIX);
}
