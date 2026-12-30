import { describe, expect, it } from 'vitest';
import { parseThresholdOverrides } from '../text-scan-thresholds';

describe('parseThresholdOverrides', () => {
  it('reads a valid setting', () => {
    const value = { TrackLyrics: { Alpha: 0.5 } };
    expect(parseThresholdOverrides(value)).toEqual(value);
  });

  it.each([
    ['a string', '{"TrackLyrics":{"Alpha":0.5}}'],
    ['a list', []],
    ['null', null],
    ['a bare number', { TrackLyrics: 0.5 }],
    ['a text threshold', { TrackLyrics: { Alpha: '0.5' } }],
    // a percentage would unblock every score
    ['a percentage', { TrackLyrics: { Alpha: 50 } }],
    // an adapter that reads the per-label results would still act on a dropped label
    ['another entity type', { TrackLyrics: { Alpha: 0.5 }, Model: { Alpha: 0.5 } }],
    ['one bad entry beside a good one', { TrackLyrics: { Alpha: 0.5, Beta: -1 } }],
  ])('rejects %s', (_name, value) => {
    expect(parseThresholdOverrides(value)).toBeNull();
  });
});
