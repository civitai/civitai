import { describe, expect, it } from 'vitest';
import { foldOf, setsCsv, splitRuled, type Row } from '../minor-sets';

const row = (id: number, owner: number, y: boolean): Row => ({
  id,
  y,
  owner,
  animeLabel: null,
  deleted: false,
});

// 100 owners, 3 ruled images each: two minor, one cleared.
const ruled = Array.from({ length: 100 }, (_, o) => [
  row(o * 10 + 1, o, true),
  row(o * 10 + 2, o, true),
  row(o * 10 + 3, o, false),
]).flat();
// Scanner negatives: one per ruled owner, one ruled id re-seen by the scan, and 2000 from new owners.
const scan = [
  ...Array.from({ length: 100 }, (_, o) => row(100_000 + o, o, false)),
  row(1, 0, false),
  ...Array.from({ length: 2000 }, (_, i) => row(200_000 + i, 1000 + i, false)),
];

describe('splitRuled (desk ruling: train labels from mod rulings, owner split)', () => {
  const { evalRows, train } = splitRuled(ruled, scan, 'test-seed');

  it('puts no owner on both sides', () => {
    const evalOwners = new Set(evalRows.map((r) => r.owner));
    expect(evalOwners.size).toBeGreaterThan(5);
    expect(train.filter((r) => evalOwners.has(r.owner))).toEqual([]);
    expect(evalRows.length + train.filter((r) => r.negSource !== 'scanner').length).toBe(300);
  });

  it('caps negatives at 4x positives, mod-cleared first, each tagged by source', () => {
    const pos = train.filter((r) => r.y).length;
    const mod = train.filter((r) => r.negSource === 'mod');
    const scanner = train.filter((r) => r.negSource === 'scanner');
    expect(mod.length).toBe(pos / 2);
    expect(mod.length + scanner.length).toBe(4 * pos);
    expect(train.filter((r) => !r.y && !r.negSource)).toEqual([]);
    expect(evalRows.filter((r) => !r.y).every((r) => r.negSource === 'mod')).toBe(true);
  });

  it('never samples a ruled image as a scanner negative, whenever it was ruled', () => {
    // The pool is smaller than the cap, so every eligible scanner row is sampled.
    const small = Array.from({ length: 20 }, (_, o) => row(o + 1, o, true));
    const pool = [
      ...small.map((r) => ({ ...r, y: false })), // ruled since --ruled-since, re-seen by the scan
      { ...row(500, 900, false), everRuled: true }, // ruled before --ruled-since
      ...Array.from({ length: 5 }, (_, i) => row(600 + i, 901 + i, false)),
    ];
    const t = splitRuled(small, pool, 'test-seed').train;
    expect(t.filter((r) => r.y).length).toBeGreaterThan(5);
    expect(t.filter((r) => r.negSource === 'scanner').map((r) => r.id)).toEqual(
      expect.arrayContaining([600, 601, 602, 603, 604])
    );
    expect(t.filter((r) => r.negSource === 'scanner').length).toBe(5);
  });

  it('is reproducible under the same seed and moves with another', () => {
    const ids = (t: Row[]) => t.map((r) => r.id).join();
    expect(ids(splitRuled(ruled, scan, 'test-seed').train)).toBe(ids(train));
    expect(ids(splitRuled(ruled, scan, 'other-seed').train)).not.toBe(ids(train));
  });
});

describe('foldOf', () => {
  // Desk ruling A: a fold keyed on anything but the owner would leak an owner across the out-of-fold split.
  it('puts every row of an owner in one fold, and spreads owners over all five', () => {
    const fold = foldOf(Buffer.from('fixed-test-salt'));
    for (let o = 0; o < 50; o++)
      expect(new Set([1, 2, 3].map((k) => fold(row(o * 100 + k, o, k === 1))))).toHaveProperty(
        'size',
        1
      );
    expect(new Set(Array.from({ length: 50 }, (_, o) => fold(row(o, o, true)))).size).toBe(5);
  });
});

describe('setsCsv without train_scan (desk, 2026-12-03: data minimisation)', () => {
  it('writes no id that only the scan head uses, and keeps scanner negatives in train', () => {
    const scannerNeg = { ...row(7, 7, false), negSource: 'scanner' as const };
    const scanOnly = row(8, 8, false);
    const lines = setsCsv(
      {
        evalRows: [row(1, 1, true)],
        evalDeleted: [],
        train: [row(2, 2, true), scannerNeg],
        trainScan: [{ ...scannerNeg, negSource: undefined }, scanOnly],
      },
      () => 0,
      false
    );
    // minor-embed embeds every imageId in sets.csv.
    const embedIds = lines.slice(1).map((l) => Number(l.split(',')[0]));
    expect(embedIds).toEqual([1, 2, 7]);
    expect(embedIds).not.toContain(scanOnly.id);
    expect(lines.some((l) => l.includes(',train_scan,'))).toBe(false);
  });
});
