import { describe, expect, it } from 'vitest';
import { reasonLabel } from '~/server/prom/feed-go-ssr-prefetch.metrics';

describe('reasonLabel', () => {
  it("carries feed-go's reason on a hand-back only, and only when it reads as one", () => {
    expect(reasonLabel('fallback', 'input-hubId')).toBe('input-hubId');
    expect(reasonLabel('fallback', 'ssr-serve-off')).toBe('ssr-serve-off');
    expect(reasonLabel('fallback', undefined)).toBe('other');
    expect(reasonLabel('fallback', '')).toBe('other');
    expect(reasonLabel('fallback', 'Bad Reason')).toBe('other');
    expect(reasonLabel('fallback', 'a'.repeat(65))).toBe('other');
    expect(reasonLabel('served', 'input-hubId')).toBe('none');
    expect(reasonLabel('timeout', undefined)).toBe('none');
  });
});
