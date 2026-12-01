import { VectorReadError } from '@civitai/shared/vector-read';
import { env } from '~/env/server';
import { Tracker } from '~/server/clickhouse/tracker';
import { dbWrite } from '~/server/db/client';
import { gateKept, parseExcludedTagIds } from '~/server/services/curation-gate';
import { AUTO_FEATURE_SURFACE, buildInsertSql } from '~/server/services/curation-exclusion.service';
import { judgeCandidates, loadSelectorConfig } from '~/server/services/curation-selector';
import { readCurationVectors } from '~/server/services/curation-vectors';

/** `model` on its audit rows in collectionAiReviewEvents, and `policy` on the rows it writes. */
export const SELECTOR_MODEL = 'mod-v3-head';

type Decision = 'keep' | 'preempt' | 'gateFailed' | 'noVector';

export type SelectorDeps = {
  gateKept: typeof gateKept;
  readVectors: typeof readCurationVectors;
  writeExclusions: (imageIds: number[]) => Promise<{ imageId: number }[]>;
  audit: (rows: { imageId: number; decision: Decision; applied: boolean }[]) => Promise<void>;
  config: { head?: string; policy?: string; excludedTagIds?: string };
};

const siteDeps = (collectionId: number, userId: number): SelectorDeps => ({
  gateKept,
  readVectors: readCurationVectors,
  writeExclusions: (ids) =>
    dbWrite.$queryRaw(buildInsertSql(AUTO_FEATURE_SURFACE, SELECTOR_MODEL, ids)),
  audit: async (rows) => {
    if (!rows.length) return;
    // Counts only: the decision, never the head's score.
    await new Tracker().collectionAiReviewMany(
      rows.map((r) => ({
        collectionId,
        collectionItemId: 0,
        entityId: r.imageId,
        userId,
        model: SELECTOR_MODEL,
        decision: r.decision,
        appliedAction: r.applied && r.decision !== 'keep' ? 'exclude' : 'none',
        violations: [],
        escalations: [],
        reason: '',
        applied: r.applied,
        promptTokens: 0,
        completionTokens: 0,
        nsfwLevel: 0,
        minorUncertain: -1,
        depictsMinor: -1,
        isPhotorealistic: -1,
        suggestiveStyling: -1,
        sexualContent: -1,
      }))
    );
  },
  config: {
    head: env.CURATION_HEAD_JSON,
    policy: env.CURATION_PREEMPT_POLICY,
    excludedTagIds: env.CURATION_EXCLUDED_TAG_IDS,
  },
});

export type SelectorResult<T> =
  | { status: 'off'; candidates: T[] }
  | { status: 'skip'; reason: 'unconfigured' | 'vector-read-failed'; candidates: T[] }
  | {
      status: 'ran';
      candidates: T[];
      gateFailed: number;
      noVector: number;
      preempted: number;
      written: number;
    };

/**
 * The selector, inside the auto-feature run before picking. `flag` is the run's one read of the
 * exclusion flag:
 * - false (the kill): does nothing.
 * - null (unreadable): the gate only. Gate-failed candidates are dropped; no Qdrant read, no head,
 *   no new rows, so existing exclusions are all that pre-empts.
 * - true: gate, then vectors and the head. Gate-failed and no-vector candidates are dropped from
 *   this run's picks without a row; head pre-empts are dropped and recorded in CurationExclusion.
 * Dry run: every decision is audited with applied = 0, and the candidates come back unchanged
 * with nothing written. `skip` means the caller must not pick from this run.
 */
export async function runSelector<T extends { imageId: number }>(
  candidates: T[],
  flag: boolean | null,
  {
    dryRun,
    collectionId,
    userId,
    deps = siteDeps(collectionId, userId),
  }: { dryRun: boolean; collectionId: number; userId: number; deps?: SelectorDeps }
): Promise<SelectorResult<T>> {
  if (flag === false) return { status: 'off', candidates };
  if (!deps.config.excludedTagIds) return { status: 'skip', reason: 'unconfigured', candidates };
  const selector = flag === null ? null : loadSelectorConfig(deps.config);
  if (flag === true && !selector) return { status: 'skip', reason: 'unconfigured', candidates };

  const ids = candidates.map((c) => c.imageId);
  const kept = await deps.gateKept(ids, parseExcludedTagIds(deps.config.excludedTagIds));

  let judged: { keep: number[]; gateFailed: number[]; noVector: number[]; preempt: number[] };
  if (!selector) {
    judged = {
      keep: ids.filter((id) => kept.has(id)),
      gateFailed: ids.filter((id) => !kept.has(id)),
      noVector: [],
      preempt: [],
    };
  } else {
    let vectors: Map<number, number[]>;
    try {
      vectors = await deps.readVectors(ids.filter((id) => kept.has(id)));
    } catch (e) {
      if (e instanceof VectorReadError)
        return { status: 'skip', reason: 'vector-read-failed', candidates };
      throw e;
    }
    judged = judgeCandidates({ ids, gateKept: kept, vectors, ...selector });
  }

  const applied = !dryRun;
  await deps.audit(
    (['keep', 'preempt', 'gateFailed', 'noVector'] as const).flatMap((decision) =>
      judged[decision].map((imageId) => ({ imageId, decision, applied }))
    )
  );

  const counts = {
    gateFailed: judged.gateFailed.length,
    noVector: judged.noVector.length,
    preempted: judged.preempt.length,
  };
  if (dryRun) return { status: 'ran', candidates, ...counts, written: 0 };

  const written = judged.preempt.length ? (await deps.writeExclusions(judged.preempt)).length : 0;
  const keep = new Set(judged.keep);
  return {
    status: 'ran',
    candidates: candidates.filter((c) => keep.has(c.imageId)),
    ...counts,
    written,
  };
}
