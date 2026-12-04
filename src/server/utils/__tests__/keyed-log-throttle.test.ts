import { describe, expect, it } from 'vitest';
import { createKeyedLogThrottle } from '~/server/utils/keyed-log-throttle';

describe('createKeyedLogThrottle', () => {
  it('one line per key per window, reporting the lines held back before it', () => {
    const t = createKeyedLogThrottle({ windowMs: 1000, maxKeys: 10 });
    expect(t.take('a', 5_000)).toEqual({ log: true, suppressed: 0 });
    expect(t.due('a', 5_999)).toBe(false);
    expect(t.take('a', 5_400)).toEqual({ log: false, suppressed: 0 });
    expect(t.take('a', 5_999)).toEqual({ log: false, suppressed: 0 });
    // Another key has its own window.
    expect(t.take('b', 5_500)).toEqual({ log: true, suppressed: 0 });
    expect(t.due('a', 6_000)).toBe(true);
    expect(t.take('a', 6_000)).toEqual({ log: true, suppressed: 2 });
  });

  it('due never takes the slot', () => {
    const t = createKeyedLogThrottle({ windowMs: 1000, maxKeys: 10 });
    expect(t.due('k', 0)).toBe(true);
    expect(t.due('k', 0)).toBe(true);
    expect(t.take('k', 0)).toEqual({ log: true, suppressed: 0 });
  });

  it('past maxKeys keys the table is forgotten; reset forgets it too', () => {
    const t = createKeyedLogThrottle({ windowMs: 1000, maxKeys: 2 });
    t.take('x', 0);
    t.take('y', 0);
    // A third key clears the table, so x's next line is written inside its window.
    expect(t.take('z', 10)).toEqual({ log: true, suppressed: 0 });
    expect(t.take('x', 20)).toEqual({ log: true, suppressed: 0 });
    t.reset();
    expect(t.take('x', 30)).toEqual({ log: true, suppressed: 0 });
  });
});
