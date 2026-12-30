/**
 * The settings type for homepage announcements in the notification area and the weekly digest. No
 * notification is ever created with it: both read the `Announcement` rows directly. In a leaf file so
 * the header bell can read it without the notification registry.
 */
export const SITE_ANNOUNCEMENT_TYPE = 'site-announcement';
