/**
 * One input for the query and both invalidations, so an invalidation cannot drift from the key it
 * has to match. `limit` is the schema's ceiling: the default of 20 hid new bans. The list is unpaged
 * until this page is ported with a count and pager.
 */
export const CONTEST_BANNED_QUERY = { contestBanned: true, limit: 200 } as const;
