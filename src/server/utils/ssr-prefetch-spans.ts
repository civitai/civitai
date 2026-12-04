import { trace, type Attributes } from '@opentelemetry/api';
import { withSpan } from '~/server/utils/otel-helpers';

/**
 * Trace spans for the work a page's getServerSideProps does: one span per server-side helper
 * prefetch, named `ssr.prefetch <procedure path>` (e.g. `ssr.prefetch model.getById`), and the same
 * name for the service functions a page calls directly (`ssr.prefetch getDefaultModelVersion`).
 * Without them the time those calls take shows up as an unnamed gap in the page-data span.
 *
 * Spans go through `withSpan`, so they follow the app's sampling exactly as every other `withSpan`
 * call does. Attributes (the input shape among them) are only built for a span that is recording.
 */

/** The server-side helper methods that run a procedure. The rest (`queryOptions`, `getData`, …) only build options or read the cache. */
const PREFETCH_UTILS: ReadonlySet<string> = new Set([
  'fetch',
  'fetchInfinite',
  'prefetch',
  'prefetchInfinite',
]);

export const SSR_PREFETCH_SPAN_PREFIX = 'ssr.prefetch ';

const SHAPE_KEY = /^[A-Za-z_$][\w$]{0,47}$/;
const SHAPE_MAX_KEYS = 16;

/**
 * A bounded label for an input's shape: the names of its defined top-level keys, sorted and
 * comma-joined, never a value. `none` for no input, `array`, or the `typeof` of a primitive;
 * `empty` for an object without defined keys. Key names that are not plain identifiers are left
 * out, and at most 16 names are listed (`,…` marks the cut). Never throws.
 */
export function ssrInputShape(input: unknown): string {
  try {
    if (input === undefined || input === null) return 'none';
    if (Array.isArray(input)) return 'array';
    if (typeof input !== 'object') return typeof input;
    const keys: string[] = [];
    for (const key of Object.keys(input)) {
      if ((input as Record<string, unknown>)[key] !== undefined && SHAPE_KEY.test(key)) {
        keys.push(key);
      }
    }
    if (keys.length === 0) return 'empty';
    keys.sort();
    return keys.length > SHAPE_MAX_KEYS
      ? `${keys.slice(0, SHAPE_MAX_KEYS).join(',')},…`
      : keys.join(',');
  } catch {
    return 'unknown';
  }
}

/**
 * `withSpan(name, fn)` with `attributes` set on the span once it is open, and only when it is
 * recording, so an unsampled request builds no attributes. Uses withSpan's two-argument form only.
 */
function withRecordedSpan<T>(name: string, attributes: () => Attributes, fn: () => T): T {
  return withSpan(name, () => {
    try {
      const span = trace.getActiveSpan();
      if (span?.isRecording()) span.setAttributes(attributes());
    } catch {
      // Telemetry must never fail the work it describes.
    }
    return fn();
  });
}

/**
 * Run one server-side helper call of `procedure` (`model.getById`) inside its span. `via` names a
 * route other than the helper's own method (the feed-go SSR prefetch).
 */
export function withSsrPrefetchSpan<T>(
  procedure: string,
  util: string,
  input: unknown,
  fn: () => T,
  via?: string
): T {
  return withRecordedSpan(
    SSR_PREFETCH_SPAN_PREFIX + procedure,
    () => ({
      'ssr.prefetch.kind': 'trpc',
      'ssr.prefetch.procedure': procedure,
      'ssr.prefetch.util': util,
      ...(via ? { 'ssr.prefetch.via': via } : {}),
      'ssr.prefetch.input_shape': ssrInputShape(input),
    }),
    fn
  );
}

/** A service function a page's getServerSideProps calls directly, outside the helpers. */
export function withSsrServiceSpan<T>(fnName: string, fn: () => T): T {
  return withRecordedSpan(
    SSR_PREFETCH_SPAN_PREFIX + fnName,
    () => ({ 'ssr.prefetch.kind': 'service', 'ssr.prefetch.function': fnName }),
    fn
  );
}

function tracedNode(node: object, path: string): unknown {
  return new Proxy(node, {
    get(target, key) {
      const child = Reflect.get(target, key);
      if (typeof key !== 'string' || typeof child !== 'function') return child;
      return tracedNode(child, `${path}.${key}`);
    },
    apply(target, thisArg, args) {
      const dot = path.lastIndexOf('.');
      const util = path.slice(dot + 1);
      if (dot < 0 || !PREFETCH_UTILS.has(util)) {
        return Reflect.apply(target as (...a: unknown[]) => unknown, thisArg, args);
      }
      return withSsrPrefetchSpan(path.slice(0, dot), util, args[0], () =>
        Reflect.apply(target as (...a: unknown[]) => unknown, thisArg, args)
      );
    },
  });
}

/**
 * The server-side helpers (`createServerSideHelpers`) with a span around every `fetch`,
 * `fetchInfinite`, `prefetch` and `prefetchInfinite` call. Every other member behaves as before:
 * the same call reaches the helpers with the same arguments, and its result is passed through.
 * `queryClient` is an object and is returned as is; `dehydrate` is a one-segment path, which is
 * never a prefetch, so its call passes straight through.
 */
export function traceSsrHelpers<T extends object>(helpers: T): T {
  return new Proxy(helpers, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof key !== 'string' || typeof value !== 'function') return value;
      return tracedNode(value, key);
    },
  });
}
