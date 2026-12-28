/**
 * `ModActivity.userId` for an action no moderator took (a system job, or a caller that asserts no
 * acting moderator). Must stay equal to `constants.system.user.id` (pinned by
 * `__tests__/system-actor.test.ts`). A literal in a module of its own because many suites mock
 * `~/server/common/constants` partially: importing this must load nothing they might hide.
 */
export const SYSTEM_ACTOR_ID = -1;
