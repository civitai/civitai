import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { summarizeTrainingTags, TRAINING_TAG_LIMITS } from './training-tags';

// The golden fixtures are the spec the scanner port must also pass.
const dir = join(__dirname, 'training-tags.fixtures');
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => ({ file: f, ...JSON.parse(readFileSync(join(dir, f), 'utf8')) }));

describe('summarizeTrainingTags golden fixtures', () => {
  it('has fixtures to run', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(29);
  });

  it.each(fixtures)('$file: $description', ({ input, expected }) => {
    expect(summarizeTrainingTags(input)).toEqual(expected);
  });
});

describe('summarizeTrainingTags bounds', () => {
  it('caps distinct tags and marks the summary truncated', () => {
    const tags: Record<string, number> = {};
    for (let i = 0; i < TRAINING_TAG_LIMITS.distinctTags + 10; i++) tags[`tag ${i}`] = 1;
    const out = summarizeTrainingTags({ ss_tag_frequency: { d: tags } });
    expect(out.distinctTags).toBe(TRAINING_TAG_LIMITS.distinctTags);
    expect(out.truncated).toBe(true);
  });

  it('keeps the first tags in code-unit key order at the distinct-tag bound', () => {
    const tags: Record<string, number> = {};
    for (let i = TRAINING_TAG_LIMITS.distinctTags + 9; i >= 0; i--)
      tags[`t${String(i).padStart(5, '0')}`] = 1;
    const out = summarizeTrainingTags({ ss_tag_frequency: { d: tags } });
    const kept = out.tags.map((t) => t.tag);
    expect(kept[0]).toBe('t00000');
    expect(kept.at(-1)).toBe(`t${String(TRAINING_TAG_LIMITS.distinctTags - 1).padStart(5, '0')}`);
  });

  it('caps datasets and tag length', () => {
    const maps: Record<string, Record<string, number>> = {};
    for (let i = 0; i < TRAINING_TAG_LIMITS.datasets + 1; i++)
      maps[`set${i}`] = { ['x'.repeat(500)]: 1 };
    const out = summarizeTrainingTags({ ss_tag_frequency: maps });
    expect(out.datasets).toHaveLength(TRAINING_TAG_LIMITS.datasets);
    expect(out.tags[0].tag).toHaveLength(TRAINING_TAG_LIMITS.tagLength);
    expect(out.tags[0].count).toBe(TRAINING_TAG_LIMITS.datasets);
    expect(out.truncated).toBe(true);
  });

  it('reads a large ss_datasets header in linear time', () => {
    // One dir repeated across many datasets, each with a new tag: a copy-and-merge implementation is quadratic.
    const datasets = Array.from({ length: 30_000 }, (_, i) => ({
      tag_frequency: { d: { [`t${i}`]: 1 } },
    }));
    const start = performance.now();
    const out = summarizeTrainingTags({ ss_datasets: JSON.stringify(datasets) });
    expect(performance.now() - start).toBeLessThan(3000);
    expect(out.tags).toEqual([{ tag: 't0', count: 1 }]);
  });

  it('stops reading ss_datasets at the dataset bound', () => {
    const datasets: unknown[] = Array.from(
      { length: TRAINING_TAG_LIMITS.datasets + 1 },
      (_, i) => ({
        tag_frequency: { [`d${i}`]: { t: 1 } },
      })
    );
    Object.defineProperty(datasets, datasets.length, {
      get: () => {
        throw new Error('read past the bound');
      },
      enumerable: true,
    });
    datasets.length += 1;
    const out = summarizeTrainingTags({ ss_datasets: datasets });
    expect(out.datasets).toHaveLength(TRAINING_TAG_LIMITS.datasets);
    expect(out.truncated).toBe(true);
  });
});
