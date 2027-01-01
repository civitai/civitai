/**
 * `decode`: the reply decoder rejected the bytes it was given. `connection`: the socket failed or
 * closed. `unknown`: anything else, counted separately so the classification can be checked
 * against what production actually emits.
 */
export type RedisClientErrorKind = 'decode' | 'connection' | 'unknown';

export type RedisClientErrorLabels = { client: string; node: string; kind: RedisClientErrorKind };

/**
 * The messages of @redis/client's own connection errors (ConnectionTimeoutError,
 * SocketTimeoutError, SocketClosedUnexpectedlyError, ClientClosedError, ClientOfflineError,
 * DisconnectsClientError), matched by message rather than `instanceof` so this module does not
 * load the error classes from 'redis', which many suites mock wholesale. The classifier test
 * checks each against the real class.
 */
const CONNECTION_ERROR_MESSAGES = [
  'Connection timeout',
  'Socket timeout ',
  'Socket closed unexpectedly',
  'The client is closed',
  'The client is offline',
  'Disconnects client',
];

/**
 * The two decoder failures @redis/client 6.3.0 produces are plain Errors: an unrecognised type
 * byte (RESP/decoder.js, "Unknown RESP type") and a string too long for Buffer#toString
 * (`code: 'ERR_STRING_TOO_LONG'`, thrown by Node). Socket errors carry `syscall`.
 */
export function classifyRedisClientError(err: unknown): RedisClientErrorKind {
  if (!(err instanceof Error)) return 'unknown';
  const code = (err as { code?: unknown }).code;
  if (code === 'ERR_STRING_TOO_LONG' || err.message.startsWith('Unknown RESP type'))
    return 'decode';
  if (typeof (err as { syscall?: unknown }).syscall === 'string') return 'connection';
  if (CONNECTION_ERROR_MESSAGES.some((m) => err.message.startsWith(m))) return 'connection';
  // ReconnectStrategyError: the reconnect strategy gave up; it carries the socket error.
  if ('socketError' in err) return 'connection';
  return 'unknown';
}

/** At most one log line per client and kind per this many ms; the counter is not limited. */
export const REDIS_CLIENT_ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * Build the per-client recorder: counts every error and logs at most one line per kind per
 * interval. The line carries only the first line of the message and the node address, never the
 * error object or its cause.
 *
 * It never throws. It runs synchronously inside node-redis's socket `data` handler (via the
 * client's `error` event), so a throw from a metric or the injected logger would escape into
 * the socket and take the process down.
 */
export function createRedisClientErrorRecorder(ctx: {
  client: string;
  log: (msg: string) => void;
  /** Resolved per event: the app publishes its metrics after this package loads. */
  counter: () => { inc: (labels: RedisClientErrorLabels) => void } | undefined;
  now?: () => number;
}) {
  const now = ctx.now ?? Date.now;
  const lastLoggedAt = new Map<RedisClientErrorKind, number>();
  const suppressed = new Map<RedisClientErrorKind, number>();

  return (err: unknown, node: string): void => {
    try {
      const kind = classifyRedisClientError(err);
      try {
        ctx.counter()?.inc({ client: ctx.client, node, kind });
      } catch {
        // A lost sample must not cost the log line below.
      }
      const t = now();
      const last = lastLoggedAt.get(kind);
      if (last !== undefined && t - last < REDIS_CLIENT_ERROR_LOG_INTERVAL_MS) {
        suppressed.set(kind, (suppressed.get(kind) ?? 0) + 1);
        return;
      }
      lastLoggedAt.set(kind, t);
      const skipped = suppressed.get(kind) ?? 0;
      suppressed.set(kind, 0);
      ctx.log(
        `Redis client error [client=${ctx.client}, node=${node}, kind=${kind}${
          skipped ? `, suppressed=${skipped}` : ''
        }]: ${firstLine(err)}`
      );
    } catch {
      // See the doc comment: nothing may escape this listener.
    }
  };
}

function firstLine(err: unknown): string {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return message.split('\n', 1)[0];
}
