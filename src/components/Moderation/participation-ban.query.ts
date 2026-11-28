/** One input for the query and both invalidations, so they cannot drift. `limit` is the schema max. */
export const CONTEST_BANNED_QUERY = { contestBanned: true, limit: 200 } as const;
