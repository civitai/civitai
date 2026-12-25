import { describe, expect, it } from 'vitest';
import type { ProcessDefinition } from '@civitai/moderation/process-definition';
import { addBusinessDays, windowOpensAt } from '../case-clocks';

const at = (from: string, days: number) => addBusinessDays(new Date(from), days).toISOString();
const window = {
  id: 'restore-window',
  label: 'Waiting period',
  startsOn: 'receipt',
  businessDays: 14,
  opensAfter: 10,
} as ProcessDefinition['clocks'][number];
const opens = (from: string) => windowOpensAt(window, new Date(from))?.toISOString();

describe('addBusinessDays', () => {
  it('skips a weekend', () => {
    expect(at('2026-11-20T12:00:00Z', 1)).toBe('2026-11-23T12:00:00.000Z');
  });

  it('stays on its business day across a clock change', () => {
    // Thursday 23:30 PST plus two days is Monday 23:30 PDT.
    expect(at('2027-03-12T07:30:00Z', 2)).toBe('2027-03-16T06:30:00.000Z');
  });

  it('counts from the Pacific date: early Saturday UTC is still Friday', () => {
    expect(at('2026-11-21T02:00:00Z', 1)).toBe('2026-11-24T02:00:00.000Z');
  });

  it.each([
    ['Christmas', '2026-12-24T18:00:00Z', '2026-12-28T18:00:00.000Z'],
    ['New Year', '2026-12-31T18:00:00Z', '2027-01-04T18:00:00.000Z'],
    ['Martin Luther King Jr. Day', '2027-01-15T18:00:00Z', '2027-01-19T18:00:00.000Z'],
    ['Presidents Day', '2027-02-12T18:00:00Z', '2027-02-16T18:00:00.000Z'],
    ['July 4th on a Sunday, observed Monday', '2027-07-02T18:00:00Z', '2027-07-06T18:00:00.000Z'],
    [
      'January 1st on a Saturday, observed Friday',
      '2027-12-30T18:00:00Z',
      '2028-01-03T18:00:00.000Z',
    ],
  ])('skips %s', (_name, from, to) => {
    expect(at(from, 1)).toBe(to);
  });
});

describe('windowOpensAt', () => {
  it('opens at midnight Pacific on business day 11, in standard and in daylight time', () => {
    expect(opens('2026-12-01T20:00:00Z')).toBe('2026-12-16T08:00:00.000Z');
    expect(opens('2027-06-01T20:00:00Z')).toBe('2027-06-16T07:00:00.000Z');
  });
});
