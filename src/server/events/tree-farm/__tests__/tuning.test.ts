import { describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getLineSlots, resolveLineSlots } from '~/server/events/tree-farm/tuning';
import { TREE_LINE_SLOTS, TREE_LINE_SLOTS_MAX } from '~/shared/constants/treefarm2026.constants';

describe('the line size row', () => {
  it('takes a whole number in range and falls back on anything else', () => {
    expect(resolveLineSlots(5)).toBe(5);
    expect(resolveLineSlots(TREE_LINE_SLOTS_MAX)).toBe(TREE_LINE_SLOTS_MAX);
    for (const bad of [0, TREE_LINE_SLOTS_MAX + 1, 2.5, '5', null, undefined])
      expect(resolveLineSlots(bad)).toBe(TREE_LINE_SLOTS);
  });

  it('keeps the compiled size when the row cannot be read', async () => {
    dbMock.dbWrite.keyValue.findUnique.mockRejectedValue(new Error('connection refused'));
    await expect(getLineSlots()).resolves.toBe(TREE_LINE_SLOTS);
  });
});
