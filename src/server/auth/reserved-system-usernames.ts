/**
 * Names held for named system accounts. Only the admin create-system-account route may give one out;
 * every self-service path refuses them through `isUsernamePermitted`.
 */
const RESERVED_SYSTEM_USERNAMES = ['CivitaiRadio'];

/** Whether a username is one of the reserved system names, in any casing. */
export function isReservedSystemUsername(username: string): boolean {
  const lower = username.toLowerCase();
  return RESERVED_SYSTEM_USERNAMES.some((name) => name.toLowerCase() === lower);
}
