import { logToAxiom } from '../axiom';
import { filingAlert } from './case-alert';
import { createIntakeRateLimit } from './intake-rate-limit';

export type CaseAlertTestResult = { at: string } & (
  | { sent: true }
  /** The mail client's codes only: its message can name an address. */
  | { sent: false; code: string; responseCode: number | null }
);

const limit = createIntakeRateLimit({ limit: 3, windowMs: 3_600_000 });

/**
 * Sends one fixed test alert over the filing alerts' route, Legal's copy included. It takes no input and
 * touches no case. `sent` means the relay accepted it; only a reader can confirm it arrived.
 */
export async function caseAlertTest(): Promise<CaseAlertTestResult> {
  limit('case-alert-test');
  const at = new Date().toISOString();
  const result = await filingAlert(
    'TEST: takedown alert, please ignore',
    'This is a test of the takedown alert email. No case needs attention.',
    { copyLegal: true }
  ).then(
    (): CaseAlertTestResult => ({ at, sent: true }),
    (e: { name?: string; code?: string; responseCode?: number }): CaseAlertTestResult => ({
      at,
      sent: false,
      code: e?.code ?? e?.name ?? 'Error',
      responseCode: e?.responseCode ?? null,
    })
  );
  void logToAxiom({ name: 'case-alert-test', payload: result });
  return result;
}
