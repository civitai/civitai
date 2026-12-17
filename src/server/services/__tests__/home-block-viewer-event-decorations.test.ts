import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * A home block's payload is one cache entry every viewer shares, fetched with no viewer, so before
 * an event's start it carries no event hats even for the flagged viewers who see them on every
 * feed. Each block that renders content cards adds the viewer's own with
 * `useViewerEventDecorations`, composed INLINE into the list it caps and renders, as the reaction
 * hydration is (see no-unhydrated-home-block-reactions.test.ts for why inline).
 *
 * Reads source text: it proves every capped list goes through the hook, not that the hook works
 * (useViewerEventDecorations.test.ts) or that a card draws `eventDecoration` (unchanged here).
 */
const blockDir = path.resolve(__dirname, '../../../components/HomeBlocks');

const blocks = readdirSync(blockDir)
  .filter((f) => f.endsWith('.tsx') && !f.includes('.test.'))
  .map((f) => ({ file: f, source: readFileSync(path.join(blockDir, f), 'utf8') }));

const cardBlocks = blocks.filter((b) => /<(ImageCard|ModelCard|ArticleCard)\b/.test(b.source));

// The overlay's own arguments are captured too: the list must be the one hidden preferences already
// filtered, and the entity the one the block's cards are (a model grid asking about image hats would
// hat the wrong content).
//
// Two shapes, both inline. Before the cap: the cap wraps the overlay of `filtered`. After it: the
// overlay wraps the cap of `filtered` (optionally through the reaction hydration), so its lookup is
// keyed on the cards shown — CollectionHomeBlock's, since its server render carries only the
// block's first rows and the shown cards must keep their lookup when the whole block arrives.
const PRE_CAP_ARGS = /^\s*filtered,\s*\{\s*entity:\s*('image'|'model'|type)\s*\}\s*$/;
const PRE_CAP_WRAPPER = /useDedupedCappedItems\(\s*(?:useHydratedImageReactions\(\s*)?$/;
const POST_CAP_ARGS =
  /^\s*(?:useHydratedImageReactions\(\s*)?useDedupedCappedItems\(\s*filtered\b[\s\S]*\{\s*entity:\s*('image'|'model'|type)\s*\},?\s*$/;

/** The entity of each `useViewerEventDecorations` call that overlays a capped `filtered` list. */
function overlaidEntities(source: string) {
  const entities: string[] = [];
  for (const call of source.matchAll(/useViewerEventDecorations\(/g)) {
    const start = call.index! + call[0].length;
    let depth = 1;
    let end = start;
    while (depth && end < source.length) {
      const c = source[end++];
      if (c === '(') depth++;
      else if (c === ')') depth--;
    }
    const args = source.slice(start, end - 1);
    const pre = PRE_CAP_ARGS.exec(args);
    if (pre && PRE_CAP_WRAPPER.test(source.slice(0, call.index))) entities.push(pre[1]);
    const post = POST_CAP_ARGS.exec(args);
    if (post) entities.push(post[1]);
  }
  return entities;
}

const EXPECTED_ENTITIES: Record<string, string[]> = {
  'CollectionHomeBlock.tsx': ['type'],
  'FeaturedCollectionsHomeBlock.tsx': ['type'],
  'FeaturedModelVersionHomeBlock.tsx': ["'model'"],
  'FeedHomeBlock.tsx': ["'image'", "'model'"],
};

describe('home blocks overlay the viewer event hats their shared payload cannot carry', () => {
  it('finds the blocks that render content cards', () => {
    expect(cardBlocks.map((b) => b.file).sort()).toEqual(
      expect.arrayContaining([
        'CollectionHomeBlock.tsx',
        'FeaturedCollectionsHomeBlock.tsx',
        'FeaturedModelVersionHomeBlock.tsx',
        'FeedHomeBlock.tsx',
      ])
    );
  });

  it.each(cardBlocks)('$file overlays every list it caps', ({ file, source }) => {
    const caps = source.match(/useDedupedCappedItems\(/g) ?? [];
    expect(caps.length, 'no capped list found; this guard reads the wrong shape').toBeGreaterThan(
      0
    );
    const entities = overlaidEntities(source);
    expect(
      entities.length,
      'compose useViewerEventDecorations inline with each useDedupedCappedItems call'
    ).toBe(caps.length);
    expect(entities, 'each grid asks about the entity its cards are').toEqual(
      EXPECTED_ENTITIES[file]
    );
  });
});
