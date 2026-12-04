import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// apps/beacon-go and apps/feed-go each carry internal/fliptuser/vectors.json: the Flipt targeting
// context the REAL Node buildFliptContext (src/server/services/feature-flags.service.ts, over
// @civitai/flipt's packages/civitai-flipt/src/context.ts) built for each case when the file was
// generated. Both Go modules pin their own context builder to it. This test renders the file again
// through today's builder and fails when either committed copy differs, so a change to the Node
// context cannot merge until the vectors are regenerated (and the Go side, which then reads the new
// vectors, is checked against them). Regenerate both copies:
//
//   pnpm exec tsx --tsconfig tsconfig.json apps/beacon-go/testdata/golden/flipt-context-gen.ts

// buildFliptContext never reads the Flipt client module; importing feature-flags.service starts a
// background load of it, which without the app's env only logs. A stub keeps that load quiet.
vi.mock('~/server/flipt/client', () => ({
  isFliptSync: () => null,
  ensureFliptInitialized: async () => undefined,
  FLIPT_FEATURE_FLAGS: {},
}));

import {
  FLIPT_VECTORS_PATHS,
  renderFliptVectors,
} from '../../apps/beacon-go/testdata/golden/flipt-context-gen';

type VectorCase = {
  name: string;
  entityId: string | null;
  context: Record<string, string>;
};

describe('apps/{beacon-go,feed-go} internal/fliptuser/vectors.json', () => {
  const rendered = renderFliptVectors();

  it('names both Go copies', () => {
    expect(FLIPT_VECTORS_PATHS.map((p) => p.split('/apps/')[1])).toEqual([
      'beacon-go/internal/fliptuser/vectors.json',
      'feed-go/internal/fliptuser/vectors.json',
    ]);
  });

  it.each(FLIPT_VECTORS_PATHS)(
    '%s is what buildFliptContext answers today (regenerate with flipt-context-gen.ts, see the file comment)',
    (path) => {
      expect(readFileSync(path, 'utf8')).toBe(rendered);
    }
  );

  // Positive control: the render ran the real builder, so known answers are in it, pinned as
  // literals (a render that produced empty contexts for every case would still match a file
  // regenerated from it).
  it('holds contexts the builder is known to give', () => {
    const { cases } = JSON.parse(rendered) as { cases: VectorCase[] };
    const byName = (name: string) => cases.find((c) => c.name === name);
    expect(cases.length).toBe(32);
    expect(byName('signed-out')).toMatchObject({
      entityId: null,
      context: { isLoggedIn: 'false' },
    });
    expect(byName('minimal')?.context).toEqual({
      appBuilderApproved: 'false',
      isEarlyAdopter: 'false',
      isInCreatorProgram: 'false',
      isLoggedIn: 'true',
      isMember: 'false',
      isModerator: 'false',
      tier: 'free',
      userId: '1001',
    });
    expect(byName('every-property')).toEqual(
      expect.objectContaining({
        entityId: '1026',
        context: {
          appBuilderApproved: 'true',
          deploymentId: 'dep-example',
          isEarlyAdopter: 'true',
          isInCreatorProgram: 'true',
          isLoggedIn: 'true',
          isMember: 'true',
          isModerator: 'true',
          tier: 'gold',
          userId: '1026',
        },
      })
    );
    // The Creator Program bit (OnboardingSteps.CreatorProgram, 16) is the app's own property.
    expect(byName('onboarding-16')?.context.isInCreatorProgram).toBe('true');
    expect(byName('onboarding-15')?.context.isInCreatorProgram).toBe('false');
  });
});
