import { describe, expect, it } from 'vitest';
import {
  clearPlantAttemptId,
  loadPlantAttemptId,
  plantErrorSettled,
} from '../tree-farm.plant-attempt';

const memoryStore = () => {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
  };
};
const throwingStore = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
  removeItem: () => {
    throw new Error('blocked');
  },
};
const COLOURS = ['blue', 'green', 'yellow'];

describe('plant attempt key', () => {
  it('survives a reload until cleared, so a retry reuses the charge key', () => {
    const store = memoryStore();
    const first = loadPlantAttemptId(1, COLOURS, store);
    expect(first.resumed).toBe(false);
    expect(loadPlantAttemptId(1, COLOURS, store)).toEqual({ ...first, resumed: true });
    clearPlantAttemptId(1, COLOURS, first.attemptId, store);
    expect(loadPlantAttemptId(1, COLOURS, store).attemptId).not.toBe(first.attemptId);
  });

  it("leaves another tab's newer key in place", () => {
    const store = memoryStore();
    const old = loadPlantAttemptId(1, COLOURS, store).attemptId;
    clearPlantAttemptId(1, COLOURS, old, store);
    const newer = loadPlantAttemptId(1, COLOURS, store).attemptId;
    clearPlantAttemptId(1, COLOURS, old, store);
    expect(loadPlantAttemptId(1, COLOURS, store).attemptId).toBe(newer);
  });

  it('is kept per user and colour set', () => {
    const store = memoryStore();
    const first = loadPlantAttemptId(1, COLOURS, store).attemptId;
    expect(loadPlantAttemptId(2, COLOURS, store).attemptId).not.toBe(first);
    expect(loadPlantAttemptId(1, ['yellow'], store).attemptId).not.toBe(first);
  });

  it('still answers a key when storage throws', () => {
    expect(loadPlantAttemptId(1, COLOURS, throwingStore).attemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(() => clearPlantAttemptId(1, COLOURS, 'x', throwingStore)).not.toThrow();
  });
});

// Decision: only a refusal clears the key. Clearing on an unknown outcome lets the next click
// charge a second time while the first charge stands; keep that error code out of this list.
describe('plantErrorSettled: only a BAD_REQUEST settles a plant', () => {
  it.each([
    ['BAD_REQUEST', true],
    ['INTERNAL_SERVER_ERROR', false],
    ['TOO_MANY_REQUESTS', false],
    ['TIMEOUT', false],
    [undefined, false],
  ])('%s -> %s', (code, settled) => {
    expect(plantErrorSettled(code)).toBe(settled);
  });
});
