import type { Prisma } from '@prisma/client';
import {
  clearOtherSharedHtmlSinkHolds,
  placeSharedHtmlSinkHold,
  PublishRequestHeldError,
} from '~/server/services/blocks/publish-request-holds.service';
import {
  appRendersSharedContent,
  findHtmlSinks,
  SHARED_HTML_SINK_HOLD_CLEAR_REASON,
  sharedHtmlSinkHoldReason,
  type HtmlSinkFinding,
  type SinkCheckBundle,
} from '~/server/services/blocks/shared-html-sink-check';

/**
 * The SHARED-CONTENT HTML SINK CHECK, the review half: the hold it places and the approve gate.
 * What it finds and why: `shared-html-sink-check.ts`.
 *
 *   - SUBMIT (a bundle upload, `submitVersion`) and GIT PUSH (`recordPendingFromPush`), once the
 *     request exists, fire-and-forget: for an app that declares shared storage,
 *     {@link syncSharedHtmlSinkHold}, while this request is still pending, clears the open
 *     sink-check holds of the app's other requests, then places one on this request when its
 *     source has a finding. A check that finishes after its request was superseded does nothing.
 *     The moderator sees it in the holds panel, with what was found and where, and Approve is
 *     refused by the ordinary review-hold check until it is overridden with a written reason.
 *   - APPROVE: {@link assertSharedHtmlSinksHeldAtApprove} runs the check again on the bytes the
 *     approve ships, before the hold check. A finding with no sink-check hold on this request that
 *     is open or a moderator decided (the submit-time write failed, the request predates the
 *     check, or another request's check cleared it) places it now, and the hold
 *     check then refuses it as placed after the review loaded. A check that cannot run refuses the
 *     approve: this is the gate GATE-2 in `shared-content-safety.ts` rests on, so it fails closed.
 *
 * One override reason passes it, the same one that passes every other open hold.
 */

type RawClient = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;
export type SinkCheckDb = {
  $transaction<T>(fn: (tx: RawClient) => Promise<T>): Promise<T>;
};

export type SinkCheckSource = SinkCheckBundle & {
  files: Iterable<{ path: string; content: Buffer }>;
};

export type SinkCheckInput = {
  publishRequestId: string;
  manifest: unknown;
  /**
   * The version's scanned files (path and bytes) and whether the platform builds the bundle, which
   * decides the skip list (`sinkCheckSourcePaths`). Read only when the check applies.
   */
  readSourceFiles: () => Promise<SinkCheckSource>;
};

/** The version's findings, or `null` when its manifest declares no shared storage. */
export async function sharedHtmlSinkFindings(
  manifest: unknown,
  readSourceFiles: SinkCheckInput['readSourceFiles']
): Promise<HtmlSinkFinding[] | null> {
  if (!appRendersSharedContent(manifest)) return null;
  const { built, files } = await readSourceFiles();
  return findHtmlSinks(
    Array.from(files, ({ path, content }) => ({ path, text: content.toString('utf8') })),
    { built }
  );
}

/**
 * Submit and push: never throws (a failure is logged and answered `failed`), so it can never fail
 * a submission. The approve gate covers a hold this did not place.
 */
export async function syncSharedHtmlSinkHold(
  db: SinkCheckDb,
  input: SinkCheckInput
): Promise<'placed' | 'exists' | 'cleared' | 'none' | 'stale' | 'failed'> {
  try {
    const findings = await sharedHtmlSinkFindings(input.manifest, input.readSourceFiles);
    // No shared storage: nothing is read or written. An earlier version's open hold stays for a
    // moderator to clear.
    if (findings === null) return 'none';
    return await db.$transaction(async (tx) => {
      const cleared = await clearOtherSharedHtmlSinkHolds(tx, {
        publishRequestId: input.publishRequestId,
        reason: SHARED_HTML_SINK_HOLD_CLEAR_REASON,
      });
      // Superseded (or gone) before its check finished: a newer request's check decides.
      if (cleared === null) return 'stale' as const;
      if (findings?.length) {
        return placeSharedHtmlSinkHold(tx, {
          publishRequestId: input.publishRequestId,
          reason: sharedHtmlSinkHoldReason(findings),
        });
      }
      return cleared > 0 ? ('cleared' as const) : ('none' as const);
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `[shared-html-sink-check] could not sync the hold for ${input.publishRequestId}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return 'failed';
  }
}

/** The approve's refusal when the check could not run, or found sinks and could not place its hold. */
export const SHARED_HTML_SINK_CHECK_FAILED_REFUSAL =
  'The shared-content HTML sink check could not run on this version, so approve is refused. ' +
  'Try again; if it keeps failing, ask an engineer to check the logs.';

/**
 * Approve: refuses (`PublishRequestHeldError`) when the check cannot run or its hold cannot be
 * placed. Otherwise returns what it found; the review-hold check that follows decides.
 */
export async function assertSharedHtmlSinksHeldAtApprove(
  db: SinkCheckDb,
  input: SinkCheckInput
): Promise<{ findings: HtmlSinkFinding[]; hold: 'placed' | 'exists' | null }> {
  let findings: HtmlSinkFinding[] | null;
  try {
    findings = await sharedHtmlSinkFindings(input.manifest, input.readSourceFiles);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[shared-html-sink-check] check failed at approve; refusing', err);
    throw new PublishRequestHeldError(SHARED_HTML_SINK_CHECK_FAILED_REFUSAL, []);
  }
  if (!findings?.length) return { findings: [], hold: null };
  const reason = sharedHtmlSinkHoldReason(findings);
  try {
    const hold = await db.$transaction((tx) =>
      placeSharedHtmlSinkHold(tx, { publishRequestId: input.publishRequestId, reason })
    );
    return { findings, hold };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[shared-html-sink-check] hold write failed at approve; refusing', err);
    throw new PublishRequestHeldError(
      `${reason}. Its review hold could not be placed (${
        err instanceof Error ? err.message : String(err)
      }), so approve is refused. Try again.`,
      []
    );
  }
}
