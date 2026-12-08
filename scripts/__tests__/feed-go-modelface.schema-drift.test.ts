import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildFeedGoModelFace,
  FEED_GO_MODELFACE_PATH,
  renderFeedGoModelFace,
} from '../feed-go-modelface';

// The Go model-face port names neutral models and files from this committed file; a new model type
// or file variant must regenerate it, or Go serves a name Node does not.
describe('apps/feed-go modelface.json', () => {
  it('is what the Node constants answer today (regenerate: pnpm exec tsx scripts/feed-go-modelface.ts)', () => {
    expect(readFileSync(FEED_GO_MODELFACE_PATH, 'utf8')).toBe(renderFeedGoModelFace());
  });

  it('holds the names the neutral face serves', () => {
    const table = buildFeedGoModelFace();
    expect(table.displayNames.LORA).toBe('LoRA');
    expect(table.displayNames.TextualInversion).toBe('Embedding');
    expect(table.fileSizes).toEqual(['full', 'pruned']);
    expect(table.fileFp).toContain('fp16');
    expect(table.fileQuantTypes).toContain('Q8_0');
  });
});
