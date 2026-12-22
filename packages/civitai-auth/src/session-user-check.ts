// A session-user record is only ever used for the account it was looked up for. Every place that turns a user
// id into a record (a cache read, a database row, a record about to be signed into a token) asks this one
// question before using it.

/**
 * True only when `user` is the record for `userId`. A numeric string id that matches passes; a missing,
 * non-numeric or different id does not.
 *
 * Sign-in mints for the record its own lookup just returned, so there it compares the record with its own id
 * and can only catch a record with no usable id.
 */
export function isSessionUserFor(
  user: { id?: number | string | null } | null | undefined,
  userId: number
): boolean {
  if (user == null || user.id == null || user.id === '') return false;
  return Number.isFinite(userId) && Number(user.id) === userId;
}
