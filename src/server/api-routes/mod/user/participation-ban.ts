import * as z from 'zod';
import { TRPCError } from '@trpc/server';
import { userId } from '~/server/schema/moderator/user';
import { hasModeratorGrant } from '~/server/services/moderator-grants';
import {
  PARTICIPATION_BAN_GATE_REF_MAX,
  PARTICIPATION_BAN_REASON_MAX,
  setParticipationBan,
} from '~/server/services/participation-ban.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('user.participation-ban', {
  summary:
    'Ban an account from contests, challenges, crucibles, events and leaderboards, or lift that ban.',
  returns: '{ userId, action, before, after, changed }',
  notes: [
    'Requires the moderator app permission `user.participation.ban`.',
    'Not a site ban: the account can still sign in, post and generate.',
    'Repeating a call changes nothing (`changed: false`) and is still recorded.',
    'A ModActivity row with the reason and gateRef is written with the change.',
  ],
  rateLimit: { max: 10, windowSeconds: 60 },
  input: z.object({
    userId,
    action: z.enum(['set', 'clear']).describe('`set` bans, `clear` lifts the ban.'),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(PARTICIPATION_BAN_REASON_MAX)
      .describe('Why: an audit note for moderators. The user does not see it.'),
    gateRef: z
      .string()
      .trim()
      .min(1)
      .max(PARTICIPATION_BAN_GATE_REF_MAX)
      .optional()
      .describe('The approval this acts on, e.g. a hub card id. Recorded in the audit.'),
  }),
  async handler(input, ctx) {
    if (!(await hasModeratorGrant(ctx.actor, 'user.participation.ban')))
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          'Changing a participation ban needs the "user.participation.ban" moderator permission.',
      });

    const result = await setParticipationBan({ ...input, moderatorId: ctx.actor.id });
    return { ...result, affected: { userIds: [input.userId] } };
  },
});
