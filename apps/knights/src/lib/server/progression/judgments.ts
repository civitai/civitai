import { sql, type Kysely, type SqlBool } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { KNIGHTS_NSFW_LEVEL_QUESTION } from '@civitai/shared/new-order';
import { isReportRow, readWithoutJit, YESNO_REPORTED } from '@civitai/db/knights';
import { BLOCK_REASONS, BLOCKED_ANSWER } from '$lib/block-reasons';
import { answeredImageServable, failClosed } from '../skill-check/eligible';
import {
  answerImageId,
  answerImageJoin,
  answerQuestionKey,
  ownPairPrompt,
} from '../apprenticeship/answer-snapshot';

export const JUDGMENTS_PAGE_SIZE = 20;

const YES_NO_OPTIONS = [
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
];

export type JudgmentStatus =
  | 'pending'
  | 'correct'
  | 'wrong'
  | 'inconclusive'
  /** A report nobody has ruled on, or that was set aside. */
  | 'reported'
  /** A report the moderators have. */
  | 'under-review';

export const JUDGMENT_FILTERS = [
  'all',
  'correct',
  'wrong',
  'pending',
  'inconclusive',
  'reported',
  'smites',
] as const;
export type JudgmentFilter = (typeof JUDGMENT_FILTERS)[number];

export const parseJudgmentFilter = (raw: string | null): JudgmentFilter =>
  JUDGMENT_FILTERS.find((f) => f === raw) ?? 'all';

export type Judgment = {
  /** A vote's item id or a practice answer's id; unique only together with `kind`. */
  itemId: number;
  kind: 'vote' | 'practice';
  /** Null, like `imageKey`, when the image is no longer one the public feeds would show. */
  imageId: number | null;
  /** Null when the image is no longer one the public feeds would show. */
  imageKey: string | null;
  prompt: string;
  /** The reason given, for a report. */
  answerLabel: string;
  report: boolean;
  /** The settled answer, for a vote that turned out wrong or a skill check that was close. */
  verdictLabel: string | null;
  /** A skill check answered one level off its known answer: inconclusive, no reward and no penalty. */
  close: boolean;
  /** A check the players settled, answered `severeDistance` or more levels above: inconclusive, no reward and no penalty. */
  high: boolean;
  /** A failed skill check that cost the player a smite. */
  smite: boolean;
  shielded: boolean;
  status: JudgmentStatus;
  xp: number;
  gold: number;
  at: Date;
};

export const statusOf = (verdict: string): JudgmentStatus =>
  verdict === 'correct'
    ? 'correct'
    : verdict === 'failed'
    ? 'wrong'
    : verdict === 'inconclusive'
    ? 'inconclusive'
    : 'pending';

/** The filter as SQL over the columns `statusOf`, `smite` and `shielded` read; keep them in step. */
function filterClause(filter: Exclude<JudgmentFilter, 'all'>) {
  switch (filter) {
    case 'pending':
      return sql<SqlBool>`(NOT j."report" AND (j."settledAt" IS NULL OR j."verdict" NOT IN ('correct', 'failed', 'inconclusive')))`;
    case 'correct':
      return sql<SqlBool>`(j."settledAt" IS NOT NULL AND j."verdict" = 'correct')`;
    case 'wrong':
      return sql<SqlBool>`(j."settledAt" IS NOT NULL AND j."verdict" = 'failed')`;
    case 'inconclusive':
      return sql<SqlBool>`(NOT j."report" AND j."settledAt" IS NOT NULL AND j."verdict" = 'inconclusive')`;
    case 'reported':
      return sql<SqlBool>`j."report"`;
    case 'smites':
      return sql<SqlBool>`(j."smite" OR j."shielded")`;
  }
}

/** `listJudgmentsIn`, with JIT off: its rows read `servableImage`. */
export async function listJudgments(
  db: Kysely<DB>,
  userId: number,
  options: Parameters<typeof listJudgmentsIn>[2]
) {
  return readWithoutJit(db, (trx) => listJudgmentsIn(trx, userId, options));
}

