import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { getHomeBlockByIdInputSchema } from '~/server/schema/home-block.schema';
import {
  getPlacementSpaceSchema,
  getRemixGalleryCardSummariesSchema,
  getRemixGalleryVisibilitySchema,
} from '~/server/schema/placement.schema';
import { getStorylinesForPostsSchema } from '~/server/schema/storyline.schema';

/**
 * The site's tRPC client adds `authed: true` to every signed-in browser's object input
 * (`authedCacheBypassLink`, src/utils/trpc.ts), so it is on every request the Go transport's
 * signed-in cohort sends. The feed-go ports of these procedures accept and ignore it
 * (apps/feed-go: homeblock, remixgallery cards and visibility, storylineposts, placementspace),
 * which is right only while the procedure's input schema strips it: the resolver then receives
 * the same input with or without it.
 *
 * Held here for every input in each port's golden fixtures, with the key added and removed. Each
 * directory must hold at least one fixture whose input carries the key, so the Go golden tests
 * serve that shape too.
 */
const goldenRoot = path.resolve(__dirname, '../../../../apps/feed-go/testdata/golden');

const ports: { dirs: string[]; schema: z.ZodTypeAny }[] = [
  { dirs: ['home-block', 'home-block-viewer'], schema: getHomeBlockByIdInputSchema },
  { dirs: ['remix-gallery'], schema: getRemixGalleryCardSummariesSchema },
  { dirs: ['remix-visibility'], schema: getRemixGalleryVisibilitySchema },
  { dirs: ['storyline-posts'], schema: getStorylinesForPostsSchema },
  { dirs: ['placement-space'], schema: getPlacementSpaceSchema },
];

function inputsOf(dir: string): { name: string; input: Record<string, unknown> }[] {
  return readdirSync(path.join(goldenRoot, dir))
    .filter((f) => f.endsWith('.json') && f !== 'hosts.json')
    .map((f) => JSON.parse(readFileSync(path.join(goldenRoot, dir, f), 'utf8')))
    .map((fx) => ({ name: fx.name, input: JSON.parse(fx.request.input).json }));
}

describe('feed-go ports: the client-added `authed` key is stripped by the input schema', () => {
  for (const { dirs, schema } of ports) {
    for (const dir of dirs) {
      const inputs = inputsOf(dir);

      it(`${dir}: has fixtures, and one asked with authed: true`, () => {
        expect(inputs.length).toBeGreaterThanOrEqual(3);
        expect(inputs.filter(({ input }) => input.authed === true).length).toBeGreaterThanOrEqual(
          1
        );
      });

      it(`${dir}: the parsed input is the same with and without authed`, () => {
        for (const { name, input } of inputs) {
          const { authed: _authed, ...without } = input;
          const withTrue = schema.parse({ ...without, authed: true });
          const withFalse = schema.parse({ ...without, authed: false });
          const absent = schema.parse(without);
          expect(withTrue, name).toEqual(absent);
          expect(withFalse, name).toEqual(absent);
          expect(Object.keys(withTrue as object), name).not.toContain('authed');
        }
      });
    }
  }

  // Negative control: a schema that kept unknown keys would carry `authed` through, and the
  // assertions above would fail on it.
  it('a passthrough schema keeps the key', () => {
    const kept = getStorylinesForPostsSchema.passthrough().parse({ postIds: [1], authed: true });
    expect(Object.keys(kept)).toContain('authed');
  });
});
