/**
 * `ModActivity.userId` for an action no moderator took (a system job, or a caller that asserts no
 * acting moderator). The moderator app's board filters `userId > 0`, so a sentinel row can never be
 * mistaken for a person working a queue. Equal to `constants.system.user.id`; a module of its own so
 * that importing it loads nothing a suite might mock.
 */
export const SYSTEM_ACTOR_ID = -1;