async function listJudgmentsIn(
  db: Kysely<DB>,
  userId: number,
  {
    page,
    pageSize = JUDGMENTS_PAGE_SIZE,
    filter = 'all',
  }: { page: number; pageSize?: number; filter?: JudgmentFilter }
): Promise<{ judgments: Judgment[]; hasMore: boolean }> {
  // `checked` hides a mod-confirmed image that has since come under a safety exclusion; `hidden` (when those cannot be
  // read) hides every mod-confirmed image.
  // A career reset starts the history over, as v1's did: earlier judgments stay in the ledger but are not listed.
  const careerStart = sql<Date>`COALESCE((SELECT "startAt" FROM "NewOrderPlayer" WHERE "userId" = ${userId}), 'epoch')`;
  const read = (skillChecks: 'checked' | 'hidden') => {
    // A hidden check (negative item id) has no queue item: its settled answer is its reference image's.
    const votes = db
      .selectFrom('KnightsVote as v')
      .innerJoin('KnightsQuestion as q', 'q.key', 'v.questionKey')
      .leftJoin('KnightsQueueItem as it', 'it.id', 'v.itemId')
      .leftJoin('KnightsReferenceImage as r', (join) =>
        join.on(sql<SqlBool>`v."itemId" < 0 AND r.id = -v."itemId"`)
      )
      .leftJoin('Image as img', 'img.id', 'v.imageId')
      .leftJoin('Post as p', 'p.id', 'img.postId')
      .select((eb) => [
        sql<string>`'vote'`.as('kind'),
        'v.itemId',
        'v.imageId',
        'v.answer',
        'v.verdict',
        'v.settledAt',
        'v.xp',
        sql<number>`COALESCE(v.gold, 0)`.as('gold'),
        'v.createdAt',
        sql<boolean>`v."consequence" IS NOT DISTINCT FROM 'close'`.as('close'),
        sql<boolean>`v."consequence" IS NOT DISTINCT FROM 'high'`.as('high'),
        sql<boolean>`v."consequence" IS NOT DISTINCT FROM 'smite'`.as('smite'),
        sql<boolean>`v."consequence" IS NOT DISTINCT FROM 'shielded'`.as('shielded'),
        'q.prompt',
        'it.prompt as itemPrompt',
        'q.options',
        // Closed carries a value only when a moderator ruled it; an expired item has none.
        sql<
          string | null
        >`CASE WHEN it.status IN ('Resolved', 'Consensus', 'Closed') THEN it."resolvedValue" ELSE r.answer END`.as(
          'resolved'
        ),
        'img.url as imageKey',
        answeredImageServable(eb as never, skillChecks).as('servable'),
        isReportRow('v').as('report'),
        'v.blockReason as reportReason',
        sql<boolean>`(it."status" = ${YESNO_REPORTED} AND it."meta"->>'reportPullId' IS NOT NULL) IS TRUE`.as(
          'withModerators'
        ),
      ])
      .where('v.playerId', '=', userId)
      .where('v.createdAt', '>=', careerStart);

    // A reported skill check has no ledger row. It must read exactly like a report nobody else made.
    const checkReports = db
      .selectFrom('KnightsQuestionReport as qr')
      .innerJoin('KnightsQuestion as q', 'q.key', 'qr.questionKey')
      .leftJoin('KnightsReferenceImage as r', (join) => join.on(sql<SqlBool>`r.id = -qr."itemId"`))
      .leftJoin('Image as img', 'img.id', 'qr.imageId')
      .leftJoin('Post as p', 'p.id', 'img.postId')
      .select((eb) => [
        sql<string>`'vote'`.as('kind'),
        'qr.itemId',
        'qr.imageId',
        sql<string>`${BLOCKED_ANSWER}`.as('answer'),
        sql<string>`'inconclusive'`.as('verdict'),
        'qr.createdAt as settledAt',
        sql<number>`0`.as('xp'),
        sql<number>`0`.as('gold'),
        'qr.createdAt',
        sql<boolean>`false`.as('close'),
        sql<boolean>`false`.as('high'),
        sql<boolean>`false`.as('smite'),
        sql<boolean>`false`.as('shielded'),
        'q.prompt',
        sql<string | null>`NULL::text`.as('itemPrompt'),
        'q.options',
        sql<string | null>`NULL::text`.as('resolved'),
        'img.url as imageKey',
        answeredImageServable(eb as never, skillChecks).as('servable'),
        sql<boolean>`true`.as('report'),
        'qr.reason as reportReason',
        sql<boolean>`false`.as('withModerators'),
      ])
      .where('qr.playerId', '=', userId)
      .where('qr.itemId', '<', 0)
      .where('qr.createdAt', '>=', careerStart);

    // Graded when given, so never pending.
    const practice = db
      .selectFrom('KnightsApprenticeAnswer as a')
      .leftJoin('KnightsReferenceImage as r', 'r.id', 'a.referenceId')
      .leftJoin('KnightsYesNoReference as y', 'y.id', 'a.yesNoReferenceId')
      .innerJoin('KnightsQuestion as q', (join) =>
        join.on(sql<SqlBool>`q."key" = ${answerQuestionKey}`)
      )
      .leftJoin('Image as img', (join) => join.on(answerImageJoin))
      .leftJoin('Post as p', 'p.id', 'img.postId')
      .select((eb) => [
        sql<string>`'practice'`.as('kind'),
        'a.id as itemId',
        answerImageId.as('imageId'),
        'a.answer',
        sql<string>`CASE WHEN a.correct THEN 'correct' ELSE 'failed' END`.as('verdict'),
        'a.createdAt as settledAt',
        'a.xp',
        sql<number>`0`.as('gold'),
        'a.createdAt',
        sql<boolean>`false`.as('close'),
        sql<boolean>`false`.as('high'),
        sql<boolean>`false`.as('smite'),
        sql<boolean>`false`.as('shielded'),
        'q.prompt',
        ownPairPrompt.as('itemPrompt'),
        sql<
          typeof YES_NO_OPTIONS
        >`CASE WHEN q."key" = ${KNIGHTS_NSFW_LEVEL_QUESTION} THEN q."options" ELSE ${JSON.stringify(
          YES_NO_OPTIONS
        )}::jsonb END`.as('options'),
        'a.correctAnswer as resolved',
        'img.url as imageKey',
        answeredImageServable(eb as never, skillChecks).as('servable'),
        sql<boolean>`false`.as('report'),
        sql<string | null>`NULL::text`.as('reportReason'),
        sql<boolean>`false`.as('withModerators'),
      ])
      .where('a.playerId', '=', userId)
      .where('a.createdAt', '>=', careerStart);

    let query = db.selectFrom(votes.unionAll(practice).unionAll(checkReports).as('j')).selectAll();
    if (filter !== 'all') query = query.where(filterClause(filter));

    return query
      .orderBy('j.createdAt', 'desc')
      .orderBy('j.kind', 'desc')
      .orderBy('j.itemId', 'desc')
      .limit(pageSize + 1)
      .offset((Math.max(1, page) - 1) * pageSize)
      .execute();
  };
  const rows =
    (await failClosed(db, 'judgments', () => read('checked'), null)) ?? (await read('hidden'));

  return {
    hasMore: rows.length > pageSize,
    judgments: rows.slice(0, pageSize).map((r) => {
      const options = r.options as { value: string; label: string }[];
      const labelOf = (value: string) => options.find((o) => o.value === value)?.label ?? value;
      const graded = r.settledAt ? statusOf(r.verdict) : 'pending';
      const status =
        !r.report || graded === 'correct' || graded === 'wrong'
          ? graded
          : r.withModerators
          ? 'under-review'
          : 'reported';
      return {
        itemId: r.itemId,
        kind: r.kind as Judgment['kind'],
        imageId: r.servable ? r.imageId : null,
        imageKey: r.servable && r.imageKey ? r.imageKey : null,
        // A yes/no question carries its own words; the question row only holds the generic ones.
        prompt: r.itemPrompt ?? r.prompt,
        answerLabel: r.report
          ? BLOCK_REASONS.find((reason) => reason.value === r.reportReason)?.label ?? 'Other'
          : labelOf(r.answer),
        report: Boolean(r.report),
        verdictLabel:
          !r.report && (status === 'wrong' || r.close || r.high) && r.resolved
            ? labelOf(r.resolved)
            : null,
        close: r.close,
        high: r.high,
        smite: r.smite,
        shielded: r.shielded,
        status,
        xp: r.xp,
        gold: r.gold,
        at: r.createdAt,
      };
    }),
  };
}
