import { applyGrants } from '../access';
import { dbWrite } from '../db';
import { loadPageAccessGrants } from '../page-access';

/** The moderator a trusted caller acts for by id, with the roles a session would carry (the auth hub
 *  reads them from `UserRole`). A token-authenticated request has no session and loads no page grants,
 *  so both are read here; the roles from the primary, so a role just revoked no longer counts.
 *
 *  An id that is not a moderator now, or is banned or deleted, is refused here even though the main app checked
 *  it too: an action must not rest on one app's check alone. */
export async function moderatorById(userId: number) {
  applyGrants(await loadPageAccessGrants());
  const [user, rows] = await Promise.all([
    dbWrite
      .selectFrom('User')
      .select(['isModerator', 'bannedAt', 'deletedAt'])
      .where('id', '=', userId)
      .executeTakeFirst(),
    dbWrite.selectFrom('UserRole').select('role').where('userId', '=', userId).execute(),
  ]);
  if (user?.isModerator !== true || user.bannedAt || user.deletedAt)
    throw Object.assign(new Error('This account is not an active moderator.'), {
      status: 403,
      public: true,
    });
  return { id: userId, roles: rows.map((r) => r.role) };
}

/** `moderatorById` for a caller that answers its own refusals: a refused id comes back as its message;
 *  anything else (the database down) is rethrown. */
export async function namedModerator(
  userId: number
): Promise<
  | { ok: true; moderator: Awaited<ReturnType<typeof moderatorById>> }
  | { ok: false; message: string }
> {
  try {
    return { ok: true, moderator: await moderatorById(userId) };
  } catch (e) {
    const err = e as { status?: number; public?: boolean; message: string };
    if (err.public && err.status === 403) return { ok: false, message: err.message };
    throw e;
  }
}

/** An account a caller names that is not acting as a moderator (Knights' consensus voter): it must
 *  exist and be neither banned nor deleted, checked on the primary like a moderator above. */
export async function activeUserById(userId: number) {
  const user = await dbWrite
    .selectFrom('User')
    .select(['bannedAt', 'deletedAt'])
    .where('id', '=', userId)
    .executeTakeFirst();
  if (!user || user.bannedAt || user.deletedAt)
    throw Object.assign(new Error('This account is not active.'), { status: 403, public: true });
}
