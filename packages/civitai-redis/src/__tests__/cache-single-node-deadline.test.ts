import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { instrumentCommands } from '../client';
import { getClusterInflight, resetClusterInflight } from '../cluster-inflight';

// A single-node cache client (REDIS_CLUSTER off) runs with disableOfflineQueue and waits for its
// connection in instrumentCommands, bounded by the command deadline.
describe('single-node cache client while Redis is unreachable', () => {
  beforeEach(() => {
    resetClusterInflight();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetClusterInflight();
  });

  // Records the outcome as soon as it settles, so a reverted fix fails on an assertion
  // ("pending") instead of a test timeout.
  const track = (p: Promise<unknown>) => {
    const state: { outcome: unknown } = { outcome: 'pending' };
    p.then(
      (value) => (state.outcome = { value }),
      (error: Error) => (state.outcome = { error: error.message })
    );
    return state;
  };

  it('rejects a command that never settles once the deadline passes', async () => {
    const client = { sendCommand: () => new Promise(() => undefined) };
    instrumentCommands(client, 'cluster', { deadlineMs: 1000, slowCommandMs: 0 });

    const result = track(client.sendCommand());
    await vi.advanceTimersByTimeAsync(1000);

    expect(result.outcome).toEqual({
      error: expect.stringMatching(/timed out after 1000ms/),
    });
    expect(getClusterInflight()).toBe(0);
  });

  it('refuses a command unsent when the connection is not ready in time', async () => {
    const sendCommand = vi.fn(async () => 'OK');
    const client = { isReady: false, sendCommand };
    instrumentCommands(client, 'cluster', { deadlineMs: 5000, readyWaitMs: 500, slowCommandMs: 0 });

    const result = track(client.sendCommand());
    await vi.advanceTimersByTimeAsync(500);
    expect(result.outcome).toEqual({
      error: expect.stringMatching(/not connected after 500ms/),
    });

    // Reconnecting later must not replay the abandoned command.
    client.isReady = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it('sends a command once the connection becomes ready within the wait', async () => {
    const client = { isReady: false, sendCommand: async () => 'OK' };
    instrumentCommands(client, 'cluster', { deadlineMs: 5000, readyWaitMs: 500, slowCommandMs: 0 });

    const result = track(client.sendCommand());
    await vi.advanceTimersByTimeAsync(100);
    client.isReady = true;
    await vi.advanceTimersByTimeAsync(20);

    expect(result.outcome).toEqual({ value: 'OK' });
  });
});
