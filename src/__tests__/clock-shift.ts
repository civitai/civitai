// Loaded only when VITEST_CLOCK_SHIFT_DAYS is set (vitest.config.mts): the nightly clock-shift
// run (lint.yml `only: unit-clock`) runs the unit suite as if it were that many days from now, so a
// test that only passes before a dated constant (a launch, a cutover, an expiry) goes red before the
// date arrives instead of on every branch the day it does.
//
// Date is replaced by a shifted twin rather than faked with vi.useFakeTimers: a fake Date stands
// still, which hangs every deadline loop, and a test's own vi.useRealTimers() would put the real
// clock back. Vitest's fake timers save the Date they find when a test installs them and restore
// that one, so a test that fakes and restores the clock comes back to the shifted Date.
//
// Installed once per process: a worker runs many test files and this file runs before each, so
// the real Date is kept under a global key and a second install would otherwise shift it again.
export {};

const INSTALLED = Symbol.for('civitai.clockShift.realDate');
const g = globalThis as typeof globalThis & { [INSTALLED]?: DateConstructor };

if (!g[INSTALLED]) {
  const days = Number(process.env.VITEST_CLOCK_SHIFT_DAYS);
  if (!Number.isFinite(days) || days === 0) {
    throw new Error(
      `VITEST_CLOCK_SHIFT_DAYS must be a non-zero number of days, got "${process.env.VITEST_CLOCK_SHIFT_DAYS}"`
    );
  }
  const offsetMs = days * 86_400_000;
  const RealDate = Date;
  // Bound once, so a test that spies on Date.now (which replaces the shifted `now` below, an own
  // property) never makes the shifted clock call itself.
  const realNow = RealDate.now.bind(RealDate);
  const shiftedNow = () => realNow() + offsetMs;

  // `new Date()` is now + offset, `new Date(x)` is x as before, and `Date()` called without `new`
  // returns the shifted time as a string. Every Date is still a RealDate instance (`instanceof
  // Date` holds) and UTC, parse and the prototype come from RealDate.
  function ShiftedDate(this: unknown, ...args: unknown[]) {
    if (!new.target) return new RealDate(shiftedNow()).toString();
    return Reflect.construct(RealDate, args.length ? args : [shiftedNow()], new.target);
  }
  Object.setPrototypeOf(ShiftedDate, RealDate);
  ShiftedDate.prototype = RealDate.prototype;
  Object.defineProperty(ShiftedDate, 'name', { value: 'Date' });
  Object.defineProperty(ShiftedDate, 'now', {
    value: function now() {
      return shiftedNow();
    },
    writable: true,
    configurable: true,
  });

  // The epoch clock read off `performance` (timeOrigin + now()) moves with it.
  const timeOrigin = performance.timeOrigin + offsetMs;
  Object.defineProperty(performance, 'timeOrigin', { get: () => timeOrigin, configurable: true });

  g[INSTALLED] = RealDate;
  globalThis.Date = ShiftedDate as unknown as DateConstructor;
}
