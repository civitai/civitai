import { describe, expect, it } from 'vitest';
import { reasonLabel, requestLabels } from '~/server/prom/feed-go-ssr-prefetch.metrics';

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

describe('requestLabels', () => {
  it('reads the page request kind and the verified-crawler class the app decided', () => {
    expect(requestLabels({ url: '/models/1/x', headers: {} })).toEqual({
      request: 'document',
      bot_class: 'none',
    });
    expect(
      requestLabels({
        url: '/models/1/x',
        headers: { 'x-nextjs-data': '1', 'x-civitai-verified-bot': 'googlebot' },
      })
    ).toEqual({ request: 'next_data', bot_class: 'googlebot' });
    expect(
      requestLabels({
        url: '/_next/data/b/posts/2.json',
        headers: { 'x-civitai-verified-bot': 'bingbot' },
      })
    ).toEqual({ request: 'next_data', bot_class: 'bingbot' });
    // Only the two crawlers the app names are a class; anything else is none.
    expect(
      requestLabels({ url: '/posts/2', headers: { 'x-civitai-verified-bot': 'yandex' } })
    ).toEqual({
      request: 'document',
      bot_class: 'none',
    });
    expect(requestLabels(undefined)).toEqual({ request: 'none', bot_class: 'none' });
  });
});
