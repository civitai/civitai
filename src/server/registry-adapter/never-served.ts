/**
 * The report of a request a binding answered `end` before its caps and its token because this
 * source can never serve it (`neverServed`, `subscription.ts`). Such a request costs no slot and
 * no token, so anyone can send them without limit: each is counted, never logged one by one.
 *
 *   - `registry_adapter_never_served_total{binding}` counts every one. It has no schema label:
 *     the schema is the client's own text, so its values would be unbounded.
 *   - At most one log line per binding per {@link NEVER_SERVED_LOG_WINDOW_MS}, naming the schema
 *     of the request that opened the window and how many were held back since the last line.
 */
import type { Registry } from 'prom-client';
import { Counter } from 'prom-client';
import { createKeyedLogThrottle } from '~/server/utils/keyed-log-throttle';

export type NeverServedBinding = 'http' | 'grpc';

/** The longest schema a line carries; a request's schema is the client's own text. */
export const NEVER_SERVED_SCHEMA_MAX = 256;

/** At most one line per binding in this window. */
export const NEVER_SERVED_LOG_WINDOW_MS = 60_000;

/**
 * One line: the binding, the schema, and how many requests were held back since the binding's
 * last line, and nothing about the caller (no token has been verified yet). The schema is cut to
 * {@link NEVER_SERVED_SCHEMA_MAX} and written as a JSON string, so a newline or a control
 * character in it cannot start a forged line.
 */
export function neverServedLine(
  binding: NeverServedBinding,
  schema: string,
  suppressed: number
): string {
  return `subscription end: never served binding=${binding} schema=${JSON.stringify(
    schema.slice(0, NEVER_SERVED_SCHEMA_MAX)
  )} suppressed=${suppressed}`;
}

/** The counter, on `registry`, at zero for both bindings so each series exists from the start. */
export function createNeverServedMetrics(registry: Registry) {
  const neverServed = new Counter({
    name: 'registry_adapter_never_served_total',
    help: 'Subscriptions answered end before the caps and the token, as this source can never serve them, by binding.',
    labelNames: ['binding'] as const,
    registers: [registry],
  });
  neverServed.inc({ binding: 'http' }, 0);
  neverServed.inc({ binding: 'grpc' }, 0);
  return { registry, neverServed };
}

/** The bindings' `onNeverServed`: counts every request, and logs at most one line per window. */
export function reportNeverServed(opts: {
  counter: Counter<'binding'>;
  log: (line: string) => void;
  now?: () => number;
  windowMs?: number;
}): (binding: NeverServedBinding, schema: string) => void {
  const throttle = createKeyedLogThrottle({
    windowMs: opts.windowMs ?? NEVER_SERVED_LOG_WINDOW_MS,
    maxKeys: 2,
  });
  const now = opts.now ?? Date.now;
  return (binding, schema) => {
    opts.counter.inc({ binding });
    const { log, suppressed } = throttle.take(binding, now());
    if (log) opts.log(neverServedLine(binding, schema, suppressed));
  };
}
