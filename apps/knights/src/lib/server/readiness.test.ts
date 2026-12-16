import { afterEach, describe, expect, it, vi } from 'vitest';

const { getSysRedis, sysPing } = vi.hoisted(() => {
  const sysPing = vi.fn(async () => 'PONG');
  return { sysPing, getSysRedis: vi.fn(() => ({ ping: sysPing })) };
});
vi.mock('./redis', () => ({ getSysRedis }));

const { createReadiness, readiness, CSAM_REPORT_LISTING_GATE } = await import('./readiness');

const never = () => new Promise<never>(() => {});

afterEach(() => {
  vi.useRealTimers();
});

describe('createReadiness', () => {
  it('is not ready while the ping fails, and ready once it answers', async () => {
    const ping = vi.fn().mockRejectedValueOnce(new Error('closed')).mockResolvedValue('PONG');
    const r = createReadiness({ ping });
    expect(await r.check()).toBe(false);
    expect(await r.check()).toBe(true);
  });

  it('stays ready after a later ping would fail, without pinging again', async () => {
    const ping = vi.fn().mockResolvedValueOnce('PONG').mockRejectedValue(new Error('closed'));
    const r = createReadiness({ ping });
    expect(await r.check()).toBe(true);
    expect(await r.check()).toBe(true);
    expect(await r.check()).toBe(true);
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it('answers not-ready when a ping hangs past the timeout, and the next check sends a new ping', async () => {
    vi.useFakeTimers();
    const ping = vi.fn().mockImplementationOnce(never).mockResolvedValue('PONG');
    const r = createReadiness({ ping, timeoutMs: 100 });

    const first = r.check();
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBe(false);

    expect(await r.check()).toBe(true);
    expect(ping).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight ping between concurrent checks', async () => {
    let answer!: (v: string) => void;
    const ping = vi.fn(() => new Promise<string>((res) => (answer = res)));
    const r = createReadiness({ ping });
    const checks = [r.check(), r.check(), r.check()];
    await Promise.resolve();
    answer('PONG');
    expect(await Promise.all(checks)).toEqual([true, true, true]);
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it('treats a ping that throws synchronously as not ready', async () => {
    const r = createReadiness({
      ping: () => {
        throw new Error('no client');
      },
    });
    expect(await r.check()).toBe(false);
  });
});

describe('createReadiness gates', () => {
  const ping = async () => 'PONG';

  it('is not ready while a named gate has no probe, nor while its probe fails, and ready once it passes', async () => {
    const r = createReadiness({ ping, gates: ['listing'] });
    expect(await r.check()).toBe(false);
    const probe = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(true);
    r.provide('listing', probe);
    expect(await r.check()).toBe(false);
    expect(await r.check()).toBe(false);
    expect(await r.check()).toBe(true);
  });

  it('latches a passed gate: a later failure is never probed', async () => {
    const r = createReadiness({ ping, gates: ['listing'] });
    const probe = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    r.provide('listing', probe);
    expect(await r.check()).toBe(true);
    expect(await r.check()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('is not ready while the ping fails even when every gate passes', async () => {
    const r = createReadiness({
      ping: () => Promise.reject(new Error('closed')),
      gates: ['listing'],
    });
    r.provide('listing', async () => true);
    expect(await r.check()).toBe(false);
  });

  it('answers not-ready when a gate hangs past its timeout, and probes again next check', async () => {
    vi.useFakeTimers();
    const r = createReadiness({ ping, gates: ['listing'], gateTimeoutMs: 100 });
    const probe = vi.fn().mockImplementationOnce(never).mockResolvedValue(true);
    r.provide('listing', probe);
    const first = r.check();
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBe(false);
    expect(await r.check()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('refuses a probe for a gate it was not created with', () => {
    expect(() => createReadiness({ ping }).provide('listing', async () => true)).toThrow();
  });
});

describe('readiness', () => {
  it('builds the system client itself, and stays not ready until the server init provides the listing gate', async () => {
    expect(getSysRedis).not.toHaveBeenCalled();
    expect(await readiness.check()).toBe(false);
    expect(getSysRedis).toHaveBeenCalled();
    readiness.provide(CSAM_REPORT_LISTING_GATE, async () => true);
    expect(await readiness.check()).toBe(true);
    expect(sysPing).toHaveBeenCalledTimes(1);
  });
});
