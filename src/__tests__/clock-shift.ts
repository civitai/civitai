// Loaded only when VITEST_CLOCK_SHIFT_DAYS is set (vitest.config.mts): the nightly clock-shift
// run (lint.yml `only: unit-clock`) runs the unit suite as if it were that many days from now, so a
// test that only passes before a dated constant (a launch, a cutover, an expiry) goes red before the
// date arrives instead of on every branch the day it does.
//
// Date is replaced by a shifted twin rather than faked with vi.useFakeTimers: a fake Date stands
// still, which hangs every deadline loop, and a test's own vi.useRealTimers() would put the real
// clock back. Vitest's fake timers save the Date they find when a test installs them and restore
// that one, so a test that fakes and restores the clock comes back to the shifted Date.
const days = Number(process.env.VITEST_CLOCK_SHIFT_DAYS);
if (!Number.isFinite(days) || days === 0) {
  throw new Error(
    `VITEST_CLOCK_SHIFT_DAYS must be a non-zero number of days, got "${process.env.VITEST_CLOCK_SHIFT_DAYS}"`
  );
}
const offsetMs = days * 86_400_000;
const RealDate = Date;
const shiftedNow = () => RealDate.now() + offsetMs;

globalThis.Date = new Proxy(RealDate, {
  // `new Date()` is now + offset; `new Date(x)` is x, as before.
  construct: (target, args, newTarget) =>
    Reflect.construct(target, args.length ? args : [shiftedNow()], newTarget),
  // `Date()` called as a function returns the current time as a string.
  apply: () => new RealDate(shiftedNow()).toString(),
  get: (target, prop, receiver) =>
    prop === 'now' ? shiftedNow : Reflect.get(target, prop, receiver),
});
