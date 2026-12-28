import { TRPCError } from '@trpc/server';
import { logToAxiom } from '~/server/logging/client';
import { hasModeratorGrant } from '~/server/services/moderator-grants';
import {
  reverseCsamHold,
  reverseCsamHoldInput,
} from '~/server/services/text-scan/csam-hold-decision';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('textScan.reverseCsamHold', {
  summary: 'Reverse a confirmed csam text-scan hold.',
  returns:
    '{ holdId, status: "Reversed", entityType, entityId, userId, restore: [{ entityType, entityId, note }], warnings: string[] }',
  notes: [
    'Requires the moderator app permission `csam.hold.reverse`. Refused with FORBIDDEN for the moderator who confirmed the hold.',
    'The hold keeps its confirm (decider, time, decision) and gains `meta.reversal`. A new `not_csam` label-store record and a ModActivity row are written; the confirm’s are kept.',
    'Ends what the hold itself holds: a post text’s held flag, a song’s lyrics hold and the post’s takedown entry for this hold. Restores nothing else the confirm removed and lifts no strike or ban: `restore` lists what a moderator restores by hand.',
    '`warnings` says when the author’s media stays held anyway: a ban, or a CSAM report naming the author. Neither is changed here.',
    'Refuses with CONFLICT when the hold is missing, not a csam hold, or not Confirmed; PRECONDITION_FAILED until the `Reversed` status migration is applied.',
  ],
  rateLimit: { max: 20, windowSeconds: 60 },
  input: reverseCsamHoldInput,
  async handler(input, ctx) {
    if (!(await hasModeratorGrant(ctx.actor, 'csam.hold.reverse')))
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Reversing a csam hold needs the "csam.hold.reverse" moderator permission.',
      });

    const result = await reverseCsamHold({
      holdId: input.holdId,
      reason: input.reason,
      actor: { id: ctx.actor.id },
    });

    logToAxiom({
      name: 'text-scan',
      type: 'csam-hold-decision',
      message: 'csam hold reversed',
      holdId: input.holdId,
      entityType: result.entityType,
      entityId: result.entityId,
      userId: result.userId,
      decision: 'reverse',
      outcome: 'ok',
      moderatorId: ctx.actor.id,
    });

    return { ...result, affected: { textScanHoldIds: [input.holdId] } };
  },
});
