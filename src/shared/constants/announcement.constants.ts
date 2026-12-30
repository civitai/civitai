/**
 * One request's worth of dismissals. The notifications panel's dismiss-all is the widest real
 * caller and it dismisses what is on screen; anything larger is not a user action.
 */
export const MAX_ANNOUNCEMENT_DISMISSALS_PER_REQUEST = 100;

/** Link buttons on one creator announcement. More than one is a member feature (`assertActionCount`). */
export const CREATOR_ANNOUNCEMENT_MAX_ACTIONS = 3;
