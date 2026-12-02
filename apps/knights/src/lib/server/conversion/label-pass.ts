import { sql, type Kysely } from 'kysely';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  ensureChoiceRules,
  ensureYesNoRules,
  hasUnlabelled,
  writeLabelBatch,
  type LabelCursor,
  logSafely,
  type LabelLog,
} from './labels';
import {
  writeVerdictBatch,
  type VerdictCursor,
  type VerdictLabelConfig,
  verdictRuleReady,
} from './verdict-labels';

export type PassLog = LabelLog;

export type LabelPassResult = {
  /** False when the time budget ran out; the next tick resumes from the data. */
  done: boolean;
  labelsWritten: number;
  /** Verdict labels written; included in neither `labelsWritten` nor the vote counts. */
  verdictLabelsWritten: number;
  /** Settled verdicts not labelled because the image gate does not call their image servable. */
  verdictLabelsExcluded: number;
  labelFailures: number;
};

const DEFAULTS = { budgetMs: 30_000, batchSize: 200 };

/** Writes the labels of every graded vote and every given yes/no answer not yet labelled. Writes are keyed on the data (unlabelled votes), so a cut-short or repeated pass loses and duplicates nothing. */
export async function runLabelPass(
  db: Kysely<DB>,
  args: {
    now: Date;
    log?: PassLog;
    budgetMs?: number;
    batchSize?: number;
    verdict?: VerdictLabelConfig;
  }
): Promise<LabelPassResult> {
  try {
    return await labelPass(db, args);
  } catch (error) {
    await logSafely(args.log, {
      type: 'error',
      name: 'knights-label-pass-failed',
      message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    });
    throw error;
  }
}

async function labelPass(
  db: Kysely<DB>,
  {
    now,
    log,
    budgetMs = DEFAULTS.budgetMs,
    batchSize = DEFAULTS.batchSize,
    verdict,
  }: {
    now: Date;
    log?: PassLog;
    budgetMs?: number;
    batchSize?: number;
    verdict?: VerdictLabelConfig;
  }
): Promise<LabelPassResult> {
  const deadline = Date.now() + budgetMs;
  const outOfTime = () => Date.now() >= deadline;
  const totals = {
    labelsWritten: 0,
    verdictLabelsWritten: 0,
    verdictLabelsExcluded: 0,
    labelFailures: 0,
  };

  // Yes/no answers are labelled as given, not when graded; the cursor is their own.
  let done = true;
  for (const kind of ['rating', 'yesno'] as const) {
    if (outOfTime()) {
      done = false;
      continue;
    }
    if (!(await hasUnlabelled(db, kind))) continue;
    await (kind === 'yesno' ? ensureYesNoRules(db) : ensureChoiceRules(db));
    let cursor: LabelCursor | null = null;
    let kindDone = false;
    while (!kindDone && !outOfTime()) {
      const batch = await writeLabelBatch(db, { after: cursor, limit: batchSize, kind, log });
      totals.labelsWritten += batch.written;
      totals.labelFailures += batch.failed;
      cursor = batch.cursor;
      kindDone = batch.scanned < batchSize;
    }
    done &&= kindDone;
  }

  if (verdict?.enabled) {
    if (outOfTime()) done = false;
    else done &&= await verdictPass(db, { verdict, batchSize, outOfTime, log, totals });
  }

  if (totals.labelFailures > 0) {
    await logSafely(log, {
      type: 'error',
      name: 'knights-label-failures',
      message: 'The label store refused or raised on votes; they stay unlabelled and are retried',
      details: { labelFailures: totals.labelFailures, labelsWritten: totals.labelsWritten },
    });
  }
  if (totals.labelsWritten > 0 || totals.verdictLabelsWritten > 0 || totals.labelFailures > 0)
    await logPassSummary(db, log, { now, done, ...totals });
  return { done, ...totals };
}

/**
 * Writes verdict labels up to the cap. A batch that raises is logged and counted as failures; it does not stop the vote
 * labels, and nothing in it is marked, so the next pass tries it again. True when nothing is left to write.
 */
async function verdictPass(
  db: Kysely<DB>,
  {
    verdict,
    batchSize,
    outOfTime,
    log,
    totals,
  }: {
    verdict: VerdictLabelConfig;
    batchSize: number;
    outOfTime: () => boolean;
    log?: PassLog;
    totals: { verdictLabelsWritten: number; verdictLabelsExcluded: number; labelFailures: number };
  }
): Promise<boolean> {
  // The cap counts the verdicts a pass takes, labelled or not.
  let left = verdict.cap ?? Number.POSITIVE_INFINITY;
  try {
    if (!(await verdictRuleReady(db))) {
      await logSafely(log, {
        type: 'error',
        name: 'knights-verdict-rule-not-ready',
        message:
          'The image.rating rule is missing or not the one verdict labels expect; no verdict labels written',
      });
      return false;
    }
    let cursor: VerdictCursor | null = null;
    while (left > 0 && !outOfTime()) {
      const limit = Math.min(batchSize, left);
      const batch = await writeVerdictBatch(db, { after: cursor, limit, log });
      totals.verdictLabelsWritten += batch.written;
      totals.verdictLabelsExcluded += batch.excluded;
      totals.labelFailures += batch.failed;
      left -= batch.scanned;
      cursor = batch.cursor;
      if (batch.scanned < limit) return true;
    }
    return false;
  } catch (error) {
    totals.labelFailures += 1;
    await logSafely(log, {
      type: 'error',
      name: 'knights-verdict-labels-failed',
      message: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    });
    return false;
  }
}

export async function convertedPerDay(
  db: Kysely<DB>,
  now: Date
): Promise<{ day: string; buzz: number; conversions: number }[]> {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  const { rows } = await sql<{ day: string; buzz: number; conversions: number }>`
    SELECT to_char("paidAt"::date, 'YYYY-MM-DD') AS "day",
      sum("buzz")::int AS "buzz", count(*)::int AS "conversions"
    FROM "KnightsGoldConversion"
    WHERE "status" = 'paid' AND "paidAt" >= ${utc(from)}
    GROUP BY 1
    ORDER BY 1
  `.execute(db);
  return rows.map((r) => ({
    day: r.day,
    buzz: Number(r.buzz),
    conversions: Number(r.conversions),
  }));
}

async function logPassSummary(
  db: Kysely<DB>,
  log: PassLog | undefined,
  summary: { now: Date } & Record<string, number | boolean | Date>
) {
  if (!log) return;
  try {
    const { now, ...rest } = summary;
    await log({
      type: 'info',
      name: 'knights-label-pass',
      details: { ...rest, buzzConvertedPerDay: await convertedPerDay(db, now as Date) },
    });
  } catch (error) {
    console.error('knights: could not log the label pass', error);
  }
}
