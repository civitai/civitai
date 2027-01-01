import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import { serverSchema } from '~/env/server-schema';

/**
 * BOT_CACHE_ORIGIN_TTL_S: how long the bot HTML origin cache keeps a stored render. Parsed by the
 * real schema field (`serverSchema.shape`), since `src/env/server.ts` throws on any invalid field
 * and a mistyped TTL must never take the app boot down. Literal values throughout.
 */
const field = serverSchema.shape.BOT_CACHE_ORIGIN_TTL_S;

describe('BOT_CACHE_ORIGIN_TTL_S', () => {
  it('is 300 when unset or empty', () => {
    expect(field.parse(undefined)).toBe(300);
    expect(field.parse('')).toBe(300);
    expect(field.parse('   ')).toBe(300);
  });

  it.each([
    ['60', 60],
    ['300', 300],
    [' 1800 ', 1800],
    ['3600', 3600],
  ])('passes a valid value through: %j -> %i', (raw, expected) => {
    expect(field.parse(raw)).toBe(expected);
  });

  it.each([
    ['59', 60],
    ['1', 60],
    ['0', 60],
    ['-5', 60],
  ])('clamps below the minimum up to 60: %j -> %i', (raw, expected) => {
    expect(field.parse(raw)).toBe(expected);
  });

  it.each([
    ['3601', 3600],
    ['21600', 3600],
    ['86400', 3600],
    ['999999999', 3600],
  ])('clamps above the maximum down to 3600: %j -> %i', (raw, expected) => {
    expect(field.parse(raw)).toBe(expected);
  });

  it.each([
    ['1800.9', 1800],
    ['1e3', 1000],
    ['12.5', 60],
    ['0x10', 60],
  ])('a number in another spelling is truncated and clamped: %j -> %i', (raw, expected) => {
    expect(field.parse(raw)).toBe(expected);
  });

  it.each(['abc', '5m', 'NaN', 'Infinity', '300s'])(
    'garbage %j gives 300, without throwing',
    (raw) => {
      expect(() => field.parse(raw)).not.toThrow();
      expect(field.parse(raw)).toBe(300);
    }
  );

  it('a whole-object parse without the key resolves it to 300', () => {
    // A key absent from the object, not an explicit `undefined`: zod may treat the two apart.
    const shape = z.object({ BOT_CACHE_ORIGIN_TTL_S: field });
    expect(shape.parse({})).toEqual({ BOT_CACHE_ORIGIN_TTL_S: 300 });
    expect(shape.parse({ BOT_CACHE_ORIGIN_TTL_S: '1200' })).toEqual({
      BOT_CACHE_ORIGIN_TTL_S: 1200,
    });
  });
});
