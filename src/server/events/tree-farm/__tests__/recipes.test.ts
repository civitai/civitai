import { describe, expect, it } from 'vitest';
import { ACTIVE_TREE_RECIPE } from '~/server/events/tree-farm/recipes';
import { SKY_BANDS } from '~/shared/utils/north-pole-time';

// A placeholder left in the prompt would be sent to the generator literally, and every tree would
// read "{snow}" or "{color}". Draw many trees per recipe and check no template variable survives.
/** Deterministic draws (mulberry32), so a failure reproduces on every run. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('tree recipes', () => {
  for (const recipe of [ACTIVE_TREE_RECIPE]) {
    it(`${recipe.key} fills every variable and keeps its size`, () => {
      for (let i = 0; i < 200; i++) {
        const step = recipe.buildStep(seeded(i + 1), SKY_BANDS[i % SKY_BANDS.length]);
        const input = step.input as unknown as {
          prompt: string;
          width: number;
          height: number;
          seed: number;
        };
        expect(input.prompt).not.toMatch(/\{\w+\}/);
        expect(input.width).toBe(recipe.width);
        expect(input.height).toBe(recipe.height);
        expect(Number.isInteger(input.seed)).toBe(true);
      }
    });
  }
});
