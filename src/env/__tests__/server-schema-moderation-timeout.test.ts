import { describe, expect, it } from 'vitest';
import { serverSchema } from '~/env/server-schema';

// #2734 — bound the EXTERNAL_MODERATION_TIMEOUT_MS knob.
// Before: z.coerce.number().int().positive().catch(5000) — no upper bound, so
// `=1e10` → ~116-day timeout (re-introduces the unbounded park) and tiny values
// abort before moderation can respond (silently skip moderation).
// After:  .int().min(100).max(60000).catch(5000) — any out-of-range/garbage/empty
// value falls back to 5000; valid in-range values pass through.
const field = serverSchema.shape.EXTERNAL_MODERATION_TIMEOUT_MS;

describe('EXTERNAL_MODERATION_TIMEOUT_MS env clamp', () => {
  it('falls back to 5000 for empty/garbage/out-of-range values', () => {
    for (const bad of ['', '0', '-1', '1e10', 'abc', '99', '60001']) {
      expect(field.parse(bad), `expected fallback for ${JSON.stringify(bad)}`).toBe(5000);
    }
  });

  it('falls back to 5000 when undefined (missing)', () => {
    expect(field.parse(undefined)).toBe(5000);
  });

  it('passes through valid in-range values', () => {
    expect(field.parse('8000')).toBe(8000);
    expect(field.parse('100')).toBe(100); // lower bound inclusive
    expect(field.parse('60000')).toBe(60000); // upper bound inclusive
  });
});

describe('external moderation attempt knobs', () => {
  const attempt = serverSchema.shape.EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS;
  const retries = serverSchema.shape.EXTERNAL_MODERATION_RETRIES;

  it('defaults to a 2000 ms attempt and one resend', () => {
    expect(attempt.parse(undefined)).toBe(2000);
    expect(retries.parse(undefined)).toBe(1);
  });

  it('takes 0 resends as the off switch', () => {
    expect(retries.parse('0')).toBe(0);
  });

  it('falls back on out-of-range or garbage values', () => {
    for (const bad of ['99', '60001', 'abc']) expect(attempt.parse(bad)).toBe(2000);
    for (const bad of ['-1', '3', '1.5', 'abc']) expect(retries.parse(bad)).toBe(1);
    expect(retries.parse('2')).toBe(2);
  });
});
