import { describe, expect, it } from 'vitest';
import {
  clearPlantAttemptId,
  loadPlantAttemptId,
  plantErrorSettled,
  savePlantAttemptId,
  showFarmFull,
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
  /** Opens the dialog and sends the plant, as TreeFarmPlantDialog does. */
  const send = (store: ReturnType<typeof memoryStore>, userId = 1, colours = COLOURS) => {
    const attempt = loadPlantAttemptId(userId, colours, store);
    savePlantAttemptId(userId, colours, attempt.attemptId, store);
    return attempt;
  };

  it('is not resumed after a dialog that was opened and closed without sending', () => {
    const store = memoryStore();
    loadPlantAttemptId(1, COLOURS, store);
    expect(loadPlantAttemptId(1, COLOURS, store).resumed).toBe(false);
  });

  it('survives a reload once sent, until cleared, so a retry reuses the charge key', () => {
    const store = memoryStore();
    const first = send(store);
    expect(loadPlantAttemptId(1, COLOURS, store)).toEqual({ ...first, resumed: true });
    clearPlantAttemptId(1, COLOURS, first.attemptId, store);
    expect(loadPlantAttemptId(1, COLOURS, store).resumed).toBe(false);
  });

  // A resume naming other colours than its first try could charge a second leg under one key.
  it('resumes with the colour the first try was sent with, and clears that key', () => {
    const store = memoryStore();
    const first = loadPlantAttemptId(1, COLOURS, store);
    savePlantAttemptId(1, COLOURS, first.attemptId, store, 'yellow');
    expect(loadPlantAttemptId(1, COLOURS, store)).toEqual({
      attemptId: first.attemptId,
      resumed: true,
      accountType: 'yellow',
    });
    clearPlantAttemptId(1, COLOURS, first.attemptId, store);
    expect(loadPlantAttemptId(1, COLOURS, store).resumed).toBe(false);
  });

  it('resumes with the price the first try showed, with or without a colour', () => {
    const store = memoryStore();
    const first = loadPlantAttemptId(1, COLOURS, store);
    savePlantAttemptId(1, COLOURS, first.attemptId, store, undefined, 0);
    expect(loadPlantAttemptId(1, COLOURS, store)).toEqual({
      attemptId: first.attemptId,
      resumed: true,
      expectedPrice: 0,
    });
    savePlantAttemptId(1, COLOURS, first.attemptId, store, 'yellow', 100);
    expect(loadPlantAttemptId(1, COLOURS, store)).toMatchObject({
      accountType: 'yellow',
      expectedPrice: 100,
    });
  });

  it("leaves another tab's newer key in place", () => {
    const store = memoryStore();
    const old = send(store).attemptId;
    clearPlantAttemptId(1, COLOURS, old, store);
    const newer = send(store).attemptId;
    clearPlantAttemptId(1, COLOURS, old, store);
    expect(loadPlantAttemptId(1, COLOURS, store).attemptId).toBe(newer);
  });

  it('is kept per user and colour set', () => {
    const store = memoryStore();
    send(store);
    expect(loadPlantAttemptId(2, COLOURS, store).resumed).toBe(false);
    expect(loadPlantAttemptId(1, ['yellow'], store).resumed).toBe(false);
  });

  it('still answers a key when storage throws', () => {
    expect(loadPlantAttemptId(1, COLOURS, throwingStore).attemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(() => savePlantAttemptId(1, COLOURS, 'x', throwingStore)).not.toThrow();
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

// Whoever removes the resumed check: a resumed plant may hold a charge, and on a full day its
// retry is the only thing that refunds it. Hiding the retry behind "Farm is full" strands it.
describe('a resumed plant keeps its retry on a full farm', () => {
  it('shows the farm full to a new plant and never to a resumed one', () => {
    expect(showFarmFull(true, false)).toBe(true);
    expect(showFarmFull(true, true)).toBe(false);
    expect(showFarmFull(false, false)).toBe(false);
    expect(showFarmFull(undefined, false)).toBe(false);
  });
});
