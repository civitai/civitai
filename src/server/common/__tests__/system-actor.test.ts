import { describe, expect, it } from 'vitest';
import { constants } from '~/server/common/constants';
import { SYSTEM_ACTOR_ID } from '~/server/common/system-actor';

// Parity pin: the ModActivity system actor is the system user, and the two are declared apart (see
// system-actor.ts for why). A ModActivity row and a system-user row must name the same id.
describe('SYSTEM_ACTOR_ID', () => {
  it('is the system user', () => {
    expect(SYSTEM_ACTOR_ID).toBe(constants.system.user.id);
  });
});
