/**
 * One request's worth of dismissals. The notifications panel's dismiss-all is the widest real
 * caller and it dismisses what is on screen; anything larger is not a user action.
 */
export const MAX_ANNOUNCEMENT_DISMISSALS_PER_REQUEST = 100;

/**
 * How much of a button's link and text a click event carries. Creator Studio cuts the stored button the
 * same way to match clicks to it.
 */
export const ANNOUNCEMENT_CLICK_LINK_MAX = 500;
export const ANNOUNCEMENT_CLICK_LINK_TEXT_MAX = 40;
