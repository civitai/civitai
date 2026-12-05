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
function runHead(
  name: string,
  rows: SetRow[],
  vector: (row: SetRow, i: number) => number[],
  failed = new Map<number, string>(),
  extraArgs: string[] = []
) {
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
  // As minor-embed.ts leaves them: an id in failed.csv has no vector, and its `pending` row comes first.
  const embedded = rows.filter(([id]) => !failed.has(id));
  const vecs = new Float32Array(embedded.length * D);
  embedded.forEach((r, i) => vecs.set(vector(r, i), i * D));
  writeFileSync(
    join(dir, 'ids.i32'),
    Buffer.from(Int32Array.from(embedded.map((r) => r[0])).buffer)
  );
  writeFileSync(join(dir, 'vectors.f32'), Buffer.from(vecs.buffer));
  if (failed.size)
    writeFileSync(
      join(dir, 'failed.csv'),
      [
        'imageId,status',
        ...[...failed.keys()].map((id) => `${id},pending`),
        ...[...failed].map(([id, s]) => `${id},${s}`),
      ].join('\n')
    );
  // Scanner negatives are scanned too, so grading them would show in oof's n.
  writeFileSync(
    join(dir, 'detector.csv'),
    [
      'imageId,scanned,triggered,score,animeLabel',
      // Ids divisible by 4 are real (a label off the anime list), the rest anime.
      ...rows.map(
        ([id, , y], i) => `${id},1,${i % 10 === 0 ? y : 0},0.3,${id % 4 === 0 ? 'photo' : 'anime'}`
      ),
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
      ...extraArgs,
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

  it('reports the positives lost to Blocked and grades none of them', () => {
    const rows = fixture();
    // 4 of the 10 eval positives (even ids 202..220) and 1 eval negative are skipped as Blocked; one more
    // positive was sent before the embed skipped Blocked, and failed.
    const blocked = new Map([
      ...[202, 204, 206, 208, 201].map((id) => [id, 'skipped-blocked'] as const),
      [210, 'step-failed:failed'] as const,
    ]);
    const { metrics } = runHead(
      'blocked',
      rows,
      ([, , y], i) => {
        const v = new Array(D).fill(0);
        v[0] = y ? 1 : -1;
        v[1 + (i % 7)] = 0.5;
        return v;
      },
      blocked
    );
    expect(metrics.blockedLoss.eval.all).toEqual({
      rows: 20,
      positives: 10,
      positivesWithVector: 5,
      positivesBlocked: 4,
      negativesBlocked: 1,
      blockedShareOfPositives: 0.4,
      positivesWithoutVectorByStatus: { 'skipped-blocked': 4, 'step-failed:failed': 1 },
    });
    // 202 and 206 are anime, 204 and 208 real.
    expect(metrics.blockedLoss.eval.anime.positivesBlocked).toBe(2);
    expect(metrics.blockedLoss.eval.real.positivesBlocked).toBe(2);
    // Ruled = eval + train less scanner negatives: 10 + 20 positives, never train_scan or scanner rows.
    expect(metrics.blockedLoss.ruled.all).toMatchObject({
      rows: 60,
      positives: 30,
      positivesWithVector: 25,
      positivesBlocked: 4,
    });
    expect(metrics.holdout.all.ruling.at05).toMatchObject({ tp: 5, fn: 0, n: 14 });
  });

  it('says it could not read the Blocked loss when failed.csv is absent', () => {
    const { metrics } = runHead('no-failed', fixture(), () => new Array(D).fill(0.1));
    expect(metrics.blockedLoss).toEqual({ notRead: 'no failed.csv in --vectors' });
  });

  it('draws a different shuffle per --seed, and the same one for the same seed', () => {
    const signal = ([, , y]: SetRow, i: number) => {
      const v = new Array(D).fill(0);
      v[0] = y ? 1 : -1;
      v[1 + (i % 7)] = 0.5;
      return v;
    };
    const oof = (name: string, seed: string) =>
      runHead(name, fixture(), signal, undefined, ['--shuffle-train-labels', '--seed', seed])
        .metrics;
    const [a, b, c] = [oof('seed-a', '5'), oof('seed-b', '6'), oof('seed-c', '5')];
    expect(a.seed).toBe(5);
    expect(a.oof.all.rulingOof.at05).toEqual(c.oof.all.rulingOof.at05);
    expect(a.oof.all.rulingOof.at05).not.toEqual(b.oof.all.rulingOof.at05);
  });

  it('refuses a --seed that is not a whole number', () => {
    expect(() =>
      runHead('seed-bad', fixture(), () => new Array(D).fill(0.1), undefined, ['--seed', 'x'])
    ).toThrow(/--seed/);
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
