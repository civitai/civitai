/**
 * ModActivity kinds the minor review flow writes and reads, shared by the main app (an owner's flag
 * and review request) and the moderator app (the minor queue), so a new ruling kind reaches both.
 */

/** A moderator accepted an image out of the minor queue and kept the flag. */
export const MINOR_KEPT_ACTIVITY = 'minorQueueAccept';
/** A moderator accepted an image out of the minor queue and cleared the flag. */
export const MINOR_CLEARED_ACTIVITY = 'clearMinor';
/** Every moderator ruling on an image's minor flag. */
export const MINOR_RULED_ACTIVITIES = [MINOR_KEPT_ACTIVITY, MINOR_CLEARED_ACTIVITY] as const;
/** An image's owner asked a moderator to review the flag. */
export const OWNER_MINOR_REVIEW_ACTIVITY = 'requestMinorReview';
