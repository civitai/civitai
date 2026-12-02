import * as z from 'zod';
import { NsfwLevel } from '~/server/common/enums';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { enqueueKnightsItems } from '~/server/services/knights/enqueue.service';
import {
  closeRestrictedReview,
  queueRestrictedReviewBacklog,
} from '~/server/services/knights/restricted-review';
import { defineModeratorEndpoint, moderatorBoolean } from '~/server/utils/moderator-endpoint';

const MAX_ITEMS = 1000;
const MAX_RESTRICTED_REVIEW_BATCH = 2000;
const INT4_MAX = 2_147_483_647;

const item = z.object({
  imageId: z.number().int().positive().max(INT4_MAX),
  priority: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  minRank: z.string().max(32).optional(),
  votesNeeded: z.number().int().positive().max(100).optional(),
  expiresAt: z.iso
    .datetime()
    .nullable()
    .transform((value) => (value === null ? null : new Date(value)))
    .optional(),
  prediction: z.json().optional(),
});

const dryRun = moderatorBoolean.default(true);

export default defineModeratorEndpoint('knights.enqueue', {
  summary:
    'Put images in the Knights of New Order queue as one question, or queue or close the restricted-review backlog.',
  privileged: 'knightsEnqueue',
  input: z.discriminatedUnion('mode', [
    z.object({
      mode: z.undefined().optional(),
      source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      questionKey: z.string().min(1).max(100),
      items: z.array(item).min(1).max(MAX_ITEMS),
    }),
    z.object({
      mode: z.literal('restrictedReview'),
      level: z
        .union([z.literal(NsfwLevel.R), z.literal(NsfwLevel.X), z.literal(NsfwLevel.XXX)])
        .refine((level) => level === NsfwLevel.R, {
          error: 'R only (4): the team decided restricted review takes R images only for now.',
        }),
      limit: z.number().int().positive().max(MAX_RESTRICTED_REVIEW_BATCH),
      dryRun,
    }),
    z.object({ mode: z.literal('closeRestrictedReview'), dryRun }),
  ]),
  returns:
    '{ results: [{ imageId, outcome, itemId? , reason? }] }; restrictedReview: { dryRun, level, selected, enqueued, duplicate, refused }; closeRestrictedReview: { dryRun, open, resolvedUnapplied, inquisitor, closed }',
  notes: [
    'Each item gets its own outcome: `enqueued` (with `itemId`), `duplicate` (the image already has an open item for this question) or `refused` (with a `reason`). A 200 does not mean every item was queued.',
    '`minRank` and `votesNeeded` default to the question’s; `expiresAt` defaults to one stage from now, `null` means never.',
    "`priority` 1 is drawn most often among 1-3; priority 0 is restricted review's own and is served before all of them.",
    'Refusal reasons include `image-not-found`, `held-for-review` and `not-servable` (not one the public feeds would show, for example Blocked or not yet published).',
    '`mode: restrictedReview` queues the newest `limit` (at most 2,000) restricted images at `level` that Knights may review, at priority 0 (served before 1-3), source `restricted-review`. Only R (4) is accepted. `dryRun` defaults to true and only counts.',
    '`mode: closeRestrictedReview` closes every `restricted-review` item that is Open, Resolved but not yet written back, or at the Inquisitors, and sets its pending votes aside; the backlog mode can queue those images again. `dryRun` defaults to true and only counts.',
  ],
  async handler(input) {
    if (input.mode === 'restrictedReview') {
      const result = await queueRestrictedReviewBacklog(kyselyWrite, {
        level: input.level,
        limit: input.limit,
        dryRun: input.dryRun,
        now: new Date(),
      });
      return {
        dryRun: input.dryRun,
        level: input.level,
        ...result,
        affected: { mode: input.mode, dryRun: input.dryRun, enqueued: result.enqueued },
      };
    }
    if (input.mode === 'closeRestrictedReview') {
      const result = await closeRestrictedReview(kyselyWrite, {
        dryRun: input.dryRun,
        now: new Date(),
      });
      return {
        dryRun: input.dryRun,
        ...result,
        affected: { mode: input.mode, dryRun: input.dryRun, closed: result.closed },
      };
    }

    const { source, questionKey, items } = input;
    const results = await enqueueKnightsItems(
      kyselyWrite,
      { source, questionKey, items },
      undefined,
      { servableOnly: true }
    );
    return {
      results,
      affected: {
        questionKey,
        source,
        enqueued: results.filter((r) => r.outcome === 'enqueued').length,
      },
    };
  },
});
