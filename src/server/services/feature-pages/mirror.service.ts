import {
  markFpRunbookRemoval,
  readFpMirrorFacts,
  readFpRunbookCounts,
  readFpVisibility,
  recordFpPush,
} from '@civitai/db-queries/feature-page-comments';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { logToAxiom } from '~/server/logging/client';
import {
  callSigner,
  isRouteMissing,
  type SignerReply,
  SignerUnavailableError,
  signerErrorCode,
} from '~/server/services/feature-pages.service';
import { fpRowState, isFpRowShown } from '~/server/services/feature-pages/comment-state';
import {
  commentsPageSchema,
  PLATFORM_COMMENTS_PAGE_LIMIT,
  PLATFORM_COMMENTS_READ_PATH,
  PLATFORM_FEATURE_PAGES_APP,
  PLATFORM_MOD_VERDICT_PATH,
  PlatformRefusal,
  type PlatformCommentItem,
} from '~/server/services/feature-pages/platform-wire';
import { sleep } from '~/utils/errorHandling';

const LEASE_DRAIN_MS = 150_000;

const log = (type: 'info' | 'error' | 'warning', message: string, payload: MixedObject) =>
  logToAxiom({ name: 'feature-pages-mirror', type, message, payload });

type StepOutcome =
  | { kind: 'ok' }
  | { kind: 'removed' }
  | { kind: 'erased' }
  | { kind: 'retry'; status: number | 'unreachable' };

async function send(path: string, body: Record<string, unknown>): Promise<StepOutcome> {
  let reply: SignerReply;
  try {
    reply = await callSigner(path, { method: 'POST', body });
  } catch (e) {
    if (e instanceof SignerUnavailableError) return { kind: 'retry', status: 'unreachable' };
    throw e;
  }
  if (reply.status >= 200 && reply.status < 300) return { kind: 'ok' };
  const code = signerErrorCode(reply);
  if (isRouteMissing(reply)) log('error', 'platform route missing', { path, status: reply.status });
  else if (reply.status === 409 && code === PlatformRefusal.Removed) return { kind: 'removed' };
  else if (reply.status === 409 && code === PlatformRefusal.Erased) return { kind: 'erased' };
  return { kind: 'retry', status: reply.status };
}

/** What the frame shows, by the live read's rule. */
export async function isFpCommentShown(commentId: number) {
  const [row] = await readFpVisibility(kyselyWrite, [commentId]);
  return !!row && isFpRowShown(row);
}

async function readVisibleFpUrns() {
  const visible: PlatformCommentItem[] = [];
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({
      app: PLATFORM_FEATURE_PAGES_APP,
      limit: String(PLATFORM_COMMENTS_PAGE_LIMIT),
    });
    if (cursor) query.set('cursor', cursor);
    const reply = await callSigner(PLATFORM_COMMENTS_READ_PATH, { method: 'GET', query });
    const page = commentsPageSchema.safeParse(reply.body);
    if (reply.status !== 200 || !page.success)
      throw new Error(`platform readback failed: ${reply.status}`);
    visible.push(
      ...page.data.items.filter(
        (i) => !i.retracted && !i.removed && (!i.verdict || i.verdict.verdict === 'visible')
      )
    );
    cursor = page.data.next;
  } while (cursor);
  return visible;
}

/**
 * The runbook's last resort for comments the old mirror posted to the platform: once any lease
 * left from the mirror job has run out, records a removal owed on every row, then removes every comment the platform may
 * hold text for (verdict.mod@1 removed), hidden ones included, and reads back. Rows sent but never
 * answered have no urn to aim at: they are reported as remaining. A dry run only counts.
 */
export async function hideAllFpComments({ execute }: { execute: boolean }) {
  let counts = await readFpRunbookCounts(kyselyWrite);
  for (let waited = 0; counts.leased && waited < LEASE_DRAIN_MS; waited += 5_000) {
    await sleep(5_000);
    counts = await readFpRunbookCounts(kyselyWrite);
  }
  if (counts.leased) throw new Error(`${counts.leased} push(es) still leased; run again shortly.`);
  const visible = (await readVisibleFpUrns()).length;
  if (!execute)
    return {
      targets: counts.targets,
      visible,
      removed: 0,
      failed: 0,
      remaining: visible + counts.unreachable,
    };
  const marked = await markFpRunbookRemoval(kyselyWrite);
  const targets = await readFpMirrorFacts(
    kyselyWrite,
    marked.filter((m) => m.reachable).map((m) => m.commentId)
  );
  let removed = 0;
  let failed = 0;
  for (const row of targets) {
    const r = await send(PLATFORM_MOD_VERDICT_PATH, {
      target: { urn: row.urn, digest: row.platformDigest },
      verdict: 'removed',
      at: new Date().toISOString(),
    });
    if (r.kind === 'ok' || r.kind === 'removed' || r.kind === 'erased') {
      removed += 1;
      const state = fpRowState(row);
      // Left as it is: 'erased' is recorded only for an erasure the platform holds.
      if (state !== 'erased')
        await recordFpPush(kyselyWrite, row.commentId, {
          pushedState: state,
          nextPushAt: null,
          pushAttempts: 0,
        });
    } else failed += 1;
  }
  const remaining = (await readVisibleFpUrns()).length + counts.unreachable;
  log(remaining || failed ? 'error' : 'info', 'hide-all', {
    targets: targets.length,
    removed,
    failed,
    unreachable: counts.unreachable,
    remaining,
  });
  return { targets: targets.length, visible, removed, failed, remaining };
}
