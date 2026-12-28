import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fromUtcInput, toUtcInput } from '~/components/Cosmetics/cosmetic-window';

// The editor shows and takes the window in UTC. A moderator west of UTC must not shift it on save.
describe('the cosmetic window inputs', () => {
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'America/Denver';
  });
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it('round-trips 2026-12-24T23:30Z without shifting', () => {
    const stored = new Date('2026-12-24T23:30:00Z');
    expect(toUtcInput(stored)).toBe('2026-12-24T23:30');
    expect(fromUtcInput(toUtcInput(stored))).toBe('2026-12-24T23:30:00.000Z');
  });

  it('an empty input clears the bound, and no bound shows empty', () => {
    expect(fromUtcInput('')).toBeNull();
    expect(toUtcInput(null)).toBe('');
  });
});
