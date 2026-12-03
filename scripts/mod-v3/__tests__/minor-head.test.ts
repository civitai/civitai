import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const D = 256;
const root = mkdtempSync(join(tmpdir(), 'minor-head-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type SetRow = [id: number, set: string, y: number, negSource: string];

/** Writes sets.csv, vectors and a detector file where every row is scanned, runs the head, returns metrics. */
function runHead(name: string, rows: SetRow[], vector: (row: SetRow, i: number) => number[]) {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(
    join(dir, 'sets.csv'),
    [
      'imageId,set,y,animeLabel,negSource,fold',
      ...rows.map(
        ([id, s, y, neg], i) => `${id},${s},${y},,${neg},${s === 'train_scan' ? '' : i % 5}`
      ),
    ].join('\n')
  );
  const vecs = new Float32Array(rows.length * D);
  rows.forEach((r, i) => vecs.set(vector(r, i), i * D));
  writeFileSync(join(dir, 'ids.i32'), Buffer.from(Int32Array.from(rows.map((r) => r[0])).buffer));
  writeFileSync(join(dir, 'vectors.f32'), Buffer.from(vecs.buffer));
  // Scanner negatives are scanned too, so grading them would show in oof's n.
  writeFileSync(
    join(dir, 'detector.csv'),
    [
      'imageId,scanned,triggered,score,animeLabel',
      ...rows.map(([id, , y], i) => `${id},1,${i % 10 === 0 ? y : 0},0.3,anime`),
    ].join('\n')
  );
  const out = join(dir, 'head');
  execFileSync(
    process.execPath,
    [
      resolve(__dirname, '../minor-head.mjs'),
      ...[
        '--sets',
        join(dir, 'sets.csv'),
        '--vectors',
        dir,
        '--detector',
        join(dir, 'detector.csv'),
      ],
      ...['--anime-labels', 'anime', '--out', out],
    ],
    { env: { ...process.env, EPOCHS: '50' }, stdio: 'pipe' }
  );
  return { out, metrics: JSON.parse(readFileSync(join(out, 'metrics.json'), 'utf8')) };
}

const fixture = () => {
  const rows: SetRow[] = [];
  for (let i = 0; i < 40; i++) rows.push([i + 1, 'train', i % 2, '']);
  for (let i = 0; i < 10; i++) rows.push([i + 51, 'train', 0, 'scanner']);
  for (let i = 0; i < 20; i++) rows.push([i + 101, 'train_scan', 0, '']);
  for (let i = 0; i < 20; i++) rows.push([i + 201, 'eval', i % 2, '']);
  return rows;
};
const ruledCount = (rows: SetRow[]) =>
  rows.filter(([, s, , neg]) => s !== 'train_scan' && neg !== 'scanner').length;

describe('minor-head.mjs', () => {
  // The c60f1144 run: train_scan had no positives. The ruling heads must still be trained and reported.
  it('reports the ruling heads when the scan training set has one class', () => {
    const rows = fixture();
    // The label is readable from dimension 0, so a trained ruling head separates every row.
    const { out, metrics } = runHead('one-class', rows, ([, , y], i) => {
      const v = new Array(D).fill(0);
      v[0] = y ? 1 : -1;
      v[1 + (i % 7)] = 0.5;
      return v;
    });
    expect(metrics.holdout.all.scan).toEqual({ notTrained: 'one class (pos 0, neg 20)' });
    expect(metrics.holdout.all.ruling.at05).toMatchObject({ tp: 10, fp: 0 });
    expect(readdirSync(out).sort()).toEqual(['head-ruling.json', 'metrics.json']);
    // Desk ruling A: every ruled row gets an out-of-fold score; scanner negatives are never graded.
    const oof = metrics.oof.all.rulingOof.at05;
    expect(oof.tp + oof.fn + oof.fp + oof.tn).toBe(ruledCount(rows));
    expect(oof).toMatchObject({ tp: 30, fp: 0 });
    // Desk: a head-only line over every present ruled row, labelled so nobody reads it as a comparison.
    expect(metrics.oofHeadOnly).toMatchObject({
      label: 'head only, not a comparison',
      n: ruledCount(rows),
    });
  });

  it('refuses a sets.csv without the fold column instead of grading nothing', () => {
    const dir = join(root, 'no-fold');
    mkdirSync(dir);
    writeFileSync(join(dir, 'sets.csv'), 'imageId,set,y,animeLabel,negSource\n1,eval,1,,\n');
    writeFileSync(join(dir, 'ids.i32'), Buffer.from(Int32Array.from([1]).buffer));
    writeFileSync(join(dir, 'vectors.f32'), Buffer.from(new Float32Array(D).buffer));
    writeFileSync(
      join(dir, 'detector.csv'),
      'imageId,scanned,triggered,score,animeLabel\n1,1,0,0,\n'
    );
    const run = () =>
      execFileSync(
        process.execPath,
        [
          resolve(__dirname, '../minor-head.mjs'),
          ...[
            '--sets',
            join(dir, 'sets.csv'),
            '--vectors',
            dir,
            '--detector',
            join(dir, 'detector.csv'),
          ],
          ...['--anime-labels', 'anime', '--out', join(dir, 'head')],
        ],
        { stdio: 'pipe' }
      );
    expect(run).toThrow(/no fold column/);
  });

  it('scores each ruled row with a head that never saw it', () => {
    // Random vectors carry no signal, but 70 points in 256 dimensions can be memorised: a head scored on
    // rows it was fitted on gets them all right; out-of-fold, it is near chance.
    let s = 3;
    const rand = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32) * 2 - 1;
    const { metrics } = runHead('no-leak', fixture(), () => Array.from({ length: D }, rand));
    const oof = metrics.oof.all.rulingOof.at05;
    expect(oof.tp + oof.tn).toBeLessThan(0.8 * ruledCount(fixture()));
  });
});
