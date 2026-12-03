import { describe, expect, it } from 'vitest';
import { describeInputShape, safeInputShape } from '~/server/logging/log-scrub';

describe('safeInputShape', () => {
  it('never throws: a throwing getter yields a marker instead', () => {
    const hostile = {};
    Object.defineProperty(hostile, 'prompt', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(() => describeInputShape(hostile)).toThrow();
    expect(safeInputShape(hostile)).toBe('unavailable');
  });

  it('never throws: a Proxy whose ownKeys trap throws yields a marker', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('boom');
        },
      }
    );
    expect(safeInputShape(hostile)).toBe('unavailable');
  });
});
