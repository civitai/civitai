import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The nightly clock-shift run (VITEST_CLOCK_SHIFT_DAYS) is only worth its green if the shift is
// really in place in the worker. This canary turns it red when the setup file is not wired, the
// variable does not reach the worker, or the shim stops moving Date. In every other unit run the
// expected offset is zero, so it also proves no shift leaks into an ordinary run.
const days = Number(process.env.VITEST_CLOCK_SHIFT_DAYS || 0);
const expectedOffsetMs = days * 86_400_000;
// Covers the gap between writing the file and reading the clock, and coarse mtime resolution.
const toleranceMs = 5_000;

// The kernel stamps a new file's mtime from the real wall clock, which the shim cannot reach.
function kernelNow() {
  const dir = mkdtempSync(join(tmpdir(), 'clock-shift-'));
  try {
    const file = join(dir, 'now');
    writeFileSync(file, '');
    return statSync(file).mtimeMs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function expectShifted(observedMs: number) {
  expect(Math.abs(observedMs - kernelNow() - expectedOffsetMs)).toBeLessThan(toleranceMs);
}

describe(`the unit clock is ${days} days ahead of the real one`, () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('in Date.now(), new Date() and performance', () => {
    expectShifted(Date.now());
    expectShifted(new Date().getTime());
    expectShifted(performance.timeOrigin + performance.now());
  });

  it('after a test fakes the timers and puts them back', () => {
    vi.useFakeTimers();
    expectShifted(Date.now());
    vi.useRealTimers();
    expectShifted(Date.now());
  });

  it('after a spy on Date.now is restored', () => {
    const spy = vi.spyOn(Date, 'now');
    expectShifted(Date.now());
    spy.mockRestore();
    expectShifted(Date.now());
  });
});

describe('the clock-shift exemptions in vitest.config.mts', () => {
  it('each name a test file that exists', () => {
    const config = readFileSync(join(process.cwd(), 'vitest.config.mts'), 'utf8');
    const block = config.match(/const clockShiftExempt = [\s\S]*?\n {2}: \[\];/)?.[0];
    expect(block, 'clockShiftExempt block not found').toBeDefined();
    const paths = [...block!.matchAll(/'([^']+\.test\.ts)'/g)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => !existsSync(join(process.cwd(), p)))).toEqual([]);
  });
});
