import { describe, expect, it } from 'vitest';
import { applyExclusions, EXCLUSION_LEGS, type Row } from '../minor-sets';

const row = (id: number, y: boolean | null, marks: Record<string, boolean> = {}): Row => ({
  id,
  y,
  owner: id,
  animeLabel: null,
  deleted: false,
  ...Object.fromEntries(EXCLUSION_LEGS.map(([leg]) => [leg, false])),
  ...marks,
});

describe('applyExclusions trace', () => {
  it('shows the leg that drops every positive, with counts by y', () => {
    const rows = [
      row(1, true, { csam_signal: true }),
      row(2, true, { csam_signal: true, owner_held: true }),
      row(3, true),
      row(4, false),
      row(5, false, { csam_needs_review: true }),
    ];
    const lines: string[] = [];
    const kept = applyExclusions(rows, new Set([3]), 'train', (l) => lines.push(l));

    expect(kept.map((r) => r.id)).toEqual([4]);
    expect(lines).toContain('train source: y=0 2 y=1 3');
    expect(lines).toContain('train leg csam_signal alone drops: y=0 0 y=1 2');
    expect(lines).toContain('train leg owner_held alone drops: y=0 0 y=1 1');
    expect(lines).toContain('train after csam_needs_review: y=0 1 y=1 3');
    expect(lines).toContain('train after csam_signal: y=0 1 y=1 1');
    // owner_held's only row is already gone, so the in-order trace shows no change there.
    expect(lines).toContain('train after owner_held: y=0 1 y=1 1');
    expect(lines).toContain('train after scanner_csam_hit: y=0 1 y=1 0');
  });

  it('drops a null scan label as unknown rather than keeping it as a negative', () => {
    const lines: string[] = [];
    const kept = applyExclusions([row(1, null), row(2, false)], new Set(), 'train', (l) =>
      lines.push(l)
    );
    expect(kept.map((r) => r.id)).toEqual([2]);
    expect(lines).toContain('train source: y=0 1 y=1 0 y=null 1');
    expect(lines).toContain('train after unknown_label: y=0 1 y=1 0');
  });

  it('prints counts only, never an id', () => {
    const lines: string[] = [];
    applyExclusions([row(987654, true, { csam_signal: true })], new Set(), 'eval', (l) =>
      lines.push(l)
    );
    expect(lines.join('\n')).not.toContain('987654');
  });
});
