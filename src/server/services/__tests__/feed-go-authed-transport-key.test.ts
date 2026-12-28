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
import { GO_TRANSPORT_PROCEDURES } from '~/utils/trpc-go-transport';

/**
 * The site's tRPC client adds `authed: true` to every signed-in browser's object input
 * (`authedCacheBypassLink`, src/utils/trpc.ts) except on `SHARED_EDGE_CACHE_PROCEDURES` paths, so
 * it is on every request the Go transport's signed-in cohort sends for the ports below. The
 * feed-go ports of these procedures accept and ignore it (apps/feed-go: homeblock, remixgallery
 * cards and visibility, storylineposts, placementspace), which is right only while the
 * procedure's input schema strips it: the resolver then receives the same input with or without
 * it.
 *
 * Held here for every input in each port's golden fixtures, with the key added and removed. Each
 * directory must hold at least one fixture whose input carries the key, so the Go golden tests
 * serve that shape too.
 */
const feedGo = path.resolve(__dirname, '../../../../apps/feed-go');
const goldenRoot = path.join(feedGo, 'testdata/golden');

const ports: { procedure: string; dirs: string[]; schema: z.ZodTypeAny }[] = [
  {
    procedure: 'homeBlock.getHomeBlock',
    dirs: ['home-block', 'home-block-viewer'],
    schema: getHomeBlockByIdInputSchema,
  },
  {
    procedure: 'placement.getRemixGalleryCardSummaries',
    dirs: ['remix-gallery'],
    schema: getRemixGalleryCardSummariesSchema,
  },
  {
    procedure: 'placement.getRemixGalleryVisibility',
    dirs: ['remix-visibility'],
    schema: getRemixGalleryVisibilitySchema,
  },
  {
    procedure: 'storyline.getForPosts',
    dirs: ['storyline-posts'],
    schema: getStorylinesForPostsSchema,
  },
  { procedure: 'placement.getSpace', dirs: ['placement-space'], schema: getPlacementSpaceSchema },
];

/**
 * Every other Go-transport procedure, and the feed-go file whose key allowlist (or, for a route
 * that reads no input, whose test) names `authed`. A procedure added to the transport must be
 * added here or to `ports`, so the question is asked for it before its flag moves.
 */
const acceptedElsewhere: Record<string, string> = {
  'image.getImagesAsPostsInfinite': 'internal/feed/input.go',
  'image.getInfinite': 'internal/feed/input.go',
  'model.getAll': 'internal/modelfeed/input.go',
  // ParseAssociated (internal/modelfeed/assoc_input.go) takes the same transport keys as model.getAll
  // (`trpcTransportKeys`); TestParseAssociated parses an input carrying `authed: true`.
  'model.getAssociatedResourcesCardData': 'internal/modelfeed/input.go',
  'model.getResourceSelect': 'internal/resourceselect/input.go',
  'commentv3.getSection': 'internal/commentv3/route.go',
  'user.getCreator': 'internal/usercreator/usercreator.go',
  'model.getActiveSales': 'internal/activesales/activesales.go',
  'modelVersion.donationGoal': 'internal/donationgoal/donationgoal.go',
  'image.getGenerationData': 'internal/generationdata/generationdata.go',
  'placement.getStickerPlacementsAndCounts': 'internal/stickerplacements/stickerplacements.go',
  'tag.getVotableTags': 'internal/votabletags/votabletags.go',
  'user.getEngagedModelsByIds': 'internal/engagedmodels/engagedmodels.go',
  'user.checkNotifications': 'internal/server/checknotifications_test.go',
  // The page chrome: no input schema (getLiveNow, getSiteStatus) or one that strips unknown keys
  // (bug.getLatest); the routes' golden test serves `{"json":{"authed":true}}`.
  'system.getLiveNow': 'internal/server/sitechrome_golden_test.go',
  'system.getSiteStatus': 'internal/server/sitechrome_golden_test.go',
  'bug.getLatest': 'internal/server/sitechrome_golden_test.go',
  // The signed-in chrome: no input schema (getUnreadCount) or one that strips unknown keys
  // (getDismissedAnnouncements); the routes' golden test serves `{"json":{"authed":true}}`.
  'chat.getUnreadCount': 'internal/server/viewerchrome_golden_test.go',
  'announcement.getDismissedAnnouncements': 'internal/server/viewerchrome_golden_test.go',
  // Both schemas strip unknown keys; the routes' golden test serves their inputs with `authed: true`.
  'placement.getFreeStanding': 'internal/server/chromereads_golden_test.go',
  'user.getSearchHydration': 'internal/server/chromereads_golden_test.go',
  // entityCollaborator.get's schema strips unknown keys and auction.getAll has no input; the routes'
  // golden test serves both with `authed: true`.
  'entityCollaborator.get': 'internal/server/signedinreads_golden_test.go',
  'auction.getAll': 'internal/server/signedinreads_golden_test.go',
  // Both schemas strip unknown keys; the routes' golden test serves each fixture's input with and
  // without `authed: true`.
  'announcement.getFollowedAnnouncements': 'internal/server/emptyreads_golden_test.go',
  'image.getContestCollectionDetails': 'internal/server/emptyreads_golden_test.go',
};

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

  it('every Go-transport procedure is decided, here or in the ledger', () => {
    const decided = [...ports.map((p) => p.procedure), ...Object.keys(acceptedElsewhere)].sort();
    expect(decided).toEqual([...GO_TRANSPORT_PROCEDURES].sort());
    for (const [procedure, file] of Object.entries(acceptedElsewhere)) {
      expect(readFileSync(path.join(feedGo, file), 'utf8'), procedure).toContain('"authed"');
    }
  });

  // Negative control: a schema that kept unknown keys would carry `authed` through, and the
  // assertions above would fail on it.
  it('a passthrough schema keeps the key', () => {
    const kept = getStorylinesForPostsSchema.passthrough().parse({ postIds: [1], authed: true });
    expect(Object.keys(kept)).toContain('authed');
  });
});
