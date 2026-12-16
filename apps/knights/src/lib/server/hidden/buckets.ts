import { sql, type ExpressionBuilder } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { BUCKET_LEVELS } from '../queue/feed';

/** Four digest bytes from `at`, as a number in [0, 1). */
export const unit = (digest: Buffer, at: number) => digest.readUInt32BE(at) / 2 ** 32;

/** A reference's level bucket is its `answer`; `null` is every other answer, kept as a group of its own. */
export type AnswerGroup = string | null;
const BUCKET_ANSWERS = BUCKET_LEVELS.map(String);
const ANSWER_GROUPS: AnswerGroup[] = [...BUCKET_ANSWERS, null];

/**
 * The groups in a per-digest order, uniform over all orders, so the first group with a reference is a fair draw. Reads
 * four bytes per group from `offset`.
 */
export const bucketOrder = (digest: Buffer, offset: number) =>
  ANSWER_GROUPS.map((group, i) => ({ group, key: unit(digest, offset + 4 * i) }))
    .sort((a, b) => a.key - b.key)
    .map(({ group }) => group);

/** Reference `r`'s group's place in `order`: ordering by it and taking the first row draws the first group that has one. */
export const bucketRank = (order: AnswerGroup[]) =>
  sql<number>`CASE ${sql.join(
    order.flatMap((group, i) =>
      group === null ? [] : [sql`WHEN "r"."answer" = ${group} THEN ${i}`]
    ),
    sql` `
  )} ELSE ${order.indexOf(null)} END`;

/** Reference `r` is in the group. */
export const inAnswerGroup = (
  eb: ExpressionBuilder<DB & { r: DB['KnightsReferenceImage'] }, 'r'>,
  group: AnswerGroup
) => (group === null ? eb('r.answer', 'not in', BUCKET_ANSWERS) : eb('r.answer', '=', group));
