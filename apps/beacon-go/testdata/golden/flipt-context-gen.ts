// Generates the Flipt targeting vectors (vectors.json) of package fliptuser, which has two
// byte-identical copies, apps/beacon-go/internal/fliptuser and apps/feed-go/internal/fliptuser; both
// are written. Run from the repo root:
//
//   pnpm exec tsx --tsconfig tsconfig.json apps/beacon-go/testdata/golden/flipt-context-gen.ts
//
// Every expected context comes from the REAL Node builder, buildFliptContext in
// src/server/services/feature-flags.service.ts (the shared @civitai/flipt one plus the app's
// isInCreatorProgram), called with each case's session user as the cached session holds it and with
// FLIPT_DEPLOYMENT_ID set or unset as the case says. The entity id is the one
// isPersonalHotLeadViewer (src/server/services/personal-hot-lead.service.ts) passes: String(user.id).
// Never from Go.
//
// scripts/__tests__/fliptuser-go-vectors.schema-drift.test.ts renders the file again through the same
// builder (renderFliptVectors) and fails when either committed copy differs, so a change to the Node
// context cannot merge until both copies are regenerated here.
//
// Importing feature-flags.service also starts its background load of the Flipt client module, which
// fails without the app's env and prints `[Flipt] Module load failed: Invalid environment variables`
// on stderr; buildFliptContext does not use that module, and the script still writes both files.
//
// Everything here is SYNTHETIC: invented user ids (1001..) and an invented deployment id.
//
// `canonical` marks a session user whose every targeting property has the type the Node session
// carries (SessionUser in src/types/session.ts: booleans, a string tier, a number onboarding, each
// possibly absent or null). A non-canonical one (a boolean property holding a string or a number) is
// recorded with what Node builds from it; the Go side treats it as a doubt and does not evaluate.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildFliptContext } from '~/server/services/feature-flags.service';
import type { SessionUser } from '~/types/session';

type Case = {
  name: string;
  user: Record<string, unknown> | null;
  deploymentId: string | null;
  canonical: boolean;
};

const DEPLOYMENT = 'dep-example';

const user = (id: number, extra: Record<string, unknown> = {}) => ({ id, ...extra });

const cases: Case[] = [
  { name: 'signed-out', user: null, deploymentId: null, canonical: true },
  { name: 'signed-out-deployment', user: null, deploymentId: DEPLOYMENT, canonical: true },
  { name: 'minimal', user: user(1001), deploymentId: null, canonical: true },
  { name: 'minimal-deployment', user: user(1002), deploymentId: DEPLOYMENT, canonical: true },
  {
    name: 'moderator',
    user: user(1003, { isModerator: true }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'moderator-false',
    user: user(1004, { isModerator: false }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'moderator-null',
    user: user(1005, { isModerator: null }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'tier-gold',
    user: user(1006, { tier: 'gold' }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'tier-free',
    user: user(1007, { tier: 'free' }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  { name: 'tier-empty', user: user(1008, { tier: '' }), deploymentId: DEPLOYMENT, canonical: true },
  {
    name: 'tier-null',
    user: user(1009, { tier: null }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'tier-founder',
    user: user(1010, { tier: 'founder' }),
    deploymentId: null,
    canonical: true,
  },
  {
    name: 'early-adopter',
    user: user(1011, { isEarlyAdopter: true }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'app-builder',
    user: user(1012, { appBuilderApproved: true }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-16',
    user: user(1013, { onboarding: 16 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-31',
    user: user(1014, { onboarding: 31 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-15',
    user: user(1015, { onboarding: 15 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-0',
    user: user(1016, { onboarding: 0 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-48',
    user: user(1017, { onboarding: 48 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-32',
    user: user(1018, { onboarding: 32 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-minus-16',
    user: user(1019, { onboarding: -16 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-int32-max',
    user: user(1020, { onboarding: 2147483647 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-over-int32',
    user: user(1021, { onboarding: 4294967312 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-fraction',
    user: user(1022, { onboarding: 16.5 }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-null',
    user: user(1023, { onboarding: null }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-string',
    user: user(1024, { onboarding: '16' }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'onboarding-true',
    user: user(1025, { onboarding: true }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'every-property',
    user: user(1026, {
      username: 'vector_user',
      isModerator: true,
      tier: 'gold',
      isEarlyAdopter: true,
      appBuilderApproved: true,
      onboarding: 1 | 16 | 64,
      bannedAt: null,
      settings: { isEarlyAdopter: false },
    }),
    deploymentId: DEPLOYMENT,
    canonical: true,
  },
  {
    name: 'moderator-string-false',
    user: user(1027, { isModerator: 'false' }),
    deploymentId: DEPLOYMENT,
    canonical: false,
  },
  {
    name: 'moderator-number',
    user: user(1028, { isModerator: 1 }),
    deploymentId: DEPLOYMENT,
    canonical: false,
  },
  {
    name: 'early-adopter-string',
    user: user(1029, { isEarlyAdopter: 'yes' }),
    deploymentId: DEPLOYMENT,
    canonical: false,
  },
  {
    name: 'app-builder-zero',
    user: user(1030, { appBuilderApproved: 0 }),
    deploymentId: DEPLOYMENT,
    canonical: false,
  },
];

/** The two committed copies of the vectors, one per Go module (same bytes). */
export const FLIPT_VECTORS_PATHS = ['beacon-go', 'feed-go'].map((app) =>
  join(__dirname, '..', '..', '..', app, 'internal', 'fliptuser', 'vectors.json')
);

/** vectors.json as this script writes it, from today's buildFliptContext. */
export function renderFliptVectors(): string {
  const saved = process.env.FLIPT_DEPLOYMENT_ID;
  try {
    const out = cases.map((c) => {
      if (c.deploymentId === null) delete process.env.FLIPT_DEPLOYMENT_ID;
      else process.env.FLIPT_DEPLOYMENT_ID = c.deploymentId;
      const sessionUser = c.user === null ? undefined : (c.user as unknown as SessionUser);
      const context = buildFliptContext(sessionUser);
      return {
        name: c.name,
        user: c.user,
        deploymentId: c.deploymentId,
        canonical: c.canonical,
        entityId: sessionUser ? String(sessionUser.id) : null,
        // Keys sorted so the file does not depend on the builder's insertion order (Flipt reads a map).
        context: Object.fromEntries(Object.entries(context).sort(([a], [b]) => (a < b ? -1 : 1))),
      };
    });
    return (
      JSON.stringify(
        {
          generatedBy: 'apps/beacon-go/testdata/golden/flipt-context-gen.ts',
          source: 'buildFliptContext (src/server/services/feature-flags.service.ts)',
          cases: out,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    if (saved === undefined) delete process.env.FLIPT_DEPLOYMENT_ID;
    else process.env.FLIPT_DEPLOYMENT_ID = saved;
  }
}

if (process.argv[1]?.endsWith('flipt-context-gen.ts')) {
  const body = renderFliptVectors();
  for (const path of FLIPT_VECTORS_PATHS) writeFileSync(path, body);
  console.log(`wrote ${(JSON.parse(body) as { cases: unknown[] }).cases.length} cases`);
}
