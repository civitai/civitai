import type { CaseActInput } from '@civitai/moderation';
import { canAccess, resolvePermissions } from '../access';
import { namedModerator } from '../mod-actions/moderator';
import { CaseDecideRefusedError, decideCase, reopenCase } from './case-decide';
import { CaseStepRefusedError } from './case-state';
import { readTargetLive } from './case-target-live';
import { caseDataBlocked, casesStoreMessage } from './cases.service';

type CaseActAnswer =
  | { ok: true; result: { ref: string; action: CaseActInput['action'] } & Record<string, unknown> }
  | { ok: false; status: 403 | 404 | 409 | 503; message: string };

/**
 * The /cases page's decide and reopen actions, for the moderator the main app names. That moderator
 * must be able to open /cases and hold `cases.act`, as on the page.
 */
export async function serveCaseAct(input: CaseActInput): Promise<CaseActAnswer> {
  const named = await namedModerator(input.userId);
  if (!named.ok) return { ok: false, status: 403, message: named.message };
  const { moderator } = named;
  if (!canAccess(moderator, '/cases') || !resolvePermissions(moderator)['cases.act'])
    return {
      ok: false,
      status: 403,
      message: 'Deciding or reopening cases needs the cases.act grant on the /cases page.',
    };
  try {
    const blocked = await caseDataBlocked();
    if (blocked) return { ok: false, status: 503, message: blocked };
    const actor = { actorId: input.userId };
    if (input.action === 'decide') {
      await decideCase(input.ref, input, { ...actor, readLive: readTargetLive, via: 'api' });
      return { ok: true, result: { ref: input.ref, action: 'decide', decision: input.decision } };
    }
    const reopened = await reopenCase(input.ref, input.reason, actor);
    return { ok: true, result: { ref: input.ref, action: 'reopen', ...reopened } };
  } catch (e) {
    if (e instanceof CaseDecideRefusedError)
      return { ok: false, status: e.status, message: e.message };
    if (e instanceof CaseStepRefusedError)
      return { ok: false, status: e.status === 400 ? 409 : e.status, message: e.message };
    return { ok: false, status: 503, message: casesStoreMessage(e) };
  }
}
