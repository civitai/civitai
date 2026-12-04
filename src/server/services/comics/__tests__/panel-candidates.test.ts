import { describe, expect, it } from 'vitest';
import { NsfwLevel } from '~/server/common/enums';
import { planCandidateSlots, stricterLevel } from '~/server/services/comics/panel-candidates';

const out = (id: string, extra: { blockedReason?: string; url?: string | null } = {}) => ({
  id,
  url: `https://orchestrator.example/${id}`,
  ...extra,
});

describe('planCandidateSlots', () => {
  it('locks an output that now carries a block, keeping the stored key beside the lock', () => {
    const plans = planCandidateSlots(
      [out('a', { blockedReason: 'minor' })],
      [{ key: 'old-a', nsfwLevel: NsfwLevel.PG, outputId: 'a' }],
      [NsfwLevel.PG]
    );
    expect(plans).toEqual([
      {
        kind: 'locked',
        entry: {
          requiresUnlock: true,
          blockedReason: 'minor',
          nsfwLevel: NsfwLevel.PG,
          outputId: 'a',
          key: 'old-a',
        },
      },
    ]);
  });

  it('reuses a stored key from the entry with the same output id, whatever the order', () => {
    const plans = planCandidateSlots(
      [out('b'), out('a')],
      [
        { key: 'key-a', nsfwLevel: 1, outputId: 'a' },
        { key: 'key-b', nsfwLevel: 1, outputId: 'b' },
      ],
      [1, 1]
    );
    expect(plans.map((p) => p.kind === 'reuse' && p.entry.key)).toEqual(['key-b', 'key-a']);
  });

  it('downloads an output no stored entry names', () => {
    const plans = planCandidateSlots([out('c')], [{ key: 'key-a', outputId: 'a' }], [1]);
    expect(plans).toEqual([{ kind: 'download', outputId: 'c', nsfwLevel: 1 }]);
  });

  it('reuses older entries by position when the batch matches and nothing is blocked', () => {
    const plans = planCandidateSlots([out('a'), out('b')], ['key-0', { key: 'key-1' }], [1, 1]);
    expect(plans.map((p) => p.kind === 'reuse' && p.entry)).toEqual([
      { key: 'key-0', nsfwLevel: 1, outputId: 'a' },
      { key: 'key-1', nsfwLevel: 1, outputId: 'b' },
    ]);
  });

  it('keeps clean older slots selectable when another output in the batch is blocked', () => {
    const plans = planCandidateSlots(
      [out('a'), out('b', { blockedReason: 'canUpgrade' })],
      ['key-0', 'key-1'],
      [1, 1]
    );
    expect(plans[0]).toEqual({
      kind: 'reuse',
      entry: { key: 'key-0', nsfwLevel: 1, outputId: 'a' },
    });
    expect(plans[1].kind === 'locked' && plans[1].entry).toEqual({
      requiresUnlock: true,
      blockedReason: 'canUpgrade',
      nsfwLevel: 1,
      outputId: 'b',
    });
  });

  const storedFrom = (plans: ReturnType<typeof planCandidateSlots>) =>
    plans.flatMap((p) => (p.kind === 'locked' || p.kind === 'reuse' ? [p.entry] : []));

  it('downloads fresh on the next run after a blocked output locked an older key', () => {
    const first = planCandidateSlots([out('a', { blockedReason: 'canUpgrade' })], ['key-0'], [1]);
    expect(first[0].kind === 'locked' && first[0].entry.key).toBeUndefined();
    const second = planCandidateSlots([out('a')], storedFrom(first), [1]);
    expect(second.map((p) => p.kind)).toEqual(['download']);
  });

  it('downloads fresh on the next run after a length mismatch locked an older key', () => {
    const first = planCandidateSlots([out('a'), out('b')], ['key-0'], [1, 1]);
    expect(first[0].kind === 'locked' && first[0].entry.key).toBeUndefined();
    const second = planCandidateSlots([out('a'), out('b')], storedFrom(first), [1, 1]);
    expect(second.map((p) => p.kind)).toEqual(['download', 'download']);
  });

  it('locks an older keyed entry as unmatched when the batch length differs', () => {
    const plans = planCandidateSlots([out('a'), out('b')], ['key-0'], [1, 1]);
    expect(plans.map((p) => p.kind)).toEqual(['locked', 'download']);
    expect(plans[0].kind === 'locked' && plans[0].entry).toEqual({
      requiresUnlock: true,
      blockedReason: 'canUpgrade',
      unmatched: true,
      nsfwLevel: 1,
      outputId: 'a',
    });
  });

  it('gives a reused key the stricter of the stored and fresh level', () => {
    const [up] = planCandidateSlots([out('a')], [{ key: 'k', nsfwLevel: 1, outputId: 'a' }], [4]);
    const [down] = planCandidateSlots([out('a')], [{ key: 'k', nsfwLevel: 4, outputId: 'a' }], [1]);
    expect(up.kind === 'reuse' && up.entry.nsfwLevel).toBe(4);
    expect(down.kind === 'reuse' && down.entry.nsfwLevel).toBe(4);
  });

  it('brings back the kept key of a locked entry with the same output id once unblocked', () => {
    const [plan] = planCandidateSlots(
      [out('a')],
      [{ requiresUnlock: true, blockedReason: 'canUpgrade', key: 'kept', outputId: 'a' }],
      [1]
    );
    expect(plan).toEqual({ kind: 'reuse', entry: { key: 'kept', nsfwLevel: 1, outputId: 'a' } });
  });

  it('does not bring back the kept key of an older locked entry', () => {
    const [plan] = planCandidateSlots(
      [out('a')],
      [{ requiresUnlock: true, blockedReason: 'canUpgrade', key: 'kept' }],
      [1]
    );
    expect(plan.kind).toBe('download');
  });

  it('reports an output with no url as missing', () => {
    expect(planCandidateSlots([out('a', { url: null })], [], [null])[0].kind).toBe('missing');
  });

  it('reuses a key matched by id when its output has no url', () => {
    const [plan] = planCandidateSlots(
      [out('a', { url: null })],
      [{ key: 'key-a', nsfwLevel: 4, outputId: 'a' }],
      [null]
    );
    expect(plan).toEqual({ kind: 'reuse', entry: { key: 'key-a', nsfwLevel: 4, outputId: 'a' } });
  });

  it('keeps a locked slot and its stricter level when there is nothing new for it', () => {
    const stored = [
      { requiresUnlock: true, blockedReason: 'canUpgrade', nsfwLevel: 8, outputId: 'a' },
    ];
    const [missing] = planCandidateSlots([out('a', { url: null })], stored, [1]);
    const [download] = planCandidateSlots([out('a')], stored, [1]);
    const kept = { requiresUnlock: true, blockedReason: 'canUpgrade', nsfwLevel: 8, outputId: 'a' };
    expect(missing).toMatchObject({ kind: 'missing', previous: kept });
    expect(download).toMatchObject({ kind: 'download', nsfwLevel: 8, previous: kept });
  });
});

describe('stricterLevel', () => {
  it.each([
    [undefined, undefined, undefined],
    [undefined, 4, 4],
    [4, null, 4],
    [1, 8, 8],
    [8, 1, 8],
  ])('stored %s and fresh %s give %s', (stored, fresh, expected) => {
    expect(stricterLevel(stored, fresh)).toBe(expected);
  });
});
