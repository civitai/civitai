import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { ImportRefusedError, importIssuePath } from './backlog-import';
import { CaseDecideRefusedError, CaseValidityRefusedError } from './case-decide';
import { CaseStepRefusedError } from './case-state';
import { CaseTargetRefusedError } from './case-target-removal';
import { CaseVerdictRefusedError } from './case-verdict';
import { caseDataBlocked, casesStoreMessage } from './cases.service';

/**
 * Runs `fn` only while case data may be read and written. Otherwise returns why not: the PII lockdown
 * is open, or the case tables can't be reached. A refusal (`ImportRefusedError`) is not a store
 * failure: it is rethrown for the caller to answer.
 */
export async function withCaseData<T>(
  fn: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  try {
    const blocked = await caseDataBlocked();
    if (blocked) return { ok: false, message: blocked };
    return { ok: true, value: await fn() };
  } catch (e) {
    if (e instanceof ImportRefusedError) throw e;
    return { ok: false, message: casesStoreMessage(e) };
  }
}

/** The failure an action returns for an error thrown by the case services. */
export function caseActionFailure(scope: string, e: unknown) {
  if (e instanceof ImportRefusedError) return fail(409, { scope, error: e.message });
  if (
    e instanceof CaseDecideRefusedError ||
    e instanceof CaseValidityRefusedError ||
    e instanceof CaseVerdictRefusedError ||
    e instanceof CaseTargetRefusedError ||
    e instanceof CaseStepRefusedError
  )
    return fail(e.status, { scope, error: e.message });
  if (e instanceof z.ZodError) {
    const issue = e.issues[0];
    if (!issue) return fail(400, { scope, error: 'Invalid file.' });
    const where = importIssuePath(issue.path);
    return fail(400, { scope, error: where ? `${where}: ${issue.message}` : issue.message });
  }
  return fail(503, { scope, error: casesStoreMessage(e) });
}
