import { describe, expect, it } from 'vitest';
import { resignDelayMs } from './stable-src';

const at = (iso: string) => new Date(iso).getTime();
const signed = (exp: string) =>
  `https://orch.example/v2/consumer/blobs/K.png?sig=abc%2B&exp=${encodeURIComponent(exp)}`;

describe('resignDelayMs', () => {
  const now = at('2026-12-09T12:00:00Z');

  it('re-reads a minute before the earliest signature on the page expires', () => {
    expect(
      resignDelayMs(
        [signed('2026-12-09T13:00:00Z'), null, signed('2026-12-09T12:30:00Z'), undefined],
        now
      )
    ).toBe(29 * 60_000);
  });

  it('never schedules a re-read for an already-expired URL, so a run whose read hands back the same stale URL cannot loop', () => {
    expect(resignDelayMs([signed('2026-12-09T12:00:30Z')], now)).toBeNull();
    expect(resignDelayMs([signed('2026-12-09T11:00:00Z')], now)).toBeNull();
  });

  it('ignores URLs with no readable expiry', () => {
    expect(resignDelayMs(['https://x/a.png', 'not a url', signed('garbage')], now)).toBeNull();
  });
});
