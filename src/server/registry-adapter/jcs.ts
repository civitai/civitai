/**
 * RFC 8785 JSON Canonicalization Scheme (JCS): the bytes a signature covers (`signing.ts`).
 *
 *   - Object members sorted by their names' UTF-16 code units ({@link compareCodeUnits}), at
 *     every depth; array order kept.
 *   - Numbers in ECMAScript's `Number::toString` form, which is what `JSON.stringify` writes for a
 *     finite number (`-0` is `0`); a non-finite number cannot be canonicalized and throws.
 *   - Strings escaped minimally, as `JSON.stringify` escapes them (`\"`, `\\`, `\b \t \n \f \r`,
 *     other controls as lower-case `\u00xx`, nothing else), once a lone surrogate, which has no
 *     UTF-8 form, has been refused.
 *   - An object member whose value is `undefined` is left out, as `JSON.stringify` leaves it out
 *     of the text a binding sends, so a signature covers what a consumer receives. Anything JSON
 *     cannot hold anywhere else (`undefined` in an array or at the top, a function, a symbol, a
 *     bigint, an object that is not a plain object or array) throws rather than guess a form.
 *
 * Unlike `sortedKeyJson` (`release.ts`), which names a value for a hash inside this adapter and
 * whose output must not move, this is the cross-implementation form: a verifier in another
 * language rebuilds the same bytes from the JSON it received.
 */
import { compareCodeUnits } from '~/server/registry-adapter/release';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function canonicalString(s: string): string {
  if (LONE_SURROGATE.test(s)) throw new TypeError('JCS: a string holds a lone surrogate');
  return JSON.stringify(s);
}

function write(value: unknown, where: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`JCS: ${where} is not a finite number`);
      return JSON.stringify(value);
    case 'string':
      return canonicalString(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((v, i) => write(v, `${where}[${i}]`)).join(',')}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError(`JCS: ${where} is not a plain object`);
      }
      const members = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => compareCodeUnits(a, b))
        .map(([k, v]) => `${canonicalString(k)}:${write(v, `${where}.${k}`)}`);
      return `{${members.join(',')}}`;
    }
    default:
      throw new TypeError(`JCS: ${where} is a ${typeof value}, which JSON cannot hold`);
  }
}

/** The RFC 8785 canonical JSON text of `value`; throws on a value it has no form for. */
export function canonicalJson(value: unknown): string {
  return write(value, 'value');
}
