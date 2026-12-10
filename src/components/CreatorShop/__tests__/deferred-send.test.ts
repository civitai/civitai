import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferredSend } from '~/components/CreatorShop/Review/deferred-send';

const DELAY = 5000;

describe('createDeferredSend', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends only once the delay has passed', () => {
    const send = vi.fn();
    const verdicts = createDeferredSend(send, DELAY);
    verdicts.schedule('approve');
    vi.advanceTimersByTime(DELAY - 1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledExactlyOnceWith('approve');
  });

  it('never sends a verdict that was undone', () => {
    const send = vi.fn();
    const verdicts = createDeferredSend(send, DELAY);
    verdicts.schedule('reject');
    expect(verdicts.cancel()).toBe('reject');
    vi.advanceTimersByTime(DELAY * 2);
    expect(send).not.toHaveBeenCalled();
    expect(verdicts.pending).toBeNull();
  });

  it('sends the held verdict at once when the next one is given', () => {
    const send = vi.fn();
    const verdicts = createDeferredSend(send, DELAY);
    verdicts.schedule('first');
    verdicts.schedule('second');
    expect(send).toHaveBeenCalledExactlyOnceWith('first');
    expect(verdicts.pending).toBe('second');
    vi.advanceTimersByTime(DELAY);
    expect(send).toHaveBeenLastCalledWith('second');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('flushes immediately, and only once', () => {
    const send = vi.fn();
    const verdicts = createDeferredSend(send, DELAY);
    verdicts.schedule('approve');
    verdicts.flush();
    vi.advanceTimersByTime(DELAY);
    expect(send).toHaveBeenCalledOnce();
  });
});
