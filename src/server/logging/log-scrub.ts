import { browserFromUserAgent } from '~/components/AppBlocks/appFeedbackDiagnostics';

/**
 * Helpers that turn user-supplied request data into a form an error log may carry: the shape of a
 * value without its content, a browser family instead of the full user agent, a URL without its
 * query string or fragment.
 */

const SHAPE_MAX_KEYS = 50;
const SHAPE_MAX_KEY_LENGTH = 64;
const SHAPE_MORE_KEYS = '…';

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'string') return `string(${value.length})`;
  return typeof value;
}

/**
 * The top-level shape of a procedure input, with no value in it: for an object, each key with its
 * value's type (`string(<length>)`, `array(<length>)`, `number`, `boolean`, `object`, `null`, …),
 * as JSON; for anything else, that one description. At most `SHAPE_MAX_KEYS` keys are listed.
 */
/** describeInputShape for a log call: never throws (a hostile getter or Proxy trap yields a marker). */
export function safeInputShape(input: unknown): string | undefined {
  try {
    return describeInputShape(input);
  } catch {
    return 'unavailable';
  }
}

export function describeInputShape(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return describeValue(input);
  }
  const shape: Record<string, string> = {};
  let count = 0;
  for (const key in input) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    if (count === SHAPE_MAX_KEYS) {
      shape[SHAPE_MORE_KEYS] = 'more keys not listed';
      break;
    }
    shape[key.slice(0, SHAPE_MAX_KEY_LENGTH)] = describeValue(
      (input as Record<string, unknown>)[key]
    );
    count++;
  }
  return JSON.stringify(shape);
}

/** `chrome/120`, `firefox/121`, `other`: the browser family and major version only. */
export function coarseBrowser(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;
  const { family, major } = browserFromUserAgent(userAgent);
  return major === undefined ? family : `${family}/${major}`;
}

/** The URL without its query string or fragment. */
export function stripUrlQuery(url: string | undefined): string | undefined {
  if (!url) return url;
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}
