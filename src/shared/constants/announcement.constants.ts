/**
 * One request's worth of dismissals. The notifications panel's dismiss-all is the widest real
 * caller and it dismisses what is on screen; anything larger is not a user action.
 */
export const MAX_ANNOUNCEMENT_DISMISSALS_PER_REQUEST = 100;
