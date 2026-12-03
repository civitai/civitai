import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const D = 256;
const dir = mkdtempSync(join(tmpdir(), 'minor-head-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('minor-head.mjs', () => {
  // The c60f1144 run: train_scan had no positives. The ruling head must still be trained and reported.
  it('reports the ruling head when the scan training set has one class', () => {
    const rows: [number, string, number][] = [];
    for (let i = 0; i < 40; i++) rows.push([i + 1, 'train', i % 2]);
    for (let i = 0; i < 20; i++) rows.push([i + 101, 'train_scan', 0]);
    for (let i = 0; i < 20; i++) rows.push([i + 201, 'eval', i % 2]);
    writeFileSync(
      join(dir, 'sets.csv'),
      ['imageId,set,y,animeLabel,negSource', ...rows.map(([id, s, y]) => `${id},${s},${y},,`)].join(
        '\n'
      )
    );
    // The label is readable from dimension 0, so a trained ruling head separates eval.
    const vecs = new Float32Array(rows.length * D);
    rows.forEach(([, , y], i) => {
      vecs[i * D] = y ? 1 : -1;
      vecs[i * D + 1 + (i % 7)] = 0.5;
    });
    writeFileSync(join(dir, 'ids.i32'), Buffer.from(Int32Array.from(rows.map((r) => r[0])).buffer));
    writeFileSync(join(dir, 'vectors.f32'), Buffer.from(vecs.buffer));
    writeFileSync(
      join(dir, 'detector.csv'),
      [
        'imageId,scanned,triggered,score,animeLabel',
        ...rows
          .filter((r) => r[1] === 'eval')
          .map(([id, , y], i) => `${id},1,${i < 4 ? y : 0},0.3,anime`),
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
    const metrics = JSON.parse(readFileSync(join(out, 'metrics.json'), 'utf8'));
    expect(metrics.all.scan).toEqual({ notTrained: 'one class (pos 0, neg 20)' });
    expect(metrics.all.ruling.at05).toMatchObject({ tp: 10, fp: 0 });
    expect(readdirSync(out).sort()).toEqual(['head-ruling.json', 'metrics.json']);
  });
});
