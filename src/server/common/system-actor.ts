/**
 * `ModActivity.userId` for an action no moderator took (a system job, or a caller that asserts no
 * acting moderator). The moderator app's board filters `userId > 0`, so a sentinel row can never be
 * mistaken for a person working a queue. Equal to `constants.system.user.id` (pinned by
 * `__tests__/system-actor.test.ts`); a literal in a module of its own because many suites mock
 * `~/server/common/constants` partially, and importing this must load nothing they might hide.
 */
export const SYSTEM_ACTOR_ID = -1;
