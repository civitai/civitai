import client, { type Counter, type Gauge, type Registry } from 'prom-client';

// Loaded by /api/metrics, so nothing here may import the search services.
export const SEARCH_REFUSALS = 'semantic_search_refusal_log_total';
export const SEARCH_REFUSAL_LOG_OFF = 'semantic_search_refusal_log_off';
export const SEARCH_REFUSAL_OUTCOMES = ['attempted', 'written', 'failed', 'switched_off'] as const;
export type SearchRefusalOutcome = (typeof SEARCH_REFUSAL_OUTCOMES)[number];

/**
 * Seeds every outcome at 0. `attempted` is counted before anything can drop the row, so an alert
 * can tell a log that stopped from one with nothing to write.
 */
export function ensureRegisterSearchRefusalLogMetrics(reg: Registry = client.register) {
  let refusals = reg.getSingleMetric(SEARCH_REFUSALS) as Counter<string> | undefined;
  if (!refusals) {
    refusals = new client.Counter({
      name: SEARCH_REFUSALS,
      help: 'Refused searches by what became of their audit row',
      labelNames: ['outcome'],
      registers: [reg],
    });
    for (const outcome of SEARCH_REFUSAL_OUTCOMES) refusals.inc({ outcome }, 0);
  }
  const off =
    (reg.getSingleMetric(SEARCH_REFUSAL_LOG_OFF) as Gauge<string> | undefined) ??
    new client.Gauge({
      name: SEARCH_REFUSAL_LOG_OFF,
      help: '1 while the switch that stops refused searches being logged is on',
      registers: [reg],
    });
  return { refusals, off };
}

export function countSearchRefusal(outcome: SearchRefusalOutcome, rows = 1) {
  ensureRegisterSearchRefusalLogMetrics().refusals.inc({ outcome }, rows);
}

export function setSearchRefusalLogOff(off: boolean) {
  ensureRegisterSearchRefusalLogMetrics().off.set(off ? 1 : 0);
}
