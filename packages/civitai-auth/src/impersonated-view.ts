import type { SessionUser } from './types';

/**
 * An impersonated session never carries moderator powers: whoever impersonates acts as the user and
 * sees what the user sees. Its user is the impersonated account, so when that account is a moderator,
 * its moderator flag, staff roles and staff grants are dropped. The main app applies this where it reads
 * the session, and the spoke guard applies it for every first-party app.
 *
 * Granted permissions are dropped unless they are an ordinary feature grant the user really has,
 * listed below. A grant missing from this list is dropped: a new staff permission must not carry into
 * an impersonation by default. Every role is dropped: roles are staff grants (`moderator:*`,
 * `creator-studio:admin`, `orchestrator:*`, ...).
 */
export const KEPT_WHILE_IMPERSONATING: ReadonlySet<string> = new Set([
  'creatorsProgram', // the creator program pages a creator is admitted to
  'articleTypography', // article reading typography
  'resourceLoad', // loading a resource ahead of generation
  'crucible', // Crucible participation
  'storylines', // Storylines authoring
  'storylineText', // Storylines text items
  'buzzSpendPop', // the header Buzz spend pop
  'thirtyDayEarlyAccess', // a creator's longer early-access window
]);

export function withoutModeratorPowers<
  U extends Pick<SessionUser, 'isModerator' | 'permissions' | 'roles'>
>(user: U): U {
  return {
    ...user,
    isModerator: false,
    ...(user.permissions
      ? { permissions: user.permissions.filter((key) => KEPT_WHILE_IMPERSONATING.has(key)) }
      : {}),
    ...(user.roles ? { roles: [] } : {}),
  };
}
