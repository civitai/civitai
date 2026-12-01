import { applyGrants } from '../access';
import { dbWrite } from '../db';
import { loadPageAccessGrants } from '../page-access';

/** The moderator a trusted caller acts for by id, with the roles a session would carry (the auth hub
 *  reads them from `UserRole`). A token-authenticated request has no session and loads no page grants,
 *  so both are read here; the roles from the primary, so a role just revoked no longer counts. */
export async function moderatorById(userId: number) {
  applyGrants(await loadPageAccessGrants());
  const rows = await dbWrite
    .selectFrom('UserRole')
    .select('role')
    .where('userId', '=', userId)
    .execute();
  return { id: userId, roles: rows.map((r) => r.role) };
}
