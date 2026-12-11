import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const dir = new URL('./', import.meta.url);
const copy = readdirSync(dir)
  .filter((file) => file.endsWith('.svelte'))
  .map((file) => readFileSync(new URL(file, dir), 'utf8'))
  .join('\n')
  .toLowerCase();

describe('shop copy', () => {
  it.each([
    'skill check',
    'vote weight',
    'weight of your votes',
    'consensus',
    'moderator',
    'smite',
    'escalat',
    'majority',
  ])('says nothing of %s, which is behind the scenes', (internal) => {
    expect(copy).not.toContain(internal);
  });
});
