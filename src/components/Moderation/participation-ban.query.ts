/**
 * One input for the query AND both invalidations. `paginationSchema` defaults `limit` to 20, so this
 * page showed an arbitrary twenty of a larger set and a ban that had just succeeded often was not
 * among them — the reported "a new ban appears to do nothing". 200 is the schema's ceiling, not
 * paging: it makes the list complete at today's size (39) and is the interim until this page is
 * ported with a real count and pager.
 *
 * Shared rather than repeated so an invalidation cannot drift from the query key it has to match.
 */
export const CONTEST_BANNED_QUERY = { contestBanned: true, limit: 200 } as const;
