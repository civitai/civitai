import type { GenerationRequestResult, RequestOwner } from './generation-request';
import { orchestratorSignInFailure } from './moderator-orchestrator';
import {
  getUserWorkflowWithLegs,
  hasBlobId,
  type GeneratedMedia,
  type ManagerFetch,
} from './user-workflows.service';
import { civitaiUserIdOf, getBlobViews, originalsToAsk, type BlobView } from './manager-blobs';
import { getOutputHistory } from './generation-output-history';
import { getRefundState } from './workflow-refund';
import { usersByIds } from './users.service';
import { parseWorkflowId } from './workflow-id';
import { nameWorkflowResources } from './workflow-resources.service';

/**
 * One generation request by its workflow id, read once.
 *
 * The owner comes from the id, and the workflow through that owner's own listing
 * (`getUserWorkflowWithLegs`) — never the by-id GET, which would answer for any id alone — made through
 * `fetchManager`, which the page binds to the signed-in moderator. The reader keeps every output that
 * does not serve itself as withheld, without its url. A withheld output's original comes separately,
 * from the manager blob route, which never answers one for a moderation-blocked or CSAM-reviewed blob —
 * and is never asked for a prohibited block (`originalsToAsk`).
 */
export async function getGenerationRequest(
  workflowId: string,
  fetchManager: ManagerFetch
): Promise<GenerationRequestResult> {
  const parsed = parseWorkflowId(workflowId);
  if (!parsed) return { kind: 'invalid' };
  const { ownerId } = parsed;

  let found;
  try {
    found = await getUserWorkflowWithLegs(ownerId, workflowId, fetchManager);
  } catch (e) {
    const signIn = orchestratorSignInFailure(e);
    if (signIn?.signInRequired) return { kind: 'signInRequired', ownerId };
    // The orchestrator was never asked: say what failed instead.
    if (signIn) return { kind: 'unavailable', ownerId, error: signIn.error };
    console.error('[generation-request] read failed', e);
    return {
      kind: 'unavailable',
      ownerId,
      error:
        e instanceof Error && e.name === 'TimeoutError'
          ? 'The orchestrator did not answer in time.'
          : 'The orchestrator could not be reached, or refused the read.',
    };
  }
  if (!found) return { kind: 'notFound', ownerId };
  const { legs } = found;

  const [[workflow], owner, originals, refund] = await Promise.all([
    nameWorkflowResources([found.workflow]),
    getOwner(ownerId),
    // With the app's credential: the manager blob route is the service's, not the moderator's.
    // Served outputs too: their rating can be corrected, and the actions need the blob's record.
    getBlobViews([
      ...originalsToAsk(found.workflow.withheld),
      ...servedBlobIds(found.workflow.media),
    ]).then(nameRaters),
    // Ledger reads by the debits' ids; the ids themselves never reach the page.
    legs
      ? getRefundState(legs)
      : ({
          kind: 'unknown',
          error: "The orchestrator's answer carried no charges.",
        } as const),
  ]);
  const history = await getOutputHistory(ownerId, workflowId, originals);
  return { kind: 'found', workflow, owner, ownerId, originals, history, refund };
}

const servedBlobIds = (media: GeneratedMedia[]) => media.filter(hasBlobId).map((m) => m.id);

/** Puts a username to each `ratedBy` that is a Civitai user; any other caller is shown as recorded. */
async function nameRaters(views: Record<string, BlobView>): Promise<Record<string, BlobView>> {
  const ids = Object.values(views)
    .map((v) => (v.ratedBy ? civitaiUserIdOf(v.ratedBy.id) : null))
    .filter((id): id is number => id !== null);
  if (!ids.length) return views;
  const users = await usersByIds(ids);
  return Object.fromEntries(
    Object.entries(views).map(([blobId, v]) => [
      blobId,
      v.ratedBy
        ? {
            ...v,
            ratedBy: {
              ...v.ratedBy,
              username: users.get(civitaiUserIdOf(v.ratedBy.id) ?? NaN)?.username ?? null,
            },
          }
        : v,
    ])
  );
}

async function getOwner(id: number): Promise<RequestOwner | null> {
  const user = (await usersByIds([id])).get(id);
  return user ? { id, ...user, muted: !!user.muted } : null;
}
