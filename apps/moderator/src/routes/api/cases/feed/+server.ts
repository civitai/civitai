import { z } from 'zod';
import { defineCasesReadEndpoint } from '$lib/server/api-endpoint';
import { serveCaseFeed } from '$lib/server/cases/case-feed';
import { PUBLIC_REF_PATTERN } from '$lib/server/cases/public-ref';

const US_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

export const GET = defineCasesReadEndpoint({
  summary: 'Takedown cases changed since a cursor, oldest first, or one case by reference.',
  input: z
    .object({
      ref: z.string().regex(PUBLIC_REF_PATTERN).optional().describe('One case, with its targets.'),
      since: z
        .string()
        .regex(US_TIMESTAMP)
        .optional()
        .describe('UTC timestamp; pass back nextCursor.since unchanged.'),
      after: z
        .string()
        .regex(PUBLIC_REF_PATTERN)
        .optional()
        .describe('Pass back nextCursor.after unchanged.'),
      undecided: z
        .enum(['true', 'false'])
        .transform((v) => v === 'true')
        .optional()
        .describe('Only cases whose clocks still run.'),
      state: z.string().max(64).optional().describe('Only cases in this state.'),
      limit: z.coerce.number().int().min(1).max(500).default(100).describe('Page size.'),
    })
    .refine((q) => !q.after || q.since, { message: '`after` needs `since`.', path: ['after'] }),
  returns:
    '{ items: [case], nextCursor?: { since, after } }, or with ref: { ...case, targets: [{ entity_type, entity_id, state, acted_at, url }] }',
  notes: [
    'updated_at is microsecond UTC text; the cursor needs every digit.',
    'The last page carries no nextCursor: resume from its last item, since = updated_at and after = public_ref.',
    "updated_at is stamped when the write's transaction starts, so a slow write can commit behind a cursor already read. Re-read from a margin before the last cursor (10 minutes) and skip what you have seen by public_ref and updated_at.",
  ],
  handler: (input) => serveCaseFeed(input),
});
