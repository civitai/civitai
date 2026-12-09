import type { ExclusionOutcome } from '$lib/reaction-exclusion';
import { mayHaveWritten, postJson } from './main-app-post';

/**
 * The `abuse_detection_run.detector` the reaction-abuse service reports under. An `fp` verdict lifts
 * the exclusion only on this detector's findings: "not abuse" on another detector's finding says
 * nothing about the reactions the exclusion was for.
 */
export const REACTION_ABUSE_DETECTOR = 'reaction-abuse';

/**
 * Lift one account's reaction-abuse exclusion, attributed to the moderator who asked. The only caller
 * of the main app's `unexclude`; `liftReactionExclusions` below decides when to call it.
 *
 * `actorUserId` is what puts the moderator's name on the main app's `reactionAbuseUnexclude` row;
 * without it the reversal is filed under the system sentinel.
 */
export async function undoReactionAbuseExclusion(
  userId: number,
  actorModId: number
): Promise<{ ok: true; warning?: string } | { ok: false; error: string; mayHaveLanded: boolean }> {
  const result = await postJson({
    path: '/api/admin/reaction-abuse',
    body: { action: 'unexclude', userIds: [userId], actorUserId: actorModId },
    label: 'Undo exclusion',
    auth: 'webhook',
    timeoutMs: 15_000,
  });
  // A lost response may still have written, so that case is reported as unknown, never as "still
  // active": the control is gone on reload and the moderator would be told the opposite of the truth.
  if (!result.ok) return { ok: false, error: result.error, mayHaveLanded: mayHaveWritten(result) };
  if (result.body.unexcluded !== 1)
    return {
      ok: false,
      error: 'Undo exclusion: the main app did not confirm the write.',
      mayHaveLanded: false,
    };
  if (result.body.auditRecorded !== true)
    return { ok: true, warning: 'The moderation log entry for it was not confirmed.' };
  return { ok: true };
}

/** The most `list` returns in one call (the endpoint's own cap). */
export const REACTION_EXCLUSION_LIST_LIMIT = 5000;

/**
 * Every account excluded from reaction metrics now, newest first, from the main app's `list` action.
 * Read through the main app rather than ClickHouse directly, so this app needs no ClickHouse grant on
 * `metricExcludedUsers`. `truncated` means the cap was hit and an absent id is NOT proof of "not
 * excluded".
 */
export async function listReactionAbuseExclusions(): Promise<
  | { ok: true; userIds: Set<number>; updatedAt: Map<number, Date | null>; truncated: boolean }
  | { ok: false; error: string }
> {
  const result = await postJson({
    path: '/api/admin/reaction-abuse',
    body: { action: 'list', limit: REACTION_EXCLUSION_LIST_LIMIT },
    label: 'Exclusion list',
    auth: 'webhook',
    timeoutMs: 15_000,
  });
  if (!result.ok) return { ok: false, error: result.error };
  const rows = result.body.excluded;
  if (!Array.isArray(rows))
    return { ok: false, error: 'Exclusion list: the main app answered without a list.' };
  const updatedAt = new Map<number, Date | null>();
  for (const r of rows as { userId?: unknown; updatedAt?: unknown }[])
    updatedAt.set(Number(r.userId), parseClickhouseTime(r.updatedAt));
  return {
    ok: true,
    userIds: new Set(updatedAt.keys()),
    updatedAt,
    truncated: rows.length >= REACTION_EXCLUSION_LIST_LIMIT,
  };
}

/** A ClickHouse `DateTime` as JSON gives it (`2026-12-09 22:00:00`, UTC), or `null` if unreadable. */
function parseClickhouseTime(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Which of `userIds` are excluded now. `unchecked` are ids the list could not speak for: it hit its cap
 * and they are not in it, so their absence is not proof of "not excluded". `null` when the list could
 * not be read at all.
 */
export async function getExclusionState(userIds: number[]): Promise<{
  excluded: Set<number>;
  unchecked: number[];
  updatedAt: Map<number, Date | null>;
} | null> {
  const ids = [...new Set(userIds)];
  if (!ids.length) return { excluded: new Set(), unchecked: [], updatedAt: new Map() };
  const list = await listReactionAbuseExclusions();
  if (!list.ok) {
    console.error('[reaction-exclusion] exclusion read failed:', list.error);
    return null;
  }
  const excluded = new Set(ids.filter((id) => list.userIds.has(id)));
  const unchecked = list.truncated ? ids.filter((id) => !excluded.has(id)) : [];
  return { excluded, unchecked, updatedAt: list.updatedAt };
}

/**
 * Lift the exclusion for whichever of `userIds` are excluded now, one request per account so each
 * outcome is reported against its account.
 */
export async function liftReactionExclusions(
  userIds: number[],
  actorModId: number,
  /** An `fp` verdict's evidence time: an exclusion written after it (or of unknown time) came from
   *  later evidence and is left for the explicit "Undo exclusion". Omitted for that explicit undo. */
  notAfter?: Date
): Promise<ExclusionOutcome> {
  const state = await getExclusionState(userIds);
  if (state === null) return { state: 'unknown' };
  if (state.excluded.size === 0 && state.unchecked.length === 0) return { state: 'none' };

  const laterExclusion: number[] = [];
  const toLift = [...state.excluded].filter((id) => {
    if (!notAfter) return true;
    const at = state.updatedAt.get(id);
    if (at && at.getTime() <= notAfter.getTime()) return true;
    laterExclusion.push(id);
    return false;
  });

  const results = await Promise.all(
    toLift.map(async (userId) => ({
      userId,
      result: await undoReactionAbuseExclusion(userId, actorModId),
    }))
  );
  const cleared: number[] = [];
  const failed: { userId: number; error: string }[] = [];
  const uncertain: number[] = [];
  let warning: string | undefined;
  for (const { userId, result } of results) {
    if (result.ok) {
      cleared.push(userId);
      if (result.warning) warning = result.warning;
    } else if (result.mayHaveLanded) uncertain.push(userId);
    else failed.push({ userId, error: result.error });
  }
  return {
    state: 'done',
    cleared,
    failed,
    uncertain,
    unchecked: state.unchecked,
    laterExclusion,
    warning,
  };
}
