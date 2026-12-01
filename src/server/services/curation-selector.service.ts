import { VectorReadError } from '@civitai/shared/vector-read';
import { env } from '~/env/server';
import { Tracker } from '~/server/clickhouse/tracker';
import { logToAxiom } from '~/server/logging/client';
import { dbWrite } from '~/server/db/client';
import { gateKept, nonImageIds, parseExcludedTagIds } from '~/server/services/curation-gate';
import {
  AUTO_FEATURE_SURFACE,
  buildInsertSql,
  buildUndoneSql,
} from '~/server/services/curation-exclusion.service';
import { judgeCandidates, loadSelectorConfig } from '~/server/services/curation-selector';
import { readCurationVectors } from '~/server/services/curation-vectors';

/** `model` on its audit rows in collectionAiReviewEvents, and `policy` on the rows it writes. */
export const SELECTOR_MODEL = 'mod-v3-head';

type Decision = 'keep' | 'preempt' | 'gateFailed' | 'noVector' | 'videoExcluded';

export type SelectorDeps = {
  nonImageIds: typeof nonImageIds;
  gateKept: typeof gateKept;
  readVectors: typeof readCurationVectors;
  undoneIds: (imageIds: number[]) => Promise<Set<number>>;
  writeExclusions: (imageIds: number[]) => Promise<{ imageId: number }[]>;
  audit: (rows: { imageId: number; decision: Decision; applied: boolean }[]) => Promise<void>;
  config: { head?: string; policy?: string; excludedTagIds?: string };
};

const siteDeps = (collectionId: number, userId: number): SelectorDeps => ({
  nonImageIds,
  gateKept,
  readVectors: readCurationVectors,
  // The primary, like `withoutExcluded`: an undo made just before a run must count.
  undoneIds: async (ids) => {
    const rows = await dbWrite.$queryRaw<{ imageId: number }[]>(
      buildUndoneSql(AUTO_FEATURE_SURFACE, SELECTOR_MODEL, ids)
    );
    return new Set(rows.map((r) => r.imageId));
  },
  writeExclusions: (ids) =>
    dbWrite.$queryRaw(buildInsertSql(AUTO_FEATURE_SURFACE, SELECTOR_MODEL, ids)),
  audit: async (rows) => {
    if (!rows.length) return;
    // The decision only, never the head's score.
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
  | {
      status: 'skip';
      reason: 'unconfigured' | 'vector-read-failed' | 'error';
      error?: string;
      candidates: T[];
    }
  | {
      status: 'ran';
      candidates: T[];
      videoExcluded: number;
      gateFailed: number;
      noVector: number;
      preempted: number;
      written: number;
    };

/**
 * The selector, inside the auto-feature run before picking. `flag` is the run's one read of the
 * exclusion flag:
 * Whenever it runs (null or true), non-image candidates are audited as `videoExcluded` and, unless
 * dry run, dropped from picks; no CurationExclusion row.
 * - false (the kill): does nothing.
 * - null (unreadable): the gate only. Gate-failed candidates are dropped; no Qdrant read, no head,
 *   no new rows, so existing exclusions are all that pre-empts.
 * - true: gate, then vectors and the head. Gate-failed and no-vector candidates are dropped from
 *   this run's picks without a row; head pre-empts are dropped and recorded in CurationExclusion,
 *   except one a moderator already undid for this policy, which is kept: an undo sticks.
 * Dry run: audits every decision with applied = 0, writes nothing, returns candidates unchanged, and
 * turns any error into a `skip`.
 * A live `skip` means the caller must not pick from this run; a live error is thrown.
 */
export async function runSelector<T extends { imageId: number }>(
  candidates: T[],
  flag: boolean | null,
  opts: { dryRun: boolean; collectionId: number; userId: number; deps?: SelectorDeps }
): Promise<SelectorResult<T>> {
  try {
    return await select(candidates, flag, opts);
  } catch (e) {
    if (!opts.dryRun) throw e;
    // Loud even in shadow: the shadow day is where a bad config or a refused read must show up.
    const error = (e as Error).message;
    logToAxiom({ type: 'error', name: 'curation-selector', message: error });
    return { status: 'skip', reason: 'error', error, candidates };
  }
}

async function select<T extends { imageId: number }>(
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
  // An empty list counts as unset: a live gate never runs without the private tags.
  const excludedTagIds = parseExcludedTagIds(deps.config.excludedTagIds ?? '');
  if (!excludedTagIds.length) return { status: 'skip', reason: 'unconfigured', candidates };
  const selector = flag === null ? null : loadSelectorConfig(deps.config);
  if (flag === true && !selector) return { status: 'skip', reason: 'unconfigured', candidates };

  // Not images: out of auto-feature by decision (see `nonImageIds`), before the image-only gate.
  const video = await deps.nonImageIds(candidates.map((c) => c.imageId));
  const ids = candidates.map((c) => c.imageId).filter((id) => !video.has(id));
  const kept = await deps.gateKept(ids, excludedTagIds);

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
    const undone = judged.preempt.length ? await deps.undoneIds(judged.preempt) : new Set<number>();
    judged = {
      ...judged,
      keep: [...judged.keep, ...judged.preempt.filter((id) => undone.has(id))],
      preempt: judged.preempt.filter((id) => !undone.has(id)),
    };
  }

  // Written before the audit, so an audit row saying applied never outlives a failed write.
  const written =
    !dryRun && judged.preempt.length ? (await deps.writeExclusions(judged.preempt)).length : 0;
  const decisions = { ...judged, videoExcluded: [...video] };
  await deps.audit(
    (['keep', 'preempt', 'gateFailed', 'noVector', 'videoExcluded'] as const).flatMap((decision) =>
      decisions[decision].map((imageId) => ({ imageId, decision, applied: !dryRun }))
    )
  );

  const counts = {
    videoExcluded: video.size,
    gateFailed: judged.gateFailed.length,
    noVector: judged.noVector.length,
    preempted: judged.preempt.length,
  };
  if (dryRun) return { status: 'ran', candidates, ...counts, written };

  const keep = new Set(judged.keep);
  return {
    status: 'ran',
    candidates: candidates.filter((c) => keep.has(c.imageId)),
    ...counts,
    written,
  };
}
