import { blockAuthorFeeQuotedCounter } from '~/server/prom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
// Type-only: names the shape `importOriginal()` returns for the step registry
// mock below. A `typeof import(...)` annotation there is an eslint error
// (`consistent-type-imports`), so the type is imported up here instead.
import type * as BlockStepsModule from '~/server/services/blocks/steps';
import type { PGlite } from '@electric-sql/pglite';
import type * as FliptClient from '~/server/flipt/client';
import type * as AppBlockRuntimeMetrics from '~/server/metrics/app-block-runtime.metrics';
// Type-only: names the shape `vi.importActual()` returns for the settle service
// in the pass-through seam tests below. An inline `typeof import(...)` there is an
// eslint error (`consistent-type-imports`).
import type * as CustomComfySettleModule from '~/server/services/blocks/custom-comfy-settle.service';

/**
 * Coverage for the three workflow procedures on blocksRouter. Each procedure
 * has multiple error gates — token validity, scope, context binding,
 * authenticated-subject, budget, version belongs to model. We exercise each
 * gate independently so a regression that loosens one is caught.
 *
 * Strategy: mock every dependency at the module boundary (JWT verify, orchestrator
 * services, DB lookups, user service) so the router runs in-process and we can
 * assert exact arguments passed through.
 */

const {
  mockVerifyBlockToken,
  mockParseSubjectUserId,
  mockGetOrchestratorToken,
  mockSubmitWorkflow,
  mockGetWorkflow,
  mockCancelWorkflow,
  mockCreateStepsFromGraph,
  mockBuildGenerationContext,
  mockAuditPromptServer,
  mockGetUserById,
  mockGetUserBuzzTransactions,
  mockGetUserBuzzAccount,
  mockGetDailyCompensation,
  mockCheckBlockCatalogRateLimit,
  mockGetSessionUser,
  mockIsAppBlocksEnabled,
  mockIsAppBlocksAuthorEnabled,
  mockIsAppBlocksAuthorFeeEnabled,
  mockDailyBoostApply,
  mockDailyBoostGetDetails,
  mockGetUserBuzzAccounts,
  mockResolveCanGenerateForVersions,
  mockGetResourceData,
  mockGetHighestTierSubscription,
  mockRecordSpendAttribution,
} = vi.hoisted(() => ({
  mockVerifyBlockToken: vi.fn(),
  // getMyViewer reads the viewer's ban/mute/deleted state from dbWrite.user
  // (the PRIMARY, like /blocks/me). Hoisted so tests can drive it + reset it.
  mockParseSubjectUserId: vi.fn(),
  mockGetOrchestratorToken: vi.fn(),
  mockSubmitWorkflow: vi.fn(),
  mockGetWorkflow: vi.fn(),
  mockCancelWorkflow: vi.fn(),
  mockCreateStepsFromGraph: vi.fn(),
  mockBuildGenerationContext: vi.fn(),
  mockAuditPromptServer: vi.fn(),
  mockGetUserById: vi.fn(),
  // Buzz self-read bridges (getMyBuzzTransactions/Accounts + getMyDailyCompensation).
  mockGetUserBuzzTransactions: vi.fn(),
  mockGetUserBuzzAccount: vi.fn(),
  mockGetDailyCompensation: vi.fn(),
  mockCheckBlockCatalogRateLimit: vi.fn(async () => ({ allowed: true })),
  // assertAppBlocksEnabledForTokenUser now resolves the FULL SessionUser (so the
  // Flipt context carries the real tier/isMember). isAppBlocksEnabled is mocked
  // here, but getSessionUser must still be stubbed so the real resolver doesn't
  // hit the DB/redis.
  mockGetSessionUser: vi.fn(),
  // Complete `redis` client stub. `checkBlockCatalogRateLimit` (used by the buzz
  // self-read mutations) calls incrBy/expire/ttl on this client; the buzz mutations
  // also mock the limiter itself (below), but stubbing every method the client
  // exposes keeps ANY redis path — the limiter or a transitive cache read — from
  // crashing with `redis.<fn> is not a function` in the preview (get/set alone
  // was the gap the pr-preview surfaced).
  // sysRedis surface used by the cumulative Buzz-cap (audit A7). Default to an
  // empty window (get → null) so the cap is non-binding unless a test seeds it.
  mockIsAppBlocksEnabled: vi.fn(async () => true),
  // Developer soft-launch (Phase B): the runtime AUTHZ gate now checks the
  // `appBlocksAuthor` capability against the token subject (was: isModerator).
  // Default mirrors the mod floor so existing mod-subject happy paths pass.
  mockIsAppBlocksAuthorEnabled: vi.fn(
    async (opts?: { user?: { isModerator?: boolean } }) => !!opts?.user?.isModerator
  ),
  // 🔴 ADDED TO A WHOLESALE MODULE MOCK THAT WAS MISSING IT, AND THE ABSENCE WAS
  // INVISIBLE. `quoteBlockAuthorFee` calls `isAppBlocksAuthorFeeEnabled()` inside
  // a try/catch that degrades to `flag-disabled`, so the mock not exporting it
  // meant every fee path in this suite was taking the CATCH arm — the fee looked
  // dark for the wrong reason, and a test that turned it on would have had no way
  // to. Defaulting to `false` reproduces the previous outcome exactly (the same
  // `flag-disabled` quote) so no existing expectation moves; the fee tests below
  // drive it to `true` explicitly.
  mockIsAppBlocksAuthorFeeEnabled: vi.fn(async () => false),
  mockDailyBoostApply: vi.fn(async () => undefined),
  mockDailyBoostGetDetails: vi.fn(async () => ({
    awarded: 0,
    awardAmount: 25,
    accountType: 'blue',
    type: 'dailyBoost',
    description: 'For claiming daily boost rewards',
    cap: 25,
    onDemand: true,
  })),
  mockGetUserBuzzAccounts: vi.fn(async () => ({ yellow: 0, blue: 0, green: 0 })),
  // W10 page branch: the canonical generation-entitlement gate. The router
  // dynamic-imports it from generation.service; we mock the module so the
  // heavy generation import graph (image.service → event-engine-common) stays
  // out of the test and we can drive canGenerate per-test. Default = a Map
  // saying the version IS generatable; FORBIDDEN tests override to false / miss.
  mockResolveCanGenerateForVersions: vi.fn(),
  // The customComfy INLINE arm's entitlement belt calls these two directly.
  // Stubbed as the belt's DATA SOURCE only — the belt itself runs for real.
  mockGetResourceData: vi.fn(),
  mockGetHighestTierSubscription: vi.fn(),
  // W3 flow A — the spend-attribution write the submit path fires
  // best-effort after a resolved submit. Mocked at the module boundary so
  // the test asserts exact (server-derived) args + that a throw here never
  // breaks submit.
  mockRecordSpendAttribution: vi.fn(),
}));

// F4: submitWorkflow dynamically imports the dev-tunnel spend backstop. Mock the
// module so the default (no active tunnel → getActiveDevTunnel null) leaves every
// existing test unchanged, and the F4 tests can drive an active dev session.
const {
  mockGetActiveDevTunnel,
  mockReserveDevSessionBuzz,
  mockRefundDevSessionBuzz,
  mockChargeDevSessionOverage,
} = vi.hoisted(() => ({
  mockGetActiveDevTunnel: vi.fn(async () => null as unknown),
  mockReserveDevSessionBuzz: vi.fn(async () => ({ allowed: true, total: 0 })),
  mockRefundDevSessionBuzz: vi.fn(async () => undefined),
  mockChargeDevSessionOverage: vi.fn(async () => undefined),
}));
// The recipe runner's attempt ledger runs over real SQL (the applied migration) in PGlite.
const { runnerPg, runnerFlag } = vi.hoisted(() => ({
  runnerPg: { current: null as PGlite | null },
  runnerFlag: { offlineGrant: true, delegate: true },
}));
vi.mock('~/server/db/kyselyDb', async () => {
  const { pgliteKysely } = await import('~/__tests__/pglite-kysely');
  return { kyselyWrite: pgliteKysely(() => runnerPg.current!) };
});
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    isFlipt: async (flag: string, ...rest: unknown[]) =>
      flag === actual.FLIPT_FEATURE_FLAGS.OAUTH_OFFLINE_GRANT
        ? runnerFlag.offlineGrant
        : (actual.isFlipt as (...a: unknown[]) => Promise<boolean>)(flag, ...rest),
    // The delegate grant's live check reads this per request; everything else it reads is PGlite.
    readFliptBoolean: async (flag: string, ...rest: unknown[]) =>
      flag === actual.FLIPT_FEATURE_FLAGS.BLOCK_DELEGATE_MINT
        ? runnerFlag.delegate
        : (actual.readFliptBoolean as (...a: unknown[]) => Promise<boolean | null>)(flag, ...rest),
  };
});
// 🔴 FIX 7 — the price-CHECK counter fires on EVERY step submit, not only on a
// divergence, so a flat "no divergence" line can be told apart from a detector
// that never ran. Mocked so the outcome label is assertable; the real emitter is
// fail-soft and would swallow everything silently.
const { mockRecordStepPriceCheck, mockRecordSubmitFailure } = vi.hoisted(() => ({
  mockRecordStepPriceCheck: vi.fn(() => undefined),
  mockRecordSubmitFailure: vi.fn((_label: string, _reason: string) => undefined),
}));
// A bare factory, so every symbol the router imports from this module must be listed
// here or it resolves to `undefined` and the router throws the moment it is called.
// `recordBlockPostSubjectRefusal` is only reached on the post preamble's unreadable-
// subject branch, which this suite does not drive — it is listed so that stays true by
// construction rather than by luck.
// `submitFailureAppBlockLabel` is the REAL one (it decides the label under test); the emitter is
// mocked so the (label, reason) pair is assertable.
vi.mock('~/server/metrics/app-block-runtime.metrics', async (importOriginal) => {
  const actual = await importOriginal<typeof AppBlockRuntimeMetrics>();
  return {
    recordStepPriceCheck: (...a: unknown[]) => mockRecordStepPriceCheck(...(a as [])),
    recordBlockPostSubjectRefusal: () => undefined,
    recordSucceededWithoutMedia: () => undefined,
    recordAppBlockSubmitFailure: (label: string, reason: string) =>
      mockRecordSubmitFailure(label, reason),
    submitFailureAppBlockLabel: actual.submitFailureAppBlockLabel,
  };
});

vi.mock('~/server/services/blocks/dev-tunnel.service', () => ({
  getActiveDevTunnel: (...a: unknown[]) => mockGetActiveDevTunnel(...(a as [])),
  reserveDevSessionBuzz: (...a: unknown[]) => mockReserveDevSessionBuzz(...(a as [])),
  refundDevSessionBuzz: (...a: unknown[]) => mockRefundDevSessionBuzz(...(a as [])),
  chargeDevSessionOverage: (...a: unknown[]) => mockChargeDevSessionOverage(...(a as [])),
}));

// G8 (per-app spend/velocity cap) + G6 (persistent output queue) — submitWorkflow
// dynamic-imports these, and listMyWorkflows dynamic-imports the queue read. Mock
// at the module boundary so we drive allow/deny + assert the fire-and-forget queue
// write; the real services are unit-tested separately.
const {
  mockReserveAppSpend,
  mockRefundAppSpend,
  mockChargeAppSpendOverage,
  mockUpsertBlockWorkflow,
  mockListMyBlockWorkflows,
  mockUpdateBlockWorkflowStatus,
} = vi.hoisted(() => ({
  mockReserveAppSpend: vi.fn(),
  mockRefundAppSpend: vi.fn(async () => undefined),
  // `kind:'step'` prepaidFixed price-divergence correction — a plain INCRBY on
  // the pinned daily key with no allow/deny semantics (see the service).
  mockChargeAppSpendOverage: vi.fn(async () => undefined),
  mockUpsertBlockWorkflow: vi.fn(async () => undefined),
  mockListMyBlockWorkflows: vi.fn(),
  // G6 — the read-model terminal flip pollWorkflow fires best-effort when it
  // observes a terminal orchestrator status. Mocked at the module boundary so
  // we assert exact (server-derived) args + that a throw here never breaks poll.
  mockUpdateBlockWorkflowStatus: vi.fn(async () => 1),
}));
vi.mock('~/server/services/blocks/app-spend-cap.service', () => ({
  reserveAppSpend: (...a: unknown[]) => mockReserveAppSpend(...(a as [])),
  refundAppSpend: (...a: unknown[]) => mockRefundAppSpend(...(a as [])),
  chargeAppSpendOverage: (...a: unknown[]) => mockChargeAppSpendOverage(...(a as [])),
}));
vi.mock('~/server/services/blocks/block-workflows.service', () => ({
  upsertBlockWorkflowOnSubmit: (...a: unknown[]) => mockUpsertBlockWorkflow(...(a as [])),
  listMyBlockWorkflows: (...a: unknown[]) => mockListMyBlockWorkflows(...(a as [])),
  updateBlockWorkflowStatus: (...a: unknown[]) => mockUpdateBlockWorkflowStatus(...(a as [])),
}));
// customComfy post-paid SETTLE-TO-ACTUAL. `persistCustomComfySettle` is awaited in
// the customComfy submit path; `settleCustomComfySpend` is called on the terminal
// poll/cancel hook. Mock at the module boundary so we assert the exact
// (server-derived) args the router passes; the service's refund logic is
// unit-tested separately in custom-comfy-settle.service.test.ts.
const { mockPersistCustomComfySettle, mockSettleCustomComfySpend } = vi.hoisted(() => ({
  mockPersistCustomComfySettle: vi.fn(async () => undefined),
  mockSettleCustomComfySpend: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/blocks/custom-comfy-settle.service', () => ({
  persistCustomComfySettle: (...a: unknown[]) => mockPersistCustomComfySettle(...(a as [])),
  settleCustomComfySpend: (...a: unknown[]) => mockSettleCustomComfySpend(...(a as [])),
}));
// audit 🔴-1 — submitWorkflow (both the txt2img + customComfy branches) now claims a
// civitai-side GEN idempotency guard BEFORE reserving/submitting. Mock claim/finalize/
// release with a STATEFUL in-memory store so the router's USE of the guard (in-flight
// 409, replay cached snapshot, release-on-reject, finalize-on-success, no double
// cap-INCR) is tested end-to-end; the helper's OWN redis logic is unit-tested in
// block-gen-idempotency.test.ts. `composeBlockExternalId` + BLOCK_IDEMPOTENCY_KEY_REGEX
// stay REAL (importActual) so the externalId namespacing + zod charset still apply.
const { mockClaimGen, mockFinalizeGen, mockReleaseGen, genIdemStore } = vi.hoisted(() => ({
  genIdemStore: new Map<string, unknown>(),
  mockClaimGen: vi.fn(),
  mockFinalizeGen: vi.fn(),
  mockReleaseGen: vi.fn(),
}));
vi.mock('~/server/utils/block-gen-idempotency', async (importActual) => {
  const actual = await importActual<object>();
  return {
    ...actual,
    claimGenIdempotency: (...a: unknown[]) => mockClaimGen(...(a as [])),
    finalizeGenIdempotency: (...a: unknown[]) => mockFinalizeGen(...(a as [])),
    releaseGenIdempotency: (...a: unknown[]) => mockReleaseGen(...(a as [])),
  };
});
// submitWorkflow fires recordScopeInvocation (detached) which dynamic-imports the
// REAL, heavy user-app-surface.service. That first-time real import serializes the
// module runner and starves the sibling detached fire-and-forget writes (G6 queue),
// making their timing non-deterministic. Mock it (this file exercises no other
// user-app-surface proc) so every detached write settles promptly.
vi.mock('~/server/services/blocks/user-app-surface.service', () => ({
  recordScopeInvocation: vi.fn(async () => undefined),
}));

// Spread the ORIGINAL rather than replacing the module: `blocks.router.ts` also
// imports `blockPerCallBudget` from here, and every submit gate's budget
// comparison goes through it. Stubbing the module wholesale drops that export,
// so each gate would compare against `undefined` — and `x > undefined` is
// always false, i.e. the budget gate silently stops rejecting anything.
vi.mock('~/server/middleware/block-scope.middleware', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  verifyBlockToken: mockVerifyBlockToken,
  parseSubjectUserId: (...args: unknown[]) => mockParseSubjectUserId(...args),
}));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: mockGetOrchestratorToken,
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({
  submitWorkflow: mockSubmitWorkflow,
  getWorkflow: mockGetWorkflow,
  cancelWorkflow: mockCancelWorkflow,
}));
// The router builds the txt2img step via the generation-graph pipeline
// (dynamically imported inside `createBlockTextToImageStep`): it calls
// `buildGenerationContext` for the external ctx, then
// `createWorkflowStepsFromGraphInput` for the step array (router takes steps[0]).
vi.mock('~/server/services/orchestrator/orchestration-new.service', () => ({
  buildGenerationContext: mockBuildGenerationContext,
  createWorkflowStepsFromGraphInput: mockCreateStepsFromGraph,
}));
vi.mock('~/server/services/orchestrator/promptAuditing', () => ({
  auditPromptServer: mockAuditPromptServer,
}));

// ─────────────────────────────────────────────────────────────────────────────
// 🔴 A `'promptAudit'` FIXTURE ENTRY, injected into the step registry.
//
// WHY THIS EXISTS. The moderation posture `'promptAudit'` is implemented but NO
// shipped entry declares it (Tranche 1 is `convert-image`, posture `'none'`).
// A test written against the real population could therefore only assert
// "nothing audits", which is green whatever the router does — a test whose
// condition cannot vary. Widening the registry POPULATION (and nothing else)
// makes the real router branch reachable, so the assertions below have a way to
// fail.
//
// PASS-THROUGH BY CONSTRUCTION: every other export is `actual`, and `getStep`
// falls back to `actual.getStep` for every id but this one — so the
// `convert-image` tests in this file exercise exactly the shipped entry. The
// unchanged pass count for the rest of the suite is the evidence.
// ─────────────────────────────────────────────────────────────────────────────
const { AUDITED_STEP_ID } = vi.hoisted(() => ({ AUDITED_STEP_ID: 'fixture-audited-step' }));
const { DIVERGENT_STEP_ID } = vi.hoisted(() => ({
  DIVERGENT_STEP_ID: 'fixture-divergent-step',
}));
// 🔴 A FIXTURE WHOSE TWO DECLARED FLOORS LEGITIMATELY DISAGREE. The registry's
// load-time invariant ties `estimateBuzz(canonicalParamsFor(v))` to
// `priceForVariant(v)` — at CANONICAL params only — and nothing re-checks it at
// request time. `estimateBuzz` takes PARAMS, so an entry can satisfy the
// invariant and still answer differently for a request. That is registrable, it
// is asserted below, and it is exactly the shape that makes the estimate's floor
// and the submit's floor two different numbers.
const { SPLIT_FLOOR_STEP_ID } = vi.hoisted(() => ({
  SPLIT_FLOOR_STEP_ID: 'fixture-split-floor-step',
}));
// 🔴 THE MIRROR OF THE SPLIT-FLOOR FIXTURE, and it exists because the FIRST
// attempt at that fix reasoned wrongly. The claim was that `estimateBuzz` can
// only differ UPWARD from `priceForVariant`; the split-floor entry disproves it
// downward, and this one disproves it upward — the direction is simply not
// fixed. This one makes the no-quote FALLBACK observable: canonical params take
// the cheap branch so the load-time invariant holds, while a `{pricey: true}`
// request answers `estimateBuzz` 9 against `priceForVariant` 5.
const { HIGH_ESTIMATE_STEP_ID } = vi.hoisted(() => ({
  HIGH_ESTIMATE_STEP_ID: 'fixture-high-estimate-step',
}));
// A registry entry that forwards an OPTIONAL url param into its built input, at a key
// the request picks. Its canonical params omit it, so it registers cleanly.
const { POSITION_STEP_ID } = vi.hoisted(() => ({
  POSITION_STEP_ID: 'fixture-position-step',
}));
vi.mock('~/server/services/blocks/steps', async (importOriginal) => {
  const actual = await importOriginal<typeof BlockStepsModule>();
  const z = await import('zod');
  const auditedFixtureStep = {
    id: AUDITED_STEP_ID,
    orchestratorType: 'fixtureAuditedType',
    billingMode: 'prepaidFixed' as const,
    moderationPosture: 'promptAudit' as const,
    resourcePolicy: { kind: 'none' as const },
    // `.strict()`, like every registered entry: an unknown param is REJECTED.
    paramSchema: z.object({ prompt: z.string().min(1) }).strict(),
    variants: ['default'],
    resolveVariant: () => 'default',
    canonicalParamsFor: () => ({ prompt: 'canonical' }),
    auditableText: (p: { prompt: string }) => ({
      prompt: p.prompt,
      negativePrompt: 'fixture-negative',
    }),
    priceForVariant: () => 1,
    estimateBuzz: () => 1,
    buildStep: (p: { prompt: string }) => ({
      $type: 'fixtureAuditedType',
      input: { prompt: p.prompt },
    }),
    extractOutput: () => [
      { url: 'https://blobs.example/f.webp', width: null, height: null, nsfwLevel: null },
    ],
    canonicalOutputFor: () => ({}),
  };
  // The fixture must itself satisfy every load-time invariant — otherwise these
  // tests would be exercising a shape the registry would never accept, and a
  // green result would say nothing about a real entry.
  // 🔴 A PARAMS-DEPENDENT BUILDER — the shape the router's request-time $type
  // re-assert exists for. Its CANONICAL params build the declared type, so it
  // satisfies every load-time invariant (asserted below, which is the point:
  // this entry REGISTERS CLEANLY). Only a request supplying `flip: true`
  // diverges, and only the router can see that.
  const divergentFixtureStep = {
    id: DIVERGENT_STEP_ID,
    orchestratorType: 'fixtureDivergentType',
    billingMode: 'prepaidFixed' as const,
    moderationPosture: 'none' as const,
    resourcePolicy: { kind: 'none' as const },
    paramSchema: z.object({ flip: z.boolean() }).strict(),
    variants: ['default'],
    resolveVariant: () => 'default',
    canonicalParamsFor: () => ({ flip: false }),
    priceForVariant: () => 1,
    estimateBuzz: () => 1,
    buildStep: (p: { flip: boolean }) => ({
      // Declared type for canonical params; a TEXT-PRODUCING type when flipped.
      $type: p.flip ? 'chatCompletion' : 'fixtureDivergentType',
      input: { flip: p.flip },
    }),
    extractOutput: () => [
      { url: 'https://blobs.example/d.webp', width: null, height: null, nsfwLevel: null },
    ],
    canonicalOutputFor: () => ({}),
  };
  actual.assertStepInvariants(AUDITED_STEP_ID, auditedFixtureStep as never);
  const splitFloorFixtureStep = {
    id: SPLIT_FLOOR_STEP_ID,
    orchestratorType: 'fixtureSplitFloorType',
    billingMode: 'prepaidFixed' as const,
    moderationPosture: 'none' as const,
    resourcePolicy: { kind: 'none' as const },
    paramSchema: z.object({ cheap: z.boolean() }).strict(),
    variants: ['default'],
    resolveVariant: () => 'default',
    // Canonical params take the EXPENSIVE branch, so the load-time invariant
    // (estimateBuzz(canonical) === priceForVariant) holds and this registers.
    canonicalParamsFor: () => ({ cheap: false }),
    priceForVariant: () => 5,
    estimateBuzz: (p: { cheap: boolean }) => (p.cheap ? 1 : 5),
    buildStep: (p: { cheap: boolean }) => ({
      $type: 'fixtureSplitFloorType',
      input: { cheap: p.cheap },
    }),
    extractOutput: () => [
      { url: 'https://blobs.example/s.webp', width: null, height: null, nsfwLevel: null },
    ],
    canonicalOutputFor: () => ({}),
  };
  // 🔴 THIS ASSERTION IS THE EXPLOIT, WRITTEN DOWN. It passes — a
  // params-dependent builder is registrable — which is precisely why the
  // load-time gate alone is not sufficient.
  actual.assertStepInvariants(DIVERGENT_STEP_ID, divergentFixtureStep as never);
  // 🔴 IT REGISTERS CLEANLY — the second half of the exploit written down. Only a
  // request supplying `cheap: true` splits the two floors apart.
  actual.assertStepInvariants(SPLIT_FLOOR_STEP_ID, splitFloorFixtureStep as never);
  const highEstimateFixtureStep = {
    ...splitFloorFixtureStep,
    id: HIGH_ESTIMATE_STEP_ID,
    orchestratorType: 'fixtureHighEstimateType',
    paramSchema: z.object({ pricey: z.boolean() }).strict(),
    canonicalParamsFor: () => ({ pricey: false }),
    priceForVariant: () => 5,
    estimateBuzz: (p: { pricey: boolean }) => (p.pricey ? 9 : 5),
    buildStep: (p: { pricey: boolean }) => ({
      $type: 'fixtureHighEstimateType',
      input: { pricey: p.pricey },
    }),
  };
  actual.assertStepInvariants(HIGH_ESTIMATE_STEP_ID, highEstimateFixtureStep as never);
  const positionFixtureStep = {
    ...splitFloorFixtureStep,
    id: POSITION_STEP_ID,
    orchestratorType: 'fixturePositionType',
    paramSchema: z
      .object({ url: z.string().optional(), at: z.enum(['weightsUrl', 'image']).optional() })
      .strict(),
    canonicalParamsFor: () => ({}),
    priceForVariant: () => 5,
    estimateBuzz: () => 5,
    buildStep: (p: { url?: string; at?: 'weightsUrl' | 'image' }) => ({
      $type: 'fixturePositionType',
      input: p.url ? { [p.at ?? 'weightsUrl']: p.url } : {},
    }),
  };
  actual.assertStepInvariants(POSITION_STEP_ID, positionFixtureStep as never);
  return {
    ...actual,
    // The wire `step` enum is DERIVED from this, so widening it is what lets the
    // fixture id past `blockStepBodySchema` and into the handler.
    REGISTERED_STEP_IDS: [
      ...actual.REGISTERED_STEP_IDS,
      AUDITED_STEP_ID,
      DIVERGENT_STEP_ID,
      SPLIT_FLOOR_STEP_ID,
      HIGH_ESTIMATE_STEP_ID,
      POSITION_STEP_ID,
    ],
    getStep: (id: string) =>
      id === AUDITED_STEP_ID
        ? (auditedFixtureStep as never)
        : id === DIVERGENT_STEP_ID
        ? (divergentFixtureStep as never)
        : id === SPLIT_FLOOR_STEP_ID
        ? (splitFloorFixtureStep as never)
        : id === HIGH_ESTIMATE_STEP_ID
        ? (highEstimateFixtureStep as never)
        : id === POSITION_STEP_ID
        ? (positionFixtureStep as never)
        : actual.getStep(id),
  };
});
vi.mock('~/server/services/user.service', () => ({
  getUserById: mockGetUserById,
}));
vi.mock('~/server/auth/session-client', () => ({
  sessionClient: { getSessionUserById: (...args: unknown[]) => mockGetSessionUser(...args) },
}));
// blocks.router transitively pulls in many redis-cache modules that read
// `REDIS_KEYS.<GROUP>.<KEY>` AT IMPORT TIME. The real keys live in redis/client
// (which connects on import, so we can't importActual it). A hand-trimmed
// REDIS_KEYS is whack-a-mole — it flakily threw on whichever key the load order
// reached first (RESOURCE_DATA, then CACHES.TAG_IDS_FOR_IMAGES, ...). `completeKeys`
// keeps the few values the tests assert on and auto-vivifies ANY other key to a
// deterministic placeholder string instead of `undefined.X`, ending the flake.
const { completeKeys } = vi.hoisted(() => {
  const group = (explicit: Record<string, string>, name: string): Record<string, string> =>
    new Proxy(explicit, {
      get: (t, k) =>
        k in t ? (t as any)[k] : typeof k === 'string' ? `mock:${name}:${k}` : (t as any)[k],
    });
  const completeKeys = (explicit: Record<string, Record<string, string>>) =>
    new Proxy(explicit, {
      get: (t, g) =>
        g in t
          ? group((t as any)[g], g as string)
          : typeof g === 'string'
          ? group({}, g)
          : (t as any)[g],
    });
  return { completeKeys };
});

vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksEnabled: mockIsAppBlocksEnabled,
  isAppBlocksAuthorEnabled: mockIsAppBlocksAuthorEnabled,
  isAppBlocksAuthorFeeEnabled: mockIsAppBlocksAuthorFeeEnabled,
}));
vi.mock('~/server/rewards/active/dailyBoost.reward', () => ({
  dailyBoostReward: {
    apply: (...args: unknown[]) => mockDailyBoostApply(...args),
    getUserRewardDetails: (...args: unknown[]) => mockDailyBoostGetDetails(...args),
  },
}));
vi.mock('~/server/services/buzz.service', () => ({
  getUserBuzzAccounts: (...args: unknown[]) => mockGetUserBuzzAccounts(...args),
  getUserBuzzTransactions: (...args: unknown[]) => mockGetUserBuzzTransactions(...args),
  getUserBuzzAccount: (...args: unknown[]) => mockGetUserBuzzAccount(...args),
  getDailyCompensationRewardByUser: (...args: unknown[]) => mockGetDailyCompensation(...args),
}));
// The per-CELL bucket `estimateWorkflowBatch` charges beside the catalog one. Its own
// `vi.hoisted` so the batch suite can assert the exact arguments it is charged with.
const { mockCheckBlockEstimateCellsRateLimit } = vi.hoisted(() => ({
  mockCheckBlockEstimateCellsRateLimit: vi.fn(async (...args: unknown[]) => {
    void args;
    return { allowed: true };
  }),
}));
vi.mock('~/server/utils/block-catalog-rate-limit', () => ({
  checkBlockCatalogRateLimit: (...args: unknown[]) => mockCheckBlockCatalogRateLimit(...args),
  checkBlockEstimateCellsRateLimit: (...args: unknown[]) =>
    mockCheckBlockEstimateCellsRateLimit(...args),
  // `pollWorkflow` charges the DEDICATED `:poll:` bucket, not the catalog one. Declared here
  // because the router imports it: a factory that omits an export the module under test binds
  // makes every call through it throw `No "…" export is defined on the mock`.
  checkBlockPollRateLimit: async () => ({ allowed: true }),
  checkBlockSubmitRateLimit: async () => ({ allowed: true }),
  checkBlockSubmitUserRateLimit: async () => ({ allowed: true }),
}));
// 🔴 `getResourceData` IS HERE ON PURPOSE, AND IS NOT MOCKED AWAY AT THE SERVICE
// BOUNDARY. The customComfy INLINE arm's entitlement belt
// (`services/blocks/inline-comfy.service`) is deliberately left REAL in this
// suite, with only its data source stubbed. Mocking the belt itself would reduce
// every inline test below to "the router called a function I replaced", which is
// exactly the seam a per-component test cannot see: the belt can be perfectly
// correct in isolation and simply not wired in.
vi.mock('~/server/services/generation/generation.service', () => ({
  resolveCanGenerateForVersions: (...args: unknown[]) => mockResolveCanGenerateForVersions(...args),
  getResourceData: (...args: unknown[]) => mockGetResourceData(...args),
  // The global generation kill switch, read on every generation submit: on, so it admits.
  getGenerationStatusState: async () => ({
    status: { mode: 'enabled', message: null },
    known: true,
  }),
}));
vi.mock('~/server/services/subscriptions.service', () => ({
  getHighestTierSubscription: (...args: unknown[]) => mockGetHighestTierSubscription(...args),
}));
// The generation input gate is tested at these routes in blocks.router.workflowKind.test; here
// it passes, so the placeholder image urls below reach the quote and budget logic under test.
vi.mock('~/server/services/generation-input-urls', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  assertGenerationInputsUsable: async () => undefined,
}));
// W3 flow A — the submit path dynamic-imports recordSpendAttribution from
// here. Mock the whole module so we drive the spend-write behavior; the
// real service is unit-tested separately in spend-attribution.service.test.
vi.mock('~/server/services/blocks/buzz-attribution.service', () => ({
  recordSpendAttribution: (...args: unknown[]) => mockRecordSpendAttribution(...args),
}));
vi.mock('~/server/services/block-registry.service', () => ({
  BlockRegistry: {
    listForModel: vi.fn(),
    installOnModel: vi.fn(),
    updateSettings: vi.fn(),
    // W13 — updateUserSettings persists via this; default to a no-op resolve.
    upsertUserSettings: vi.fn(async () => ({ ok: true })),
    toggleEnabled: vi.fn(),
    uninstallFromModel: vi.fn(),
    // Used by resolveBlockCheckpoint to read publisher settings — return
    // an empty-settings install shape by default so the LoRA path falls
    // through to the platform fallback (which most workflow tests assert
    // against). Individual tests override as needed.
    resolveBlockInstance: vi.fn(async () => ({
      source: 'install',
      modelId: 7,
      slotId: 'model.sidebar_top',
      enabled: true,
      settings: {},
      installedByUserId: 42,
      appBlock: {
        id: 'ab_x',
        blockId: 'gen-from-model',
        appId: 'app',
        status: 'approved',
        manifest: { targets: [{ slotId: 'model.sidebar_top' }] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 33554431n },
      },
    })),
  },
}));

// blocks.router imports `rateLimit` from middleware.trpc, which transitively
// pulls in user-preferences.service → caches.ts → tag.selector (a top-level
// `Prisma.validator(...)` call). In a fresh worktree the generated Prisma client
// can't be produced (NixOS engine fetch), so evaluating that chain throws at
// import time. Mock middleware.trpc with a pass-through `rateLimit` middleware
// (built from the real, lightweight `middleware` factory) to cut the chain —
// rate-limiting isn't under test here. (Same shim the sibling
// blocks.router.subscriptions.test.ts / getInstallConfig.test.ts / flag-gate.test.ts use.)
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return {
    rateLimit: () => middleware(({ next }) => next()),
  };
});

import { blocksRouter } from '../blocks.router';
import { failureSnapshot } from '~/components/AppBlocks/failureSnapshot';
import { REDIS_SYS_KEYS } from '~/server/redis/client';
import { BlockRegistry } from '~/server/services/block-registry.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';
// W13 — the submit path fires recordScopeInvocation (detached) with a structured
// `detail`. It's mocked above; grab the mock to assert the emitted detail.
import { recordScopeInvocation } from '~/server/services/blocks/user-app-surface.service';
// Warm the module cache for the (mocked) block-workflows.service so the router's
// DETACHED `await import(...)` of it in submitWorkflow resolves promptly — like
// buzz-attribution.service, which is statically imported by the router and so
// already loaded. Without this the dynamic import of a dynamic-only mocked module
// lags by ~a test, making the fire-and-forget queue write's timing flaky.
import '~/server/services/blocks/block-workflows.service';
import { TransactionType } from '~/shared/constants/buzz.constants';
// #3520 — real collector (not a stub): the router reads `.list()` off the
// context's collector, so using the genuine implementation keeps the test
// honest about the shape it consumes.
import { createModelSubstitutionCollector } from '~/shared/generation/model-substitution';
import type { ModelSubstitutionReason } from '~/shared/generation/model-substitution';
// #4159 — the REAL validator. `createWorkflowStepsFromGraphInput` is mocked for
// this whole file, which is exactly why the LoRA defect was invisible here; the
// regression suite re-arms the hub parse inside that mock so the input the router
// builds is graded by the thing that actually rejected it in production. NOT mocked
// anywhere, so this is the shipped graph.
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { reconcileSelectors } from '~/shared/form-graph/generation/reconcile';
import { dbMock } from '~/__tests__/mocks/db.mock';
// The PASS-THROUGH arm's one control, imported REAL (the `steps` module is
// mocked above, but `orchestrator-denylist` is a sibling module and is not).
import {
  PLATFORM_INTERNAL_STEP_TYPES,
  PlatformInternalStepTypeError,
} from '~/server/services/blocks/steps/orchestrator-denylist';
import { REGISTERED_STEP_IDS } from '~/server/services/blocks/steps';
import {
  buildStarterTxt2imgGraph,
  starterComfyTxt2imgRecipe,
} from '~/server/services/blocks/recipes/starter-comfy-txt2img.recipe';
import { resolveDevBuzzBudget } from '~/server/services/blocks/dev-scoped-mint.service';
import { canAccessGenerationResource } from '~/server/utils/resource-access';
import { BLOCK_STEP_NAME } from '~/server/services/blocks/workflow.service';
import { TRAINING_WORKFLOW_TAG } from '~/server/services/orchestrator/training/workflow-state';
import {
  annotateOrchestratorMissingBlob,
  annotateOrchestratorSubmitFailure,
} from '~/server/services/orchestrator/submit-failure';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { composeBlockExternalId } from '~/server/utils/block-gen-idempotency';
import { redisMock } from '~/__tests__/mocks/redis.mock';
const mockRedis = redisMock.redis;
const mockSysRedis = redisMock.sysRedis;
redisMock.redis.set.mockImplementation(async () => undefined);
redisMock.redis.incr.mockImplementation(async () => 1);
redisMock.redis.incrBy.mockImplementation(async () => 1);
redisMock.redis.decrBy.mockImplementation(async () => 0);
redisMock.redis.expire.mockImplementation(async () => true);
redisMock.redis.ttl.mockImplementation(async () => -1);
redisMock.sysRedis.incrBy.mockImplementation(async () => 0);
redisMock.sysRedis.decrBy.mockImplementation(async () => 0);
redisMock.sysRedis.expire.mockImplementation(async () => true);
redisMock.sysRedis.ttl.mockImplementation(async () => -1);
const mockDbRead = dbMock.dbRead;
const mockDbWriteUserFindUnique = dbMock.dbWrite.user.findUnique;
/**
 * The CONSENT-BUDGET read. `getConsentBuzzBudget` goes to the PRIMARY (`dbWrite`) by
 * design — see its docblock — so this is the handle that decides whether a submit
 * takes the second reservation at all. Post-`mockReset` the shared db mock answers
 * `null` for any `findUnique`, i.e. "no grant row" → no consent budget → the pre-PR
 * behaviour, which is why every other test in this file is unaffected.
 */
const mockScopeGrantFindUnique = dbMock.dbWrite.appUserScopeGrant.findUnique;
const CONSENT_KEY_RE = /^system:blocks:consent-budget:42:apb_test:/;
/** Declare the viewer's stored per-app daily limit for the app under test. */
function withConsentBudget(buzzBudgetPerDay: number | null) {
  mockScopeGrantFindUnique.mockResolvedValue({ buzzBudgetPerDay, revokedAt: null });
}
const mockLogToAxiom = loggingMock.logToAxiom;

// Every workflow a block can legitimately name carries its producing app's provenance tag, and
// `blocks.pollWorkflow`/`cancelWorkflow` assert it. These fixtures are about other properties, so
// they carry the default claims' tag; the scoping guard itself is exercised in
// blocks.router.workflowScope.test.ts.
//
// 🔴 AND THIS FILE IS STRUCTURALLY BLIND TO THE OTHER HALF OF THAT SCOPING. It never sets
// `ORCHESTRATOR_MODE`, so it runs under the schema default `'dev'` — the one mode in which the
// VIEWER assertion short-circuits. That is why ids like `wf_1` below are fine here and would be
// refused in prod. If you clone a `pollWorkflow`/`cancelWorkflow` case out of this file, it
// inherits that blindness while looking like coverage: set the mode explicitly, as
// blocks.router.workflowScope.test.ts does.
const BLOCK_APP_TAG = 'app-block:app_test';

function validClaims(over: Record<string, unknown> = {}) {
  return {
    iss: 'civitai',
    aud: 'civitai-app-block',
    sub: 'user:42',
    iat: 0,
    exp: 0,
    jti: 'jti_test',
    blockId: 'blk_test',
    appId: 'app_test',
    blockInstanceId: 'bki_test',
    // Both modelId and slotId — the workflow path requires slotId in ctx
    // so resolveBlockCheckpoint can re-validate synthetic ids via the
    // BlockRegistry resolver.
    ctx: { modelId: 7, slotId: 'model.sidebar_top' },
    scopes: ['ai:write:budgeted'],
    buzzBudget: 50,
    ...over,
  };
}

function validBody(over: Record<string, unknown> = {}) {
  return {
    kind: 'textToImage' as const,
    modelId: 7,
    modelVersionId: 99,
    params: { prompt: 'a cat', quantity: 1 },
    ...over,
  };
}

function fakeCtx() {
  // publicProcedure chains: isAcceptableOrigin → enforceClientVersion →
  // applyDomainFeature → enforceTokenScope. We supply just enough of each
  // dependency to traverse them — these middlewares are exercised elsewhere;
  // the workflow procedures are what's under test.
  return {
    acceptableOrigin: true,
    user: undefined,
    apiKeyId: null,
    tokenScope: TokenScope.Full, // bypass the token-scope gate
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: false, isBlue: false, isGreen: false, isGreenSession: false } as never,
    track: undefined,
  };
}

function happyVersionLookup() {
  mockDbRead.modelVersion.findUnique.mockResolvedValue({
    id: 99,
    baseModel: 'SDXL 1.0',
    modelId: 7,
    status: 'Published',
    model: { id: 7, type: 'Checkpoint' },
  });
}

function happyUser() {
  // Phase 2: App Blocks is moderator-only, and the runtime procedures now
  // assert the resolved viewer (from the block token) isModerator via
  // getUserById. The happy path therefore needs a moderator subject.
  // getUserById is called BOTH by assertViewerIsModerator (select id+isMod)
  // AND by getBlockSessionUser (submit path). A single mock resolution
  // covers both since they read overlapping fields.
  mockGetUserById.mockResolvedValue({
    id: 42,
    isModerator: true,
    tier: 'free',
    email: 'u@example.com',
    username: 'u',
  });
}

beforeEach(() => {
  for (const fn of [
    mockVerifyBlockToken,
    mockParseSubjectUserId,
    mockGetOrchestratorToken,
    mockSubmitWorkflow,
    mockGetWorkflow,
    mockCancelWorkflow,
    mockCreateStepsFromGraph,
    mockBuildGenerationContext,
    mockAuditPromptServer,
    mockGetUserById,
    mockGetSessionUser,
    mockDbRead.modelVersion.findUnique,
    mockIsAppBlocksEnabled,
    mockIsAppBlocksAuthorFeeEnabled,
    mockDailyBoostApply,
    mockDailyBoostGetDetails,
    mockGetUserBuzzAccounts,
    mockGetUserBuzzTransactions,
    mockGetUserBuzzAccount,
    mockGetDailyCompensation,
    mockCheckBlockCatalogRateLimit,
    mockLogToAxiom,
    mockSysRedis.get,
    mockSysRedis.incrBy,
    mockSysRedis.decrBy,
    mockSysRedis.expire,
    mockSysRedis.ttl,
    // `del`/`set` are driven by the pass-through settle SEAM tests. Unreset, a
    // leaked `del -> 1` would let a later test past `if (removed !== 1) return`
    // and go green for the wrong reason.
    mockSysRedis.del,
    mockSysRedis.set,
    mockResolveCanGenerateForVersions,
    mockGetResourceData,
    mockGetHighestTierSubscription,
    mockRecordSpendAttribution,
    mockDbWriteUserFindUnique,
    mockIsAppBlocksAuthorEnabled,
    mockGetActiveDevTunnel,
    mockReserveDevSessionBuzz,
    mockRefundDevSessionBuzz,
    mockChargeDevSessionOverage,
    mockRecordStepPriceCheck,
    mockReserveAppSpend,
    mockRefundAppSpend,
    mockChargeAppSpendOverage,
    mockUpsertBlockWorkflow,
    mockListMyBlockWorkflows,
    mockUpdateBlockWorkflowStatus,
  ]) {
    fn.mockReset();
  }
  // G8 default: the per-app aggregate cap ALLOWS (non-binding) with a pinned
  // daily key so the refund paths have something to refund. G6 default: the
  // fire-and-forget queue write + the read resolve empty.
  mockReserveAppSpend.mockResolvedValue({
    allowed: true,
    dailyTotal: 0,
    velocityCount: 1,
    dailyKey: 'system:blocks:app-spend-cap:apb_test:day',
  });
  mockRefundAppSpend.mockResolvedValue(undefined);
  mockChargeAppSpendOverage.mockResolvedValue(undefined);
  mockUpsertBlockWorkflow.mockResolvedValue(undefined);
  mockListMyBlockWorkflows.mockResolvedValue({ items: [], nextCursor: null });
  // G6 read-model flip: default to a resolved 1-row UPDATE. Tests exercising the
  // non-terminal (never-called) + best-effort (rejects) paths override this.
  mockUpdateBlockWorkflowStatus.mockResolvedValue(1);
  // customComfy settle: default both to resolved no-ops (best-effort posture).
  mockPersistCustomComfySettle.mockReset();
  mockPersistCustomComfySettle.mockResolvedValue(undefined);
  mockSettleCustomComfySpend.mockReset();
  mockSettleCustomComfySpend.mockResolvedValue(undefined);
  // GEN idempotency (audit 🔴-1): a STATEFUL in-memory model of the SET-NX claim so
  // the router integration tests exercise acquire → in_progress/replay end-to-end.
  // `key` here is the composed `${userId}:${appBlockId}:${idempotencyKey}` — the
  // helper's real redis-key prefix is irrelevant to the router's use of the guard.
  genIdemStore.clear();
  mockClaimGen.mockReset();
  mockFinalizeGen.mockReset();
  mockReleaseGen.mockReset();
  mockClaimGen.mockImplementation(async (userId: number, appBlockId: string, key: string) => {
    const k = `${userId}:${appBlockId}:${key}`;
    const existing = genIdemStore.get(k);
    if (existing === undefined) {
      genIdemStore.set(k, '__in_progress__'); // sentinel — not yet finalized
      return { state: 'acquired', key: k };
    }
    if (existing && typeof existing === 'object' && 'result' in (existing as object)) {
      return { state: 'replay', result: (existing as { result: unknown }).result };
    }
    return { state: 'in_progress' };
  });
  mockFinalizeGen.mockImplementation(async (key: string, result: unknown) => {
    genIdemStore.set(key, { result });
  });
  mockReleaseGen.mockImplementation(async (key: string) => {
    genIdemStore.delete(key);
  });
  // F4 defaults: no active dev tunnel (getActiveDevTunnel → null) so the dev
  // spend backstop is inert for every non-dev test. The F4 tests override these.
  mockGetActiveDevTunnel.mockResolvedValue(null);
  mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 0 });
  mockRefundDevSessionBuzz.mockResolvedValue(undefined);
  mockChargeDevSessionOverage.mockResolvedValue(undefined);
  // W3 flow A default: the spend-attribution write resolves successfully.
  // Tests that exercise best-effort override it to reject.
  mockRecordSpendAttribution.mockResolvedValue({
    written: true,
    row: {
      id: 'bsa_x',
      status: 'pending',
      appOwnerShareCents: 0,
      spendSharePct: 0,
      grossValueCents: 0,
      rateCardVersion: 'v4',
      voidedReason: null,
    },
  });
  // Buzz-cap (audit A7): default to an empty window so the cap is non-binding
  // unless a test seeds prior spend. The cap is now an atomic reserve (INCRBY
  // returns the new running total) + refund (DECRBY); default incrBy → cost so
  // the reservation stays under the 50,000 cap unless a test overrides it.
  mockSysRedis.get.mockResolvedValue(null);
  mockSysRedis.incrBy.mockResolvedValue(0);
  mockSysRedis.decrBy.mockResolvedValue(0);
  mockSysRedis.expire.mockResolvedValue(true);
  mockSysRedis.ttl.mockResolvedValue(-1);
  // Buzz self-read bridges: default the per-instance rate limit to allowed.
  mockCheckBlockCatalogRateLimit.mockResolvedValue({ allowed: true });
  // getMyViewer: default the viewer to an active (non-banned, non-muted,
  // non-deleted) user. Ban/mute/deleted tests override this.
  mockDbWriteUserFindUnique.mockResolvedValue({
    id: 42,
    username: 'u',
    bannedAt: null,
    muted: false,
    deletedAt: null,
  });
  // Defaults — every test starts with the flag on, a valid claim, an
  // authenticated subject, a fresh user/version row. Tests override only the
  // gate they're exercising. NB: mockReset wipes the implementation, so the
  // default has to be re-set every beforeEach (not just at hoisted-init time).
  mockIsAppBlocksEnabled.mockImplementation(async () => true);
  // 🔴 THE FEE FLAG DEFAULTS TO `false` FOR EVERY TEST IN THIS FILE, AND IT IS
  // RESET HERE RATHER THAN RESTORED IN A TEST BODY. The author-fee suite drives
  // it to `true`; a restore written at the end of that test's body does not run
  // when an assertion above it throws, so one failure would flip the flag on for
  // every later test and bury the real failure under a cascade. Being in the
  // `mockReset` list above is not sufficient — `mockReset` wipes the hoisted
  // implementation too, so the default has to be re-established every time.
  mockIsAppBlocksAuthorFeeEnabled.mockImplementation(async () => false);
  // Developer soft-launch (Phase B): default the AUTHOR gate to the mod floor —
  // the default subject is a mod, so every happy-path test passes
  // assertViewerIsAppDeveloper. FORBIDDEN tests drive a non-author subject.
  mockIsAppBlocksAuthorEnabled.mockImplementation(
    async (opts?: { user?: { isModerator?: boolean } }) => !!opts?.user?.isModerator
  );
  // Phase 2 → soft-launch: default the resolved viewer to a moderator so every
  // happy-path test passes the runtime AUTHZ gate. FORBIDDEN tests override this
  // to a non-author (or vanished) subject.
  mockGetUserById.mockResolvedValue({
    id: 42,
    isModerator: true,
    tier: 'free',
    email: 'u@example.com',
    username: 'u',
  });
  // BOTH runtime gates (assertAppBlocksEnabledForTokenUser for the enabled
  // kill-switch AND assertViewerIsAppDeveloper for authz) resolve the subject via
  // sessionClient.getSessionUserById — default to a moderator so both pass. The
  // FORBIDDEN / vanished-viewer tests override THIS resolver (not getUserById).
  mockGetSessionUser.mockResolvedValue({ id: 42, isModerator: true, tier: 'free' });
  mockParseSubjectUserId.mockImplementation((sub: string) => (sub === 'anon' ? null : 42));
  mockGetOrchestratorToken.mockResolvedValue('orch_token');
  mockAuditPromptServer.mockResolvedValue(undefined);
  mockBuildGenerationContext.mockResolvedValue({ externalCtx: {} });
  // createWorkflowStepsFromGraphInput returns `{ steps, workflowMetadata }`; the
  // block path is single-step txt2img, so default to one step (router takes
  // steps[0]). `workflowMetadata` is the queue/remix metadata the REAL submit
  // attaches and the whatIf submit omits — the graph yields it ONLY on real
  // (non-whatIf) calls, so default to undefined here and override per-test.
  mockCreateStepsFromGraph.mockResolvedValue({
    steps: [{ $type: 'textToImage', name: 's1', input: {} }],
    workflowMetadata: undefined,
  });
  // Daily-boost autoclaim defaults: balance high enough that no claim
  // fires unless a test explicitly drops it. Reward details say boost is
  // unclaimed today with the standard 25 awardAmount. Tests that exercise
  // autoclaim paths override either the balance or the details.
  mockDailyBoostApply.mockResolvedValue(undefined);
  mockDailyBoostGetDetails.mockResolvedValue({
    awarded: 0,
    awardedCount: 0,
    awardAmount: 25,
    accountType: 'blue',
    type: 'dailyBoost',
    description: 'For claiming daily boost rewards',
    cap: 25,
    onDemand: true,
  });
  mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 10000, blue: 0, green: 0 });
  mockLogToAxiom.mockResolvedValue(undefined);
  // Default: the picked version IS generatable (page branch happy path). Tests
  // that exercise the entitlement gate override to canGenerate:false or an
  // empty Map (version missing → fail-closed).
  mockResolveCanGenerateForVersions.mockImplementation(
    async (versions: Array<{ id: number }>) =>
      new Map(versions.map((v) => [v.id, { canGenerate: true }]))
  );
});
// `authorizeBlockBridgeToken` resolves the backing app_blocks row on every bridge proc and
// refuses a missing or non-approved one. The shared db mock answers `null` by default, so
// without this every call here would 404 on a condition none of these tests is about.
beforeEach(() => {
  dbMock.dbRead.appBlock.findUnique.mockResolvedValue({ status: 'approved' });
  // Every Civitai version a customComfy step names exists, on a base model apps may use.
  dbMock.dbRead.modelVersion.findMany.mockImplementation((async (args: {
    where: { id: { in: number[] } };
  }) =>
    args.where.id.in.map((id) => ({
      id,
      status: 'Published',
      availability: 'Public',
      model: { userId: 1 },
      baseModel: 'ZImageTurbo',
    }))) as never);
});

describe('delegate block tokens (mintOrigin: delegate)', () => {
  const DELEGATE_CLIENT = 'dcl_test';
  const LEDGER_MIGRATION =
    'packages/civitai-db-schema/prisma/migrations/20271204120000_recipe_runner_ledger/migration.sql';
  const DELEGATE_MIGRATION =
    'packages/civitai-db-schema/prisma/migrations/20280103120000_block_delegate_mint/migration.sql';

  const delegateClaims = (over: Record<string, unknown> = {}) =>
    validClaims({
      mintOrigin: 'delegate',
      delegateClientId: DELEGATE_CLIENT,
      appBlockId: 'apb_test',
      sub: 'user:42',
      buzzBudget: 100,
      ...over,
    });

  async function attemptRows() {
    return (
      await runnerPg.current!.query<{
        state: string;
        workflow_id: string | null;
        external_id: string | null;
        reserved_amount: number;
      }>(
        `SELECT state, workflow_id, external_id, reserved_amount FROM block_delegate_attempts
         ORDER BY created_at`
      )
    ).rows;
  }

  function whatIfThen(real: () => Promise<unknown>) {
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
      .mockImplementationOnce(real as never);
  }

  beforeEach(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const { readFileSync } = await import('node:fs');
    runnerFlag.delegate = true;
    runnerPg.current = new PGlite();
    await runnerPg.current.exec(`
      CREATE TABLE "User" (id int PRIMARY KEY);
      CREATE TABLE "OauthClient" (id text PRIMARY KEY, "userId" int, "isConfidential" boolean,
        "skipConsent" boolean, grants text[], "accessMode" text);
      CREATE TABLE app_blocks (id text PRIMARY KEY, app_id text, block_id text, status text);
      CREATE TABLE "OauthConsent" (id serial PRIMARY KEY, "userId" int, "clientId" text,
        "offlineGrantedAt" timestamp(3));
      INSERT INTO "User" VALUES (42);
      INSERT INTO "OauthClient" VALUES
        ('${DELEGATE_CLIENT}', -1, true, false, '{authorization_code,refresh_token}', 'open');
      INSERT INTO app_blocks VALUES ('apb_test', 'app_test', 'blk_test', 'approved');
    `);
    await runnerPg.current.exec(readFileSync(LEDGER_MIGRATION, 'utf8'));
    await runnerPg.current.exec(readFileSync(DELEGATE_MIGRATION, 'utf8'));
    await runnerPg.current.exec(`
      INSERT INTO block_delegate_bindings (client_id, app_block_id, created_by_user_id)
        VALUES ('${DELEGATE_CLIENT}', 'apb_test', 1);
      INSERT INTO "OauthConsent" ("userId", "clientId", "offlineGrantedAt", "offlineBuzzLimit", "offlineBuzzPeriod")
        VALUES (42, '${DELEGATE_CLIENT}', now() - interval '2 days', 60, 'week');
    `);
  });
  afterEach(async () => {
    await runnerPg.current?.close();
    runnerPg.current = null;
  });

  const submit = (over: Record<string, unknown> = {}) =>
    blocksRouter
      .createCaller(fakeCtx() as never)
      .submitWorkflow({ blockToken: 'tok', body: validBody(), idempotencyKey: 'k1', ...over });

  it('a resolved submit records its attempt as submitted, naming the workflow', async () => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    happyVersionLookup();
    happyUser();
    whatIfThen(async () => ({
      id: 'wf_agent',
      status: 'unassigned',
      cost: { total: 25 },
      steps: [],
    }));
    const result = await submit();
    expect(result.snapshot.workflowId).toBe('wf_agent');
    expect(await attemptRows()).toEqual([
      {
        state: 'submitted',
        workflow_id: 'wf_agent',
        external_id: composeBlockExternalId('apb_test', 'k1'),
        reserved_amount: 25,
      },
    ]);
  });

  it('a definite orchestrator refusal frees the attempt', async () => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    happyVersionLookup();
    happyUser();
    const { annotateOrchestratorSubmitFailure } = await import(
      '~/server/services/orchestrator/submit-failure'
    );
    whatIfThen(async () => {
      const err = new TRPCError({ code: 'BAD_REQUEST', message: 'invalid' });
      annotateOrchestratorSubmitFailure(err, { attempt: 1, status: 400 });
      throw err;
    });
    await expect(submit()).rejects.toBeDefined();
    expect((await attemptRows()).map((r) => r.state)).toEqual(['refunded']);
  });

  it('a 408 on the first attempt is a timeout, not a refusal: the attempt stays counted', async () => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    happyVersionLookup();
    happyUser();
    const { annotateOrchestratorSubmitFailure } = await import(
      '~/server/services/orchestrator/submit-failure'
    );
    whatIfThen(async () => {
      const err = new TRPCError({ code: 'TIMEOUT', message: 'request timeout' });
      annotateOrchestratorSubmitFailure(err, { attempt: 1, status: 408 });
      throw err;
    });
    await expect(submit()).rejects.toBeDefined();
    expect((await attemptRows()).map((r) => r.state)).toEqual(['unknown']);
  });

  it('an ambiguous failure keeps the attempt counted as unknown, with its external id', async () => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    happyVersionLookup();
    happyUser();
    whatIfThen(async () => {
      throw new Error('socket hang up');
    });
    await expect(submit()).rejects.toBeDefined();
    expect(await attemptRows()).toEqual([
      {
        state: 'unknown',
        workflow_id: null,
        external_id: composeBlockExternalId('apb_test', 'k1'),
        reserved_amount: 25,
      },
    ]);
  });

  it('a same-key retry while the ambiguous attempt holds the headroom is refused, never credited', async () => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    happyVersionLookup();
    happyUser();
    // 60 cap: 25 spent, then 25 held by the ambiguous attempt, leaves 10, under one 25 generation.
    whatIfThen(async () => ({ id: 'wf_k0', status: 'unassigned', cost: { total: 25 }, steps: [] }));
    await submit({ idempotencyKey: 'k0' });
    whatIfThen(async () => {
      throw new Error('socket hang up');
    });
    await expect(submit()).rejects.toBeDefined();
    await runnerPg.current!.query(
      `UPDATE block_delegate_attempts SET created_at = now() - interval '3 hours' WHERE state = 'unknown'`
    );
    whatIfThen(async () => ({
      id: 'wf_agent',
      status: 'unassigned',
      cost: { total: 25 },
      steps: [],
    }));
    await expect(submit()).rejects.toMatchObject({ message: 'delegate submit refused: cap' });
    const rows = await attemptRows();
    expect(rows.map((r) => [r.state, r.workflow_id]).sort()).toEqual([
      ['submitted', 'wf_k0'],
      ['unknown', null],
    ]);
  });

  it('a delegate submit makes one orchestrator attempt; a page-token submit keeps the default', async () => {
    happyVersionLookup();
    happyUser();
    mockVerifyBlockToken.mockResolvedValue(validClaims({ appBlockId: 'apb_test', sub: 'user:42' }));
    mockSubmitWorkflow.mockClear();
    whatIfThen(async () => ({
      id: 'wf_page',
      status: 'unassigned',
      cost: { total: 25 },
      steps: [],
    }));
    await submit({ idempotencyKey: 'kp' });
    const pageReal = mockSubmitWorkflow.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(pageReal.body).toMatchObject({ externalId: expect.any(String) });
    expect(pageReal).not.toHaveProperty('maxAttempts');

    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    whatIfThen(async () => ({
      id: 'wf_del',
      status: 'unassigned',
      cost: { total: 25 },
      steps: [],
    }));
    await submit({ idempotencyKey: 'kd' });
    const delegateReal = mockSubmitWorkflow.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(delegateReal).toMatchObject({ maxAttempts: 1 });
  });

  it('refuses a submit past the offline cap before the orchestrator is asked to run it', async () => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    happyVersionLookup();
    happyUser();
    // 60 cap: two 25s fit, the third does not.
    for (const key of ['k1', 'k2']) {
      whatIfThen(async () => ({
        id: `wf_${key}`,
        status: 'unassigned',
        cost: { total: 25 },
        steps: [],
      }));
      await submit({ idempotencyKey: key });
    }
    mockSubmitWorkflow.mockClear();
    mockSubmitWorkflow.mockResolvedValueOnce({
      id: '',
      status: 'succeeded',
      cost: { total: 25 },
      steps: [],
    });
    await expect(submit({ idempotencyKey: 'k3' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'delegate submit refused: cap',
    });
    // The whatIf only: nothing was submitted for real.
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    expect((await attemptRows()).map((r) => r.state)).toEqual(['submitted', 'submitted']);
  });

  it.each([
    [
      'customComfy',
      {
        kind: 'customComfy',
        recipe: 'seamless-pano-360',
        params: { prompt: 'a sunset over mountains', engine: 'zimage-turbo' },
      },
    ],
    [
      'workflow',
      {
        kind: 'workflow',
        steps: [{ name: 'gen', $type: 'textToImage', input: { prompt: 'a cat' } }],
      },
    ],
  ])('refuses kind %s before anything is priced or reserved', async (kind, body) => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    await expect(submit({ body })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: `delegate submit refused: kind ${kind} is not available to an agent`,
    });
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    expect(await attemptRows()).toEqual([]);
  });

  it('requires an idempotency key', async () => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    await expect(submit({ idempotencyKey: undefined })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'delegate submit refused: idempotencyKey is required',
    });
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses every call once the grant is no longer live', async () => {
    mockVerifyBlockToken.mockResolvedValue(delegateClaims());
    // The user turns offline access off after the token was minted.
    await runnerPg.current!.exec(`UPDATE "OauthConsent" SET "offlineGrantedAt" = NULL`);
    await expect(submit()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'delegated access is not active',
    });
    await expect(
      blocksRouter
        .createCaller(fakeCtx() as never)
        .pollWorkflow({ blockToken: 'tok', workflowId: '42-wf_x' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'delegated access is not active' });
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('CONTROL: an ordinary page token writes no delegate attempt', async () => {
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({ buzzBudget: 100, sub: 'user:42', appBlockId: 'apb_test' })
    );
    happyVersionLookup();
    happyUser();
    whatIfThen(async () => ({
      id: 'wf_page',
      status: 'unassigned',
      cost: { total: 25 },
      steps: [],
    }));
    const result = await submit();
    expect(result.snapshot.workflowId).toBe('wf_page');
    expect(await attemptRows()).toEqual([]);
  });
});

describe('runner block tokens (mintOrigin: runner)', () => {
  it('submitWorkflow verifies with the runner opt-in, and refuses any kind but customComfy', async () => {
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({
        mintOrigin: 'runner',
        runId: 'run_1',
        authorizationId: 'rra_1',
        runKey: 'run_1',
      })
    );
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({ blockToken: 'tok', body: validBody(), idempotencyKey: 'run_1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'runner submit refused: kind' });
    expect(mockVerifyBlockToken).toHaveBeenCalledWith('tok', {
      admitRunner: true,
      admitDelegate: true,
    });
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses runnerSlots on an ordinary token', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({ blockToken: 'tok', body: validBody(), runnerSlots: [] })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('pollWorkflow verifies without the runner opt-in', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockVerifyBlockToken).toHaveBeenCalledWith('tok', {
      admitRunner: false,
      admitDelegate: true,
    });
  });
});

describe('blocks.pollWorkflow', () => {
  it('returns a snapshot for a valid token + workflowId', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    mockGetWorkflow.mockResolvedValue({
      tags: [BLOCK_APP_TAG],
      id: 'wf_1',
      status: 'succeeded',
      cost: { total: 10 },
      steps: [
        {
          $type: 'textToImage',
          name: 's',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [{ id: 'b', url: 'https://cdn/i.png', available: true, nsfwLevel: 'pg' }],
          },
        },
      ],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
    expect(result.snapshot.workflowId).toBe('wf_1');
    expect(result.snapshot.status).toBe('succeeded');
    expect(result.snapshot.imageUrls).toEqual(['https://cdn/i.png']);
    // A submitted workflow's snapshot is not itemised: no `cost.authorFee`.
    expect(
      Object.keys(result.snapshot.cost!),
      'a poll snapshot must not carry cost.authorFee'
    ).toEqual(['total']);
    expect(result.snapshot.cost).toStrictEqual({ total: 10 });
    expect(mockGetWorkflow).toHaveBeenCalledWith({
      token: 'orch_token',
      path: { workflowId: 'wf_1' },
    });
  });

  it('rejects an invalid block token with UNAUTHORIZED', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('rejects a token missing ai:write:budgeted scope with FORBIDDEN', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: ['models:read:self'] }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects anon subjects with UNAUTHORIZED', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ sub: 'anon' }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  // ---- G6: read-model terminal flip -------------------------------------
  //
  // The orchestrator completion callback is unregistered, so `block_workflows`
  // rows never advance past `pending`. pollWorkflow (which page apps already
  // poll to terminal) mirrors an observed TERMINAL status into the read-model so
  // `listMyWorkflows` rebuilds a correct queue on reload. The flip is
  // best-effort and must never fail the poll.
  describe('read-model terminal flip (G6)', () => {
    function pollTerminal(status: 'succeeded' | 'failed' | 'expired' | 'canceled') {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_1',
        status, // orchestrator terminal status → same block-contract status
        cost: { total: 10 },
        steps: [],
      });
      return blocksRouter.createCaller(fakeCtx() as never);
    }

    it('flips the read-model once on a SUCCEEDED poll and still returns the snapshot', async () => {
      const caller = pollTerminal('succeeded');
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      expect(result.snapshot.status).toBe('succeeded');
      expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledTimes(1);
      expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledWith({
        workflowId: 'wf_1',
        status: 'succeeded',
      });
    });

    it('flips the read-model on a FAILED poll', async () => {
      const caller = pollTerminal('failed');
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      expect(result.snapshot.status).toBe('failed');
      expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledWith({
        workflowId: 'wf_1',
        status: 'failed',
      });
    });

    it('does NOT flip on a non-terminal (processing) poll — no DB write on intermediate polls', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_1',
        status: 'processing',
        cost: { total: 10 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      expect(result.snapshot.status).toBe('processing');
      expect(mockUpdateBlockWorkflowStatus).not.toHaveBeenCalled();
    });

    it('does NOT flip on a still-queued (unassigned → pending) poll', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_1',
        status: 'unassigned', // maps to the non-terminal block-contract `pending`
        cost: { total: 10 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      expect(result.snapshot.status).toBe('pending');
      expect(mockUpdateBlockWorkflowStatus).not.toHaveBeenCalled();
    });

    it('a read-model write failure NEVER breaks the poll (still returns the snapshot)', async () => {
      const caller = pollTerminal('succeeded');
      mockUpdateBlockWorkflowStatus.mockRejectedValue(new Error('db down'));
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      // The poll's contract is to return the snapshot — the flip is best-effort.
      expect(result.snapshot.status).toBe('succeeded');
    });

    it('is idempotent across repeated terminal polls (safe to flip each time)', async () => {
      const caller = pollTerminal('succeeded');
      await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      // Fired on each terminal poll — harmless, the UPDATE is an idempotent set.
      expect(mockUpdateBlockWorkflowStatus).toHaveBeenCalledTimes(2);
    });
  });
});

describe('blocks.cancelWorkflow', () => {
  it('cancels on the orchestrator then returns the canceled snapshot', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    mockCancelWorkflow.mockResolvedValue(undefined);
    mockGetWorkflow.mockResolvedValue({
      tags: [BLOCK_APP_TAG],
      id: 'wf_1',
      status: 'canceled',
      cost: { total: 3 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.cancelWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
    expect(result.snapshot.workflowId).toBe('wf_1');
    expect(result.snapshot.status).toBe('canceled');
    // A submitted workflow's snapshot is not itemised: no `cost.authorFee`.
    expect(
      Object.keys(result.snapshot.cost!),
      'a cancel snapshot must not carry cost.authorFee'
    ).toEqual(['total']);
    expect(result.snapshot.cost).toStrictEqual({ total: 3 });
    // Cancel hits the orchestrator with the VIEWER's token — that's the
    // ownership gate (the orchestrator 403/404s for non-owned workflows).
    expect(mockCancelWorkflow).toHaveBeenCalledWith({ workflowId: 'wf_1', token: 'orch_token' });
    // Then re-reads the workflow to return the terminal snapshot.
    expect(mockGetWorkflow).toHaveBeenCalledWith({
      token: 'orch_token',
      path: { workflowId: 'wf_1' },
    });
  });

  it('rejects an invalid block token with UNAUTHORIZED and never calls cancel', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.cancelWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockCancelWorkflow).not.toHaveBeenCalled();
  });

  it('rejects a token missing ai:write:budgeted scope with FORBIDDEN', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: ['models:read:self'] }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.cancelWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockCancelWorkflow).not.toHaveBeenCalled();
  });

  it('rejects anon subjects with UNAUTHORIZED', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ sub: 'anon' }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.cancelWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

// 🔴 RESTRICTED OUTPUTS ON THE SUBMIT REPLY. The poll / cancel / listing / publish
// procedures are run end to end with a restricted fixture in
// `blocks.router.restrictedOutputs.seam.test.ts`; the submit lives here because this
// suite carries its mocks. A submit reply normally has no output yet, but an
// orchestrator answering with a finished workflow must not hand the block a restricted
// url either.
describe('blocks.submitWorkflow — a restricted output on the reply', () => {
  const OK = 'https://cdn/submit-ok.png';
  const SECRET = 'https://cdn/submit-restricted.png';

  it.each([
    ['an SFW app', undefined, 'ceiling'],
    ['a mature app', 1 | 2 | 4 | 8 | 16, 'pool'],
  ] as const)('%s is never handed the restricted url', async (_label, maxBrowsingLevel, reason) => {
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({
        buzzBudget: 100,
        // The viewer's own level matches the domain, so the domain ceiling decides.
        ...(maxBrowsingLevel ? { maxBrowsingLevel, viewerBrowsingLevel: maxBrowsingLevel } : {}),
      })
    );
    happyVersionLookup();
    happyUser();
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'succeeded',
        cost: { total: 25 },
        allowMatureContent: false,
        steps: [
          {
            $type: 'textToImage',
            name: 's',
            status: 'succeeded',
            metadata: {},
            output: {
              images: [
                { id: 'r', url: SECRET, available: true, nsfwLevel: 'r' },
                { id: 'p', url: OK, available: true, nsfwLevel: 'pg' },
              ],
            },
          },
        ],
      });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.workflowId).toBe('wf_real');
    expect(result.snapshot.outputs).toStrictEqual([
      { restricted: true, reason },
      { url: OK, nsfwLevel: 'pg' },
    ]);
    expect(result.snapshot.imageUrls).toStrictEqual([OK]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

// 🔴 THE GUARD THAT DID NOT EXIST, AND ITS ABSENCE WAS MUTATION-PROVEN.
//
// `blockAuthorFeeQuotedCounter`'s `surface` label is derived from the
// `workflowLabel` this router passes to `quoteBlockAuthorFee`. Two comments in
// `author-fee-charge.service.ts` claimed that pairing was "pinned behaviourally
// by blocks.router.workflow.test.ts". It was not: this file had no reference to
// `workflowLabel` at all, and rewriting BOTH router literals to `'whatif'` left
// the whole suite green.
//
// Making the router import the shared constant was necessary and NOT sufficient
// — re-running that same mutant against the import-only fix STILL passed,
// because the mutant replaces the reference with a literal rather than changing
// the constant. Only an assertion on what the router actually passes closes it.
//
// This asserts through the REAL fee service (it is not mocked here) onto the
// GLOBAL prom stub, so it reads the label the counter genuinely received rather
// than one this test supplied. It does not depend on the author-fee flag: the
// `surface` label is computed on every arm, `flag-disabled` included.
describe("blocks — the author-fee quote counter's surface label", () => {
  it('an ESTIMATE reaches the fee quote as the disclosure surface', async () => {
    vi.mocked(blockAuthorFeeQuotedCounter.inc).mockClear();
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    happyVersionLookup();
    happyUser();
    mockSubmitWorkflow.mockResolvedValue({
      id: '',
      status: 'succeeded',
      cost: { total: 12 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });

    const labels = vi
      .mocked(blockAuthorFeeQuotedCounter.inc)
      .mock.calls.map((c) => c[0] as Record<string, string>);
    expect(labels.length).toBeGreaterThan(0);
    // EVERY quote this estimate produced must be on the disclosure surface. A
    // `.some()` here would pass while a second, mislabelled quote leaked onto
    // `gating` — which is the shape of the defect this guards.
    expect(labels.every((l) => l.surface === 'disclosure')).toBe(true);
  });
});

describe('blocks.estimateWorkflow', () => {
  it('returns a cost snapshot when the orchestrator whatif succeeds', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    happyVersionLookup();
    happyUser();
    mockSubmitWorkflow.mockResolvedValue({
      id: '',
      status: 'succeeded',
      cost: { total: 12 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.cost).toEqual({ total: 12, authorFee: 0 });
    // Estimate must use whatif=true so the orchestrator computes cost
    // without actually queueing the job.
    expect(mockSubmitWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ query: { whatif: true } })
    );
  });

  it('rejects when the block JWT pins a different modelId than the body', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ ctx: { modelId: 999 } }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.estimateWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects when the modelVersionId belongs to a different model', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    happyUser();
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 99,
      baseModel: 'SDXL 1.0',
      modelId: 8,
      status: 'Published',
      model: { id: 8, type: 'Checkpoint' },
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.estimateWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects an invalid token with UNAUTHORIZED', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.estimateWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('rejects a source image (img2img) on a MODEL-bound token — img2img is PAGE-only in 2a', async () => {
    // The default validClaims() is a model-bound token (ctx.modelId=7). img2img
    // via sourceImage is a page-only feature this phase, so a model-bound token
    // carrying one must be rejected fail-closed BEFORE any spend.
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.estimateWorkflow({
        blockToken: 'tok',
        body: validBody({
          sourceImage: { url: 'https://image.civitai.com/abc/def.jpeg', width: 768, height: 1024 },
        }),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  // The ARRAY form must hit the identical page-only gate. Gating only the
  // deprecated singular field would leave a model-bound token a way in.
  it('rejects sourceImages[] on a MODEL-bound token (array form, same page-only gate)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.estimateWorkflow({
        blockToken: 'tok',
        body: validBody({
          sourceImages: [
            { url: 'https://image.civitai.com/abc/a.jpeg', width: 768, height: 1024 },
            { url: 'https://image.civitai.com/abc/b.jpeg', width: 768, height: 1024 },
          ],
        }),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('blocks.submitWorkflow', () => {
  it('submits the workflow when cost <= budget', async () => {
    // The recordScopeInvocation mock isn't in the shared beforeEach reset list;
    // clear it so this test's detached call is calls[0].
    vi.mocked(recordScopeInvocation).mockClear();
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    // First call (whatif) returns the cost preview; second call (real submit)
    // returns the actual workflow.
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: 25 },
        steps: [],
      });

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.workflowId).toBe('wf_real');
    expect(result.snapshot.status).toBe('pending');
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
    // Second call is the real submit (no whatif query).
    expect(mockSubmitWorkflow.mock.calls[1][0]).not.toHaveProperty('query');
    // Prompt was audited before the orchestrator was touched.
    expect(mockAuditPromptServer).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'a cat', userId: 42 })
    );

    // W13 — the audit row carries a structured workflow.submit detail: the buzz
    // spend (NEGATIVE, absolute of the whatIf cost 25) + an ok outcome.
    await vi.waitFor(() => expect(vi.mocked(recordScopeInvocation)).toHaveBeenCalled());
    expect(vi.mocked(recordScopeInvocation).mock.calls[0][0]).toMatchObject({
      scope: 'ai:write:budgeted',
      // BOUNDED endpoint — the workflow id must NOT be interpolated into the
      // `topEndpoints` GROUP BY key; it rides in `detail.workflowId` instead.
      endpoint: 'workflow:submit',
      detail: {
        action: 'workflow.submit',
        amount: -25,
        outcome: 'ok',
        workflowId: 'wf_real',
      },
    });
  });

  it.each(['estimateWorkflow', 'submitWorkflow'] as const)(
    '%s refuses a model on a base model no app may use, before the orchestrator',
    async (procedure) => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      mockDbRead.modelVersion.findUnique.mockResolvedValue({
        id: 99,
        baseModel: 'Flux.2 Klein 9B',
        modelId: 7,
        status: 'Published',
        model: { id: 7, type: 'Checkpoint' },
      });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller[procedure]({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    }
  );

  // ---- Item 2 (gen half): idempotency key → orchestrator externalId dedupe ----
  //
  // STEP-1 GATE TEST. Verifies the load-bearing property: a same-key RETRY collapses
  // to ONE Buzz charge. The orchestrator dedupes on `(userId, externalId)` (see the
  // `submitWorkflowWithRetry` docstring in `~/server/services/orchestrator/workflows`)
  // and, on a replay, returns the EXISTING workflow with its ORIGINAL transactions
  // (no second debit). Here the orchestrator submit is mocked to model that dedupe,
  // and we assert the client key threads to `body.externalId` and that a replay mints
  // NO second charge.
  describe('idempotency key → externalId dedupe (item 2, gen half)', () => {
    // A stateful orchestrator mock: whatIf calls return a cost preview; a REAL submit
    // dedupes on `body.externalId` — a cache HIT returns the original workflow +
    // original transactions and mints NO new charge (mirrors the orchestrator).
    function installDedupingOrchestrator() {
      let chargeCount = 0;
      const byExternalId = new Map<string, unknown>();
      mockSubmitWorkflow.mockImplementation(async (arg: any) => {
        const isWhatif = arg?.query?.whatif === true;
        if (isWhatif) return { id: '', status: 'succeeded', cost: { total: 25 }, steps: [] };
        // REAL submit.
        const extId: string | undefined = arg?.body?.externalId;
        if (extId && byExternalId.has(extId)) {
          return byExternalId.get(extId); // replay → original workflow, NO new charge
        }
        chargeCount += 1;
        const wf = {
          id: `wf_${chargeCount}`,
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
          // The realized per-account Buzz DEBIT — one set per distinct charge.
          transactions: [{ id: `txn_${chargeCount}`, type: 'debit', amount: -25 }],
        };
        if (extId) byExternalId.set(extId, wf);
        return wf;
      });
      // Real-submit calls only (drop the interleaved whatIf calls).
      const realSubmitBodies = () =>
        mockSubmitWorkflow.mock.calls
          .map((c: any[]) => c[0])
          .filter((a: any) => a?.query?.whatif !== true)
          .map((a: any) => a.body);
      return { chargeCount: () => chargeCount, realSubmitBodies };
    }

    it('FORCED RETRY: two submits with the SAME key → ONE charge; the 2nd REPLAYS the cached snapshot (audit 🔴-1)', async () => {
      // UPDATED for the civitai-side gen idempotency claim (audit 🔴-1). Previously
      // both submits reached the orchestrator and its (userId, externalId) dedupe
      // collapsed the 2nd. NOW the civitai-side claim is the PRIMARY guard: the 2nd
      // same-key submit REPLAYS the first's cached snapshot and NEVER reserves or
      // re-submits (no 2nd cap-INCR, no 2nd orchestrator round-trip). The externalId
      // dedupe remains threaded on the (single) real submit as the 2nd defense layer.
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      const orch = installDedupingOrchestrator();

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const first = await caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody(),
        idempotencyKey: 'gate-key',
      });
      // happyVersionLookup/happyUser are consumed per-call in some setups; re-arm so
      // a hypothetical SECOND real submit would resolve — it must NOT be reached.
      happyVersionLookup();
      happyUser();
      const second = await caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody(),
        idempotencyKey: 'gate-key',
      });

      // 🔴 THE load-bearing assertion: exactly ONE Buzz charge across both submits.
      expect(orch.chargeCount()).toBe(1);
      // The civitai claim short-circuited the 2nd BEFORE the orchestrator — only ONE
      // real submit ever happened, carrying the namespaced externalId.
      const bodies = orch.realSubmitBodies();
      expect(bodies).toHaveLength(1);
      // Shape is `blk<NN><appBlockId><key>` — NO colon. The orchestrator validates
      // `^[A-Za-z0-9_-]+$` behind [ApiController], so a colon-delimited id is a 400.
      expect(bodies[0].externalId).toBe('blk08apb_gategate-key');
      // The first submit's snapshot was cached (finalize) and REPLAYED verbatim.
      expect(first.snapshot.workflowId).toBe('wf_1');
      expect(second.snapshot.workflowId).toBe('wf_1');
      expect(mockFinalizeGen).toHaveBeenCalledTimes(1);
      // 🟡-2: NO second cap reservation on the replay (the per-app + per-user cap
      // counters can't double-INCR because the claim short-circuits before reserve).
      expect(mockReserveAppSpend).toHaveBeenCalledTimes(1);
      // buzz-cap reserve (reserveBlockBuzzSpend → sysRedis.incrBy) ran exactly once.
      expect(mockSysRedis.incrBy).toHaveBeenCalledTimes(1);
    });

    it('CONTROL: two DIFFERENT keys → two externalIds → TWO charges (distinct gens are not deduped)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      const orch = installDedupingOrchestrator();

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody(),
        idempotencyKey: 'key-A',
      });
      happyVersionLookup();
      happyUser();
      await caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody(),
        idempotencyKey: 'key-B',
      });

      expect(orch.chargeCount()).toBe(2);
      const bodies = orch.realSubmitBodies();
      expect(bodies[0].externalId).toBe('blk08apb_gatekey-A');
      expect(bodies[1].externalId).toBe('blk08apb_gatekey-B');
    });

    // ── audit 🔴-1: the UNKEYED path is where the live double-charge lived ──────
    //
    // Threading `externalId` only when the CLIENT sends `idempotencyKey` closed
    // NOTHING on real traffic: no shipped client sends one (the SDK has zero
    // occurrences; the live tipping block hand-rolls its POST). Meanwhile the actual
    // double-charge is server-side and unconditional — `submitWorkflow` calls
    // `submitWorkflowWithRetry` with maxAttempts=3 (5xx, network and timed-out attempts
    // retried) on the real submit, and that wrapper's own doc says it adds NO idempotency key: "the
    // CALLER must set `body.externalId`". So the server now MINTS one when the client
    // sends none.
    it('🔴 UNKEYED submit MINTS a server-side externalId (a client key is NOT the gate)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      const orch = installDedupingOrchestrator();

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      const bodies = orch.realSubmitBodies();
      expect(bodies).toHaveLength(1);
      // 🔴 The load-bearing assertion: an externalId IS present without a client key.
      const extId: string = bodies[0].externalId;
      expect(typeof extId).toBe('string');
      // SERVER namespace (`bls`), structurally DISJOINT from the client `blk`
      // namespace — a minted id can never collide with a client-supplied one.
      expect(extId.startsWith('bls')).toBe(true);
      expect(extId.startsWith('blk')).toBe(false);
      // Satisfies the orchestrator contract (`^[A-Za-z0-9_-]+$`, <=128, enforced by
      // [ApiController] as a hard 400 — not a truncation).
      expect(extId).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(extId.length).toBeLessThanOrEqual(128);
      // Absent key -> the civitai redis claim is still NEVER taken (a minted id is
      // unique per request, so claiming on it could not dedupe anything). Keyed
      // clients are therefore byte-identical to before.
      expect(mockClaimGen).not.toHaveBeenCalled();
    });

    it('🔴 UNKEYED: two DISTINCT submits get DISTINCT minted ids -> two charges (no over-dedupe)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      const orch = installDedupingOrchestrator();

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      happyVersionLookup();
      happyUser();
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      const bodies = orch.realSubmitBodies();
      expect(bodies).toHaveLength(2);
      // Unique per LOGICAL request — a minted id must never fuse two genuinely
      // different generations onto one orchestrator dedupe slot.
      expect(bodies[0].externalId).not.toBe(bodies[1].externalId);
      expect(orch.chargeCount()).toBe(2);
    });

    // A backend that CREATES + CHARGES the workflow and only THEN loses the response
    // (502/504/dropped socket) — exactly the window `submitWorkflowWithRetry` retries
    // into. All 3 attempts present the SAME body object (the wrapper reuses it), so an
    // externalId minted ONCE before the loop collapses them; no externalId means a
    // fresh workflow + a fresh charge on every attempt.
    function installLossyRetryingOrchestrator({ lostResponses = 2 } = {}) {
      let chargeCount = 0;
      let lost = 0;
      const byExternalId = new Map<string, any>();
      mockSubmitWorkflow.mockImplementation(async (arg: any) => {
        if (arg?.query?.whatif === true)
          return { id: '', status: 'succeeded', cost: { total: 25 }, steps: [] };
        for (let attempt = 1; attempt <= 3; attempt++) {
          const extId: string | undefined = arg?.body?.externalId;
          let wf: any;
          if (extId && byExternalId.has(extId)) {
            wf = byExternalId.get(extId); // deduped — original workflow, NO new charge
          } else {
            chargeCount += 1;
            wf = {
              id: `wf_${chargeCount}`,
              status: 'unassigned',
              cost: { total: 25 },
              steps: [],
              transactions: [{ id: `txn_${chargeCount}`, type: 'debit', amount: -25 }],
            };
            if (extId) byExternalId.set(extId, wf);
          }
          if (lost < lostResponses) {
            lost += 1;
            continue; // the charge happened; the RESPONSE was lost -> the wrapper retries
          }
          return wf;
        }
        throw new Error('orchestrator unavailable after 3 attempts');
      });
      return { chargeCount: () => chargeCount };
    }

    it('🔴 UNKEYED + 2 LOST RESPONSES: ONE charge, not three (the double-spend this closes)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      const orch = installLossyRetryingOrchestrator({ lostResponses: 2 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      // 🔴 THE assertion the PR previously claimed but did not deliver: one user
      // action, one workflow, one Buzz charge — with NO client idempotency key.
      // Without the server-side mint this is 3.
      expect(orch.chargeCount()).toBe(1);
      expect(result.snapshot.workflowId).toBe('wf_1');
    });

    // ---- audit 🔴-1: civitai-side in-flight / replay guard ----
    it('CONCURRENT same-key: a 2nd submit while the 1st is IN-FLIGHT → 409, NO 2nd reserve/submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();

      // Gate the FIRST real orchestrator submit so it stays in-flight (claim acquired,
      // NOT finalized) while the second same-key submit races in.
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => (releaseFirst = r));
      let real = 0;
      mockSubmitWorkflow.mockImplementation(async (arg: any) => {
        if (arg?.query?.whatif === true)
          return { id: '', status: 'succeeded', cost: { total: 25 }, steps: [] };
        real += 1;
        await firstGate; // hang the first real submit
        return {
          id: 'wf_1',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
          transactions: [{ id: 'txn_1', type: 'debit', amount: -25 }],
        };
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const firstPromise = caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody(),
        idempotencyKey: 'race-key',
      });
      // Wait until the first has CLAIMED + RESERVED and is parked at the orchestrator.
      await vi.waitFor(() => {
        expect(mockReserveAppSpend).toHaveBeenCalledTimes(1);
        expect(real).toBe(1);
      });

      happyVersionLookup();
      happyUser();
      // The second same-key submit finds the in-progress sentinel → 409 CONFLICT.
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody(), idempotencyKey: 'race-key' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });

      // 🔴 The second did NOT reserve again and did NOT submit again — exactly ONE of
      // each across the race (no double cap-INCR, no double orchestrator submit).
      expect(mockReserveAppSpend).toHaveBeenCalledTimes(1);
      expect(real).toBe(1);

      releaseFirst();
      const firstResult = await firstPromise;
      expect(firstResult.snapshot.workflowId).toBe('wf_1');
    });

    it('🔴 RELEASE on the submit-THROW catch: a genuine retry with the same key can RE-RUN', async () => {
      // The MOST important release site — this IS the retry scenario. A real submit
      // that THROWS moved no money and left no reservation standing, so the claim
      // must be dropped; otherwise the sentinel 409s every retry with the same key
      // for its full 10-minute TTL and the generation becomes unlandable.
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockImplementation(async (arg: any) => {
        if (arg?.query?.whatif === true)
          return { id: '', status: 'succeeded', cost: { total: 25 }, steps: [] };
        throw new Error('orchestrator exploded');
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody(), idempotencyKey: 'throw-key' })
      ).rejects.toThrow('orchestrator exploded');

      // \U0001f534 The load-bearing assertion: the claim was RELEASED (not finalized).
      expect(mockReleaseGen).toHaveBeenCalledTimes(1);
      expect(mockFinalizeGen).not.toHaveBeenCalled();

      // ...and prove it end-to-end: the SAME key now ACQUIRES again and succeeds,
      // rather than 409-ing on a stranded sentinel.
      happyVersionLookup();
      happyUser();
      let charge = 0;
      mockSubmitWorkflow.mockImplementation(async (arg: any) => {
        if (arg?.query?.whatif === true)
          return { id: '', status: 'succeeded', cost: { total: 25 }, steps: [] };
        charge += 1;
        return { id: `wf_retry_${charge}`, status: 'unassigned', cost: { total: 25 }, steps: [] };
      });
      const retry = await caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody(),
        idempotencyKey: 'throw-key',
      });
      expect(retry.snapshot.workflowId).toBe('wf_retry_1');
    });

    it('CHARSET (audit 🟢): an idempotencyKey with a space/control char is REJECTED at the input (no claim, no submit)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody(), idempotencyKey: 'bad key\n' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      // Rejected by zod before any handler work — no claim, no orchestrator call.
      expect(mockClaimGen).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('FAIL-CLOSED: a redis error at claim time → INTERNAL_SERVER_ERROR, NO reserve, NO real submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      installDedupingOrchestrator();
      mockClaimGen.mockRejectedValueOnce(new Error('redis down'));

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody(), idempotencyKey: 'k' })
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      // Claim failed closed BEFORE the reservation + real submit.
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });

    it('RELEASE on a pre-money cap reject → a genuine retry can re-run (claim not stranded)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_gate' })
      );
      happyVersionLookup();
      happyUser();
      installDedupingOrchestrator();
      // Per-user daily cap RESERVE pushes over the ceiling (incrBy returns > cap) so
      // the submit is rejected pre-money with a failed snapshot.
      mockSysRedis.incrBy.mockResolvedValue(1_000_000);

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody(),
        idempotencyKey: 'cap-key',
      });
      expect(result.snapshot.status).toBe('failed');
      // No money moved → the claim was RELEASED (so a genuine retry can re-run), and
      // it was NOT finalized (a cap-reject is not a cached terminal success).
      expect(mockReleaseGen).toHaveBeenCalledTimes(1);
      expect(mockFinalizeGen).not.toHaveBeenCalled();
    });
  });

  // ---- G8: per-app aggregate spend + velocity cap -------------------------
  describe('per-app aggregate spend/velocity cap (G8)', () => {
    function setupSubmit(workflowId = 'wf_real') {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: workflowId,
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
    }

    it('reserves against the app cap keyed on the TOKEN appBlockId (server-derived)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, appBlockId: 'apb_from_token' })
      );
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      // appBlockId from the verified token, cost from the whatIf estimate.
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_from_token', 25);
    });

    it('REJECTS fail-safe when the per-app DAILY cap breaches — no real submit, per-user refunded', async () => {
      setupSubmit();
      mockReserveAppSpend.mockResolvedValue({
        allowed: false,
        reason: 'daily',
        dailyTotal: 999,
        velocityCount: 0,
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/app daily spend cap reached/);
      // Only the whatIf ran; the REAL submit was never reached (no spend).
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      // The per-user daily reservation made just before was refunded (DECRBY).
      expect(mockSysRedis.decrBy).toHaveBeenCalled();
    });

    it('REJECTS with the velocity message when the short-window gen ceiling breaches', async () => {
      setupSubmit();
      mockReserveAppSpend.mockResolvedValue({
        allowed: false,
        reason: 'velocity',
        dailyTotal: 0,
        velocityCount: 121,
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/rate limit/i);
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    });

    it('passes through when UNDER the cap (real submit proceeds)', async () => {
      setupSubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
      expect(mockRefundAppSpend).not.toHaveBeenCalled();
    });

    it('refunds the per-app reservation when the real submit THROWS (downstream failure)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockRejectedValueOnce(new Error('orchestrator down'));

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(caller.submitWorkflow({ blockToken: 'tok', body: validBody() })).rejects.toThrow(
        /orchestrator down/
      );
      expect(mockRefundAppSpend).toHaveBeenCalledWith(
        'system:blocks:app-spend-cap:apb_test:day',
        25
      );
    });

    it('is EXCLUDED for dev tokens (claims.dev === true → reserve never called)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100, dev: true }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });

    it('a dev-tunnel submit carries the tag the generator Queue leaves out', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, dev: true, appId: 'ephemeral-demo' })
      );
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 8 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_dev',
          status: 'unassigned',
          cost: { total: 8 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockSubmitWorkflow.mock.calls[1][0].body.tags).toEqual(
        // The literal, not WORKFLOW_TAGS.APP_BLOCK: the Queue excludes runs by this exact wire value.
        expect.arrayContaining(['app-block', 'app-block:ephemeral-demo'])
      );
    });
  });

  // ---- G6: persistent block output queue (fire-and-forget write) ----------
  describe('persistent output queue write (G6)', () => {
    // The queue write is a DETACHED promise (fire-and-forget) that itself does a
    // dynamic import — poll with vi.waitFor rather than racing a fixed flush.
    const flushMicrotasks = async () => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    };
    function happySubmit(workflowId = 'wf_real') {
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: workflowId,
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
    }

    it('writes a queue row with SERVER-DERIVED args after a resolved submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({
          buzzBudget: 100,
          appBlockId: 'apb_from_token',
          blockInstanceId: 'bki_from_token',
          sub: 'user:42',
        })
      );
      happyVersionLookup();
      happyUser();
      happySubmit('wf_real');

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      // The write is DETACHED — let it settle, then match OUR distinctive call by
      // the token-derived appBlockId ('apb_from_token' can't collide with a leaked
      // fire-and-forget from a sibling test that uses default claims).
      await vi.waitFor(() =>
        expect(mockUpsertBlockWorkflow).toHaveBeenCalledWith(
          expect.objectContaining({
            workflowId: 'wf_real',
            appBlockId: 'apb_from_token', // from the verified token, NOT the body
            blockInstanceId: 'bki_from_token',
            userId: 42, // from claims.sub
            status: 'pending', // snapshot status (unassigned → pending)
          })
        )
      );
    });

    it('a queue-write failure NEVER breaks (or changes) the submit response', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      happySubmit('wf_real');
      mockUpsertBlockWorkflow.mockRejectedValue(new Error('db down'));

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      await flushMicrotasks();
      // Submit still succeeds with the real workflow id.
      expect(result.snapshot.workflowId).toBe('wf_real');
    });

    it('does NOT write for dev tokens (synthetic non-FK appBlockId)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, dev: true, appBlockId: 'apb_dev_only' })
      );
      happyVersionLookup();
      happyUser();
      happySubmit('wf_real');

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      await flushMicrotasks();
      // Robust against a leaked sibling-test write: assert no write for THIS
      // (dev) app block specifically — the dev guard skips the write entirely.
      expect(mockUpsertBlockWorkflow).not.toHaveBeenCalledWith(
        expect.objectContaining({ appBlockId: 'apb_dev_only' })
      );
    });
  });

  // ---- F4: dev-tunnel per-session spend backstop --------------------------
  describe('dev-tunnel session spend cap (F4)', () => {
    function setupSubmit() {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
    }

    it('rejects (fail-closed) when the dev session ceiling is exceeded — no real submit', async () => {
      setupSubmit();
      // Active dev tunnel for this (user, block); the reserve DENIES.
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: false, total: 5000 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/dev tunnel session Buzz cap reached/);
      // Only the whatIf cost-check submit ran; the REAL submit was never reached.
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      // The reserve was checked against the session's own ceiling.
      expect(mockReserveDevSessionBuzz).toHaveBeenCalledWith('bki_dev', 25, 5000);
      // The daily-cap reservation was refunded (DECRBY) on the reject.
      expect(mockSysRedis.decrBy).toHaveBeenCalled();
    });

    it('passes through when the dev session is UNDER the ceiling (real submit proceeds)', async () => {
      setupSubmit();
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 25 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
      expect(mockRefundDevSessionBuzz).not.toHaveBeenCalled();
    });

    it('refunds the dev-session reservation when the real submit THROWS', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 25 });
      // whatIf ok, then the REAL submit throws.
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockRejectedValueOnce(new Error('orchestrator down'));

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(caller.submitWorkflow({ blockToken: 'tok', body: validBody() })).rejects.toThrow(
        /orchestrator down/
      );
      // both the daily cap AND the dev session reservation were refunded.
      expect(mockSysRedis.decrBy).toHaveBeenCalled();
      expect(mockRefundDevSessionBuzz).toHaveBeenCalledWith('bki_dev', 25);
    });

    it('is INERT for a normal submit (no active dev tunnel → reserve never called)', async () => {
      setupSubmit();
      // default mockGetActiveDevTunnel → null
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockReserveDevSessionBuzz).not.toHaveBeenCalled();
    });
  });

  // ---- workflow metadata parity (queue/remix view) ------------------------
  //
  // BUG this proves fixed: block-submitted generations carried NO `metadata` on
  // the submit body, so the orchestrator queue/remix view (which reads
  // `WorkflowData.params/resources/remixOfId` ← `workflow.metadata`) showed
  // blank prompt/seed/sampler/cfg/steps/resources. The normal generation form
  // (`generateFromGraph`) attaches `metadata: workflowMetadata` on the REAL
  // submit only — `undefined` on whatIf. These tests pin that parity for the
  // block path: real submit carries the metadata the graph produced; the whatIf
  // (cost-preflight) submit omits it.
  describe('attaches workflow metadata (queue/remix parity)', () => {
    it('REAL submit carries metadata.params + metadata.resources from the graph', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      happyVersionLookup();
      happyUser();
      mockSysRedis.incrBy.mockResolvedValue(125);
      // The graph yields metadata ONLY on the real (non-whatIf) call. The router
      // calls createBlockTextToImageStep twice (whatIf cost-check, then real); the
      // mock returns the same value both times, but only the REAL submit body
      // should carry `metadata` (the whatIf body must omit it — asserted below).
      const workflowMetadata = {
        params: { prompt: 'a cat', seed: 12345, sampler: 'Euler a', cfgScale: 7, steps: 25 },
        resources: [{ id: 99, strength: 1 }],
      };
      mockCreateStepsFromGraph.mockResolvedValue({
        steps: [{ $type: 'textToImage', name: 's1', input: {} }],
        workflowMetadata,
      });
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);

      // whatIf body (first call) must NOT carry metadata — mirrors the normal
      // path (`generateFromGraph` builds workflowMetadata only for real submits).
      const whatIfBody = mockSubmitWorkflow.mock.calls[0][0].body;
      expect(whatIfBody).not.toHaveProperty('metadata');

      // REAL submit body (second call) carries the graph's metadata so the queue
      // view's params/resources/remixOfId populate.
      const realBody = mockSubmitWorkflow.mock.calls[1][0].body;
      expect(realBody.metadata).toEqual(workflowMetadata);
      expect(realBody.metadata.params).toMatchObject({
        prompt: 'a cat',
        seed: 12345,
        sampler: 'Euler a',
        cfgScale: 7,
        steps: 25,
      });
      expect(realBody.metadata.resources).toEqual([{ id: 99, strength: 1 }]);
    });

    it('passes metadata through verbatim (no fabricated fields) — undefined when the graph omits it', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      happyVersionLookup();
      happyUser();
      mockSysRedis.incrBy.mockResolvedValue(125);
      // Graph returns no metadata (e.g. an entry path that doesn't build it):
      // the body must carry `metadata: undefined`, NOT a fabricated object.
      mockCreateStepsFromGraph.mockResolvedValue({
        steps: [{ $type: 'textToImage', name: 's1', input: {} }],
        workflowMetadata: undefined,
      });
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      const realBody = mockSubmitWorkflow.mock.calls[1][0].body;
      expect(realBody.metadata).toBeUndefined();
    });

    it('estimateWorkflow (whatIf) never attaches metadata to the body', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      // Even if the graph somehow returned metadata, the whatIf estimate body
      // must not carry it (parity with the normal whatIf path).
      mockCreateStepsFromGraph.mockResolvedValue({
        steps: [{ $type: 'textToImage', name: 's1', input: {} }],
        workflowMetadata: { params: { prompt: 'a cat' }, resources: [] },
      });
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 12 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockSubmitWorkflow).toHaveBeenCalledWith(
        expect.objectContaining({ query: { whatif: true } })
      );
      const estimateBody = mockSubmitWorkflow.mock.calls[0][0].body;
      expect(estimateBody).not.toHaveProperty('metadata');
    });
  });

  it('returns a failed-shape snapshot (no throw) when cost > budget', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 5 }));
    happyVersionLookup();
    happyUser();
    mockSubmitWorkflow.mockResolvedValueOnce({
      id: '',
      status: 'succeeded',
      cost: { total: 25 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.status).toBe('failed');
    expect(result.snapshot.cost).toEqual({ total: 25, authorFee: 0 });
    expect(result.snapshot.error).toMatch(/insufficient buzz/i);
    // Critical: the real submit must NOT have been called when we rejected
    // for budget — only the whatif.
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
  });

  it('rejects anon subjects with UNAUTHORIZED (no buzz account to charge)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ sub: 'anon' }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  // ---- A7 cumulative Buzz-spend cap (atomic reserve-and-refund) -----------
  // The cap is now a per-USER (NOT per-app_block) daily aggregate enforced by
  // an atomic reserve: INCRBY returns the new running total; if it exceeds the
  // 50,000 cap we DECRBY-refund and reject. Prior spend is therefore seeded via
  // incrBy's RESOLVED TOTAL (the post-increment running counter), not a get().
  it('A7: rejects (no real submit) when the reservation would exceed the daily cap', async () => {
    // Per-call budget high enough to clear the per-call check; the reservation
    // (prior 49,990 + this 25) returns 50,015, tripping the 50,000 daily cap.
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    mockSysRedis.incrBy.mockResolvedValue(50015);
    mockSubmitWorkflow.mockResolvedValueOnce({
      id: '',
      status: 'succeeded',
      cost: { total: 25 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.status).toBe('failed');
    expect(result.snapshot.error).toMatch(/daily Buzz cap/i);
    // The whatif ran (1 call) but the REAL submit must NOT have fired.
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    // The over-cap reservation must be REFUNDED (DECRBY) so a blocked submit
    // doesn't permanently consume the cap.
    expect(mockSysRedis.decrBy).toHaveBeenCalledTimes(1);
    const refundArgs = mockSysRedis.decrBy.mock.calls[0];
    expect(String(refundArgs[0])).toContain('system:blocks:buzz-cap');
    expect(refundArgs[1]).toBe(25);
    // Key-pinning: the refund must target the EXACT key the reservation used,
    // not a re-derived one (else a midnight-UTC rollover between reserve and
    // refund decrements the next day's key into a negative, TTL-less value).
    expect(String(refundArgs[0])).toBe(String(mockSysRedis.incrBy.mock.calls[0][0]));
  });

  it('A7: a submit within the cap succeeds and reserves the spend (no refund)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // Reservation returns 125 (prior 100 + this 25), well under 50,000.
    mockSysRedis.incrBy.mockResolvedValue(125);
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: 25 },
        steps: [],
      });

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.workflowId).toBe('wf_real');
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
    // The spend is reserved against the cumulative counter exactly once.
    expect(mockSysRedis.incrBy).toHaveBeenCalledTimes(1);
    const incrArgs = mockSysRedis.incrBy.mock.calls[0];
    // PER-USER key shape: system:blocks:buzz-cap:<userId>:<day> — and it must
    // NOT contain the appBlockId segment (ab_x from the resolveBlockInstance
    // mock). A per-app key would let a publisher multiply the ceiling.
    const incrKey = String(incrArgs[0]);
    expect(incrKey).toContain('system:blocks:buzz-cap');
    expect(incrKey).toMatch(/^system:blocks:buzz-cap:42:\d{4}-\d{2}-\d{2}$/);
    expect(incrKey).not.toContain('ab_x');
    expect(incrArgs[1]).toBe(25);
    // A within-cap submit keeps its reservation — no refund.
    expect(mockSysRedis.decrBy).not.toHaveBeenCalled();
  });

  it('A7: cap counts cumulatively — once the running total tops the cap, submits are rejected', async () => {
    // Simulate the drain attack: per-call budget=1000 (each submit passes the
    // per-call check), but the reservation pushes the running total to 50,001 —
    // this submit is rejected and refunded.
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    mockSysRedis.incrBy.mockResolvedValue(50001);
    mockSubmitWorkflow.mockResolvedValueOnce({
      id: '',
      status: 'succeeded',
      cost: { total: 1 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.status).toBe('failed');
    expect(result.snapshot.error).toMatch(/daily Buzz cap/i);
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    expect(mockSysRedis.decrBy).toHaveBeenCalledTimes(1);
  });

  it('A7: per-USER key is independent of appBlockId (two blocks share one ceiling)', async () => {
    // Two different appBlockIds for the same user must hit the SAME redis key,
    // so all of a user's blocks accumulate against ONE daily ceiling. Assert
    // the key the reservation uses excludes the appBlockId value entirely.
    happyVersionLookup();
    happyUser();
    mockSysRedis.incrBy.mockResolvedValue(25);
    function happySubmit() {
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
    }

    // First block.
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000, blockId: 'blk_A' }));
    (BlockRegistry.resolveBlockInstance as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      source: 'install',
      modelId: 7,
      slotId: 'model.sidebar_top',
      enabled: true,
      settings: {},
      installedByUserId: 42,
      appBlock: {
        id: 'ab_AAA',
        blockId: 'gen-from-model',
        appId: 'app',
        status: 'approved',
        manifest: { targets: [{ slotId: 'model.sidebar_top' }] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 33554431n },
      },
    });
    happySubmit();
    let caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    const keyA = String(mockSysRedis.incrBy.mock.calls[0][0]);

    // Second block — different appBlockId, same user.
    mockSubmitWorkflow.mockReset();
    mockSysRedis.incrBy.mockClear();
    mockSysRedis.incrBy.mockResolvedValue(50);
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000, blockId: 'blk_B' }));
    (BlockRegistry.resolveBlockInstance as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      source: 'install',
      modelId: 7,
      slotId: 'model.sidebar_top',
      enabled: true,
      settings: {},
      installedByUserId: 42,
      appBlock: {
        id: 'ab_BBB',
        blockId: 'gen-from-model',
        appId: 'app',
        status: 'approved',
        manifest: { targets: [{ slotId: 'model.sidebar_top' }] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 33554431n },
      },
    });
    happySubmit();
    caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    const keyB = String(mockSysRedis.incrBy.mock.calls[0][0]);

    // Same per-user key for both blocks, and neither carries an appBlock id.
    expect(keyA).toBe(keyB);
    expect(keyA).not.toContain('ab_AAA');
    expect(keyB).not.toContain('ab_BBB');
  });

  it('A7: refunds the reservation when the real submit throws (and propagates)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    mockSysRedis.incrBy.mockResolvedValue(125);
    // whatif resolves; the REAL submit rejects.
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
      .mockRejectedValueOnce(new Error('orchestrator 500'));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.submitWorkflow({ blockToken: 'tok', body: validBody() })).rejects.toThrow(
      'orchestrator 500'
    );
    // The reservation must be refunded since no submit resolved.
    expect(mockSysRedis.decrBy).toHaveBeenCalledTimes(1);
    const refundArgs = mockSysRedis.decrBy.mock.calls[0];
    expect(String(refundArgs[0])).toContain('system:blocks:buzz-cap');
    expect(refundArgs[1]).toBe(25);
    // Key-pinning: refund targets the exact reserved key (see over-cap test).
    expect(String(refundArgs[0])).toBe(String(mockSysRedis.incrBy.mock.calls[0][0]));
  });

  it('A7: keeps the reservation when submitWorkflow RESOLVES with a failed snapshot', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    mockSysRedis.incrBy.mockResolvedValue(125);
    // whatif resolves; the REAL submit RESOLVES (no throw) with a failed-status
    // snapshot. The old code recorded the spend after a resolved submit
    // regardless of status, so we must KEEP the reservation here — no refund.
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
      .mockResolvedValueOnce({ id: 'wf_real', status: 'failed', cost: { total: 25 }, steps: [] });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.status).toBe('failed');
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
    // Resolved submit → reservation stands → no refund.
    expect(mockSysRedis.decrBy).not.toHaveBeenCalled();
  });

  // ---- MOD REVIEW SANDBOX "run for real" AGGREGATE cap (#2831) -------------
  // A run-for-real review token (signed reviewRunForReal:true) reserves against a
  // TIGHT per-(mod, publishRequestId) session ceiling (REVIEW_RUN_FOR_REAL_BUZZ_CAP
  // = 5000) INSTEAD OF the ordinary 50k/day cap. This is invariant #6: a low
  // per-call budget alone cannot bound a hostile app looping sub-budget calls.
  describe('run-for-real aggregate Buzz cap (#2831)', () => {
    // Golden value, and deliberately separate from the behavioural assertion below.
    //
    // The two guard different failures and neither subsumes the other. Naming the CONSTANT
    // in the behavioural test stops it re-inventing a key — the class that made this file's
    // old assertion match its own fixture's placeholder. Pinning the LITERAL here makes a
    // rename of the key loud: the wire value addresses live Redis entries written by
    // deployed code, so changing it orphans whatever is under the old name, and that should
    // be a deliberate decision rather than something a test silently follows. (archer's
    // argument, against his own preferred version.)
    it('pins the wire value of the review-session key', () => {
      expect(REDIS_SYS_KEYS.BLOCKS.REVIEW_RUN_FOR_REAL_BUZZ_CAP).toBe(
        'system:blocks:review-run-for-real-buzz-cap'
      );
    });

    // Run-for-real tokens are dev:true (signDevScopedPageToken) + carry the pubreq
    // id as appBlockId. dev:true also skips the G8 per-app reserve (synthetic id).
    const runForRealClaims = () =>
      validClaims({
        reviewRunForReal: true,
        dev: true,
        buzzBudget: 1000,
        appBlockId: 'pubreq_ABC',
      });

    it('reserves against the per-(mod, publishRequestId) session key, NOT the daily key', async () => {
      mockVerifyBlockToken.mockResolvedValue(runForRealClaims());
      happyVersionLookup();
      happyUser();
      mockSysRedis.incrBy.mockResolvedValue(125); // under the 5000 session cap
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      const incrKey = String(mockSysRedis.incrBy.mock.calls[0][0]);
      // The review-session key — bound to the pubreq id and NOT the ordinary daily
      // buzz-cap key. This asserted the literal string `REVIEW_RUN_FOR_REAL_BUZZ_CAP`
      // while the file supplied its own placeholder REDIS_SYS_KEYS, so expected and actual
      // were both the fixture's invention. Named through the constant rather than as a
      // literal, so it cannot drift again.
      expect(incrKey).toContain(REDIS_SYS_KEYS.BLOCKS.REVIEW_RUN_FOR_REAL_BUZZ_CAP);
      expect(incrKey).toContain('pubreq_ABC');
      expect(incrKey).not.toContain('system:blocks:buzz-cap');
    });

    // The per-call cap equals this aggregate (both 5000): one call at the full per-call
    // budget fits an untouched session exactly, and a second such call does not.
    it('one call at the full 5000 per-call budget fits a fresh session; a second does not [INV]', async () => {
      mockVerifyBlockToken.mockResolvedValue({ ...runForRealClaims(), buzzBudget: 5000 });
      happyVersionLookup();
      happyUser();
      const totals = new Map<string, number>();
      mockSysRedis.incrBy.mockImplementation(async (key: string, n: number) => {
        const next = (totals.get(String(key)) ?? 0) + n;
        totals.set(String(key), next);
        return next;
      });
      mockSysRedis.decrBy.mockImplementation(async (key: string, n: number) => {
        const next = (totals.get(String(key)) ?? 0) - n;
        totals.set(String(key), next);
        return next;
      });
      const quoteAndRun = { id: 'wf_real', status: 'unassigned', cost: { total: 5000 }, steps: [] };
      mockSubmitWorkflow.mockResolvedValue(quoteAndRun);
      const caller = blocksRouter.createCaller(fakeCtx() as never);

      const first = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(first.snapshot.error).toBeUndefined();
      expect(first.snapshot.workflowId).toBe('wf_real');

      const second = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(second.snapshot.status).toBe('failed');
      expect(second.snapshot.error).toBe(
        'review run-for-real Buzz cap reached: 5000 already spent this review session, ' +
          'this generation costs 5000, session cap is 5000'
      );
    });

    it('a call one Buzz over the 5000 per-call budget is refused by the budget, before any reservation [INV]', async () => {
      mockVerifyBlockToken.mockResolvedValue({ ...runForRealClaims(), buzzBudget: 5000 });
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 5001 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.error).toBe(
        'insufficient buzz budget: estimate 5001 exceeds budget 5000'
      );
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('REJECTS a run-for-real submit that tops the 5000 session cap even FAR under the 50k daily cap', async () => {
      mockVerifyBlockToken.mockResolvedValue(runForRealClaims());
      happyVersionLookup();
      happyUser();
      // 5001 > REVIEW_RUN_FOR_REAL_BUZZ_CAP(5000) but ~10× under the 50k daily cap:
      // the tighter aggregate ceiling MUST bind (looping-app defense, invariant #6).
      mockSysRedis.incrBy.mockResolvedValue(5001);
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 1 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/review run-for-real Buzz cap/i);
      // Real submit never fired; the over-cap reservation was refunded.
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      expect(mockSysRedis.decrBy).toHaveBeenCalledTimes(1);
      // Refund targets the EXACT reserved session key.
      expect(String(mockSysRedis.decrBy.mock.calls[0][0])).toBe(
        String(mockSysRedis.incrBy.mock.calls[0][0])
      );
    });

    it('a NON-run-for-real token with the SAME total stays on the 50k daily cap (proves the tight cap is run-for-real ONLY)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      happyVersionLookup();
      happyUser();
      // 5001 is UNDER the 50k daily cap → a normal token proceeds.
      mockSysRedis.incrBy.mockResolvedValue(5001);
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(String(mockSysRedis.incrBy.mock.calls[0][0])).toContain('system:blocks:buzz-cap');
    });
  });

  it('rejects when the token has no buzzBudget claim', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: undefined }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects when the modelVersionId belongs to a different model', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    happyUser();
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 99,
      baseModel: 'SDXL 1.0',
      modelId: 8,
      status: 'Published',
      model: { id: 8, type: 'Checkpoint' },
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects a source image (img2img) on a MODEL-bound token — img2img is PAGE-only in 2a', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody({
          sourceImage: { url: 'https://image.civitai.com/abc/def.jpeg', width: 768, height: 1024 },
        }),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects sourceImages[] on a MODEL-bound token (array form, same page-only gate)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody({
          sourceImages: [
            { url: 'https://image.civitai.com/abc/a.jpeg', width: 768, height: 1024 },
            { url: 'https://image.civitai.com/abc/b.jpeg', width: 768, height: 1024 },
          ],
        }),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Fail-closed BEFORE any orchestrator call / spend.
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('rejects when prompt audit blocks the prompt', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    happyVersionLookup();
    happyUser();
    mockAuditPromptServer.mockRejectedValue(
      new TRPCError({ code: 'BAD_REQUEST', message: 'prompt blocked' })
    );
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toBeInstanceOf(TRPCError);
    // Orchestrator must not have been touched — audit fails closed.
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('rejects when the App Blocks flag is disabled (kill-switch, even for a mod token)', async () => {
    // The flag is now evaluated IN-BODY against the TOKEN subject (not the
    // `enforceAppBlocksFlag` middleware's ctx.user), so it runs AFTER
    // verifyBlockToken — but it is still a real kill-switch. Even with a valid
    // MOD token, flag=off → UNAUTHORIZED "App Blocks not enabled", and the real
    // submit never fires.
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    mockIsAppBlocksEnabled.mockResolvedValue(false);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
    // The token IS verified (the flag gate is in-body now), but no spend/submit.
    expect(mockVerifyBlockToken).toHaveBeenCalled();
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('rejects an invalid body shape (zod validation)', async () => {
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({
        blockToken: 'tok',
        // Intentionally malformed: `unknown` is not in the discriminator.
        body: { kind: 'unknown', modelId: 7 } as never,
      })
    ).rejects.toThrow();
  });

  // ---- App-Blocks flag evaluated against the TOKEN subject (dev:live fix) ----
  //
  // ROOT CAUSE this proves fixed: `enforceAppBlocksFlag` evaluated the flag
  // against `ctx.user` (the SESSION user). A dev:live / localhost call is
  // block-token-authed with NO session cookie → `ctx.user` is undefined → the
  // mod-segmented `app-blocks-enabled` flag global-evals false → 401, even when
  // the token's subject is a moderator. fakeCtx() has `user: undefined`,
  // reproducing exactly that path. With the fix the flag is evaluated against
  // the TOKEN subject (resolved via getUserById), so a mod subject passes and a
  // non-mod/anon subject is still blocked (no-widening).
  //
  // The mock here is FAITHFUL: it mirrors the live mod-segmented flag — ON iff
  // the supplied user is a moderator; no user (global eval) → false.
  describe('flag is evaluated against the block-token subject (no session)', () => {
    function faithfulModSegmentedFlag() {
      mockIsAppBlocksEnabled.mockImplementation(
        async (opts?: { user?: { isModerator?: boolean } }) => !!opts?.user?.isModerator
      );
    }

    it('INVARIANT 1a — MOD token + flag-on: estimate passes the gate (reaches the cost step)', async () => {
      faithfulModSegmentedFlag();
      // ctx.user is undefined (dev:live), but the TOKEN subject (42) is a mod.
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      mockGetUserById.mockResolvedValue({
        id: 42,
        isModerator: true,
        tier: 'free',
        email: 'u@example.com',
        username: 'u',
      });
      happyVersionLookup();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 12 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      // Got past the flag gate → the orchestrator whatif ran and produced a cost.
      expect(result.snapshot.cost).toEqual({ total: 12, authorFee: 0 });
      // The flag was evaluated against the TOKEN subject ({ user: <mod row> }),
      // NOT ctx.user (undefined) — the dev:live fix.
      expect(mockIsAppBlocksEnabled).toHaveBeenCalledWith({
        user: expect.objectContaining({ id: 42, isModerator: true }),
      });
    });

    it('INVARIANT 1a — MOD token + flag-on: submit passes the gate (real submit fires)', async () => {
      faithfulModSegmentedFlag();
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      mockGetUserById.mockResolvedValue({
        id: 42,
        isModerator: true,
        tier: 'free',
        email: 'u@example.com',
        username: 'u',
      });
      happyVersionLookup();
      mockSysRedis.incrBy.mockResolvedValue(125);
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
    });

    it('INVARIANT 1b — NON-MOD token: flag false → 401, no submit (stays mod-only pre-GA)', async () => {
      faithfulModSegmentedFlag();
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      // TOKEN subject resolves to a NON-mod user → flag false. The flag gate
      // resolves the subject via getSessionUser (not ctx.user), so set it here.
      const nonMod = {
        id: 42,
        isModerator: false,
        tier: 'free',
        email: 'u@example.com',
        username: 'u',
      };
      mockGetUserById.mockResolvedValue(nonMod);
      mockGetSessionUser.mockResolvedValue(nonMod);
      happyVersionLookup();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('INVARIANT 1c — ANON token (sub:anon): rejected before the flag, no submit', async () => {
      faithfulModSegmentedFlag();
      // sub:'anon' → parseSubjectUserId returns null → UNAUTHORIZED before the
      // flag/mod resolve even runs (there is no resolvable user to evaluate).
      mockVerifyBlockToken.mockResolvedValue(validClaims({ sub: 'anon', buzzBudget: 1000 }));
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      // Never resolved a user / evaluated the flag against one, never submitted.
      expect(mockIsAppBlocksEnabled).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('INVARIANT 4 — invalid token rejected before any flag/mod check', async () => {
      faithfulModSegmentedFlag();
      mockVerifyBlockToken.mockResolvedValue(null);
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'invalid block token' });
      expect(mockIsAppBlocksEnabled).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('INVARIANT 2 — page-host path (session=mod AND token=mod): unaffected, still passes', async () => {
      faithfulModSegmentedFlag();
      // A real page-host call carries BOTH a session AND the token, same mod.
      // After the change the gate uses the TOKEN subject (= the same mod) → pass.
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      mockGetUserById.mockResolvedValue({
        id: 42,
        isModerator: true,
        tier: 'free',
        email: 'u@example.com',
        username: 'u',
      });
      happyVersionLookup();
      mockSysRedis.incrBy.mockResolvedValue(125);
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      // Session user present (page-host), same mod as the token subject.
      const ctxWithSession = {
        ...fakeCtx(),
        user: { id: 42, isModerator: true, tier: 'free', username: 'u' },
      };
      const caller = blocksRouter.createCaller(ctxWithSession as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      // Gate used the TOKEN subject, not the session ctx.user.
      expect(mockIsAppBlocksEnabled).toHaveBeenCalledWith({
        user: expect.objectContaining({ id: 42, isModerator: true }),
      });
    });

    it('pollWorkflow: MOD token + flag-on passes; non-mod token → 401', async () => {
      faithfulModSegmentedFlag();
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      mockGetUserById.mockResolvedValue({ id: 42, isModerator: true });
      mockGetSessionUser.mockResolvedValue({ id: 42, isModerator: true, tier: 'free' });
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_1',
        status: 'succeeded',
        cost: { total: 0 },
        steps: [],
      });
      let caller = blocksRouter.createCaller(fakeCtx() as never);
      const ok = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      expect(ok.snapshot.workflowId).toBe('wf_1');

      // Non-mod subject → flag false → 401, orchestrator never read. The flag
      // gate resolves the subject via getSessionUser.
      mockGetWorkflow.mockClear();
      mockGetUserById.mockResolvedValue({ id: 42, isModerator: false });
      mockGetSessionUser.mockResolvedValue({ id: 42, isModerator: false, tier: 'free' });
      caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
      expect(mockGetWorkflow).not.toHaveBeenCalled();
    });
  });

  // ---- W3 flow A — buzz SPEND attribution wire-in ------------------------
  // The submit path fires a best-effort, fire-and-forget spend-attribution
  // write after a RESOLVED submit with a real workflow id. Everything it
  // passes is SERVER-DERIVED from the verified token claims (forge-safe);
  // a throw inside it must NEVER break the generation. The fire is a
  // detached promise, so we let microtasks flush before asserting.
  const flushMicrotasks = () => new Promise((r) => setImmediate(r));

  function happySubmitWithWorkflow(cost = 25, workflowId = 'wf_real') {
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: cost }, steps: [] })
      .mockResolvedValueOnce({
        id: workflowId,
        status: 'unassigned',
        cost: { total: cost },
        steps: [],
      });
  }

  it('A-flow: fires a spend attribution with SERVER-DERIVED args on a resolved submit', async () => {
    // Token carries the attribution-bearing claims; the BODY carries
    // attacker-controllable fields. The write must read from CLAIMS only.
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({
        buzzBudget: 1000,
        appId: 'app_from_token',
        appBlockId: 'apb_from_token',
        blockInstanceId: 'bki_from_token',
        sub: 'user:42',
      })
    );
    happyVersionLookup();
    happyUser();
    happySubmitWithWorkflow(25, 'wf_real');

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    // Server-derived from the VERIFIED token, not the client body.
    expect(arg.appId).toBe('app_from_token');
    expect(arg.appBlockId).toBe('apb_from_token');
    expect(arg.blockInstanceId).toBe('bki_from_token');
    expect(arg.userId).toBe(42); // from claims.sub, via parseSubjectUserId
    expect(arg.workflowId).toBe('wf_real'); // the orchestrator's id
    // Amount is the orchestrator-computed cost (ceil), not a client value.
    expect(arg.buzzAmount).toBe(25);
  });

  it('A-flow: stamps the APP-FACING generation type "textToImage:txt2img" on the spend attribution', async () => {
    // The spend row records WHICH capability the Buzz paid for, so a
    // per-generation-type author fee has data to reason about. Literal
    // expectation — never derived from the resolver under test.
    //
    // 🔴 THE SUBTYPE IS THE POINT, and it is why this is an END-TO-END
    // assertion rather than a resolver unit test. The image workflow CLASS is
    // not on the body — it is resolved from the checkpoint's ecosystem deep
    // inside `buildTextToImageInput` — so the only thing that proves the class
    // reaches the column is driving the real handler and reading what it passed.
    // A bare `textToImage` here means the wiring is dead.
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    happySubmitWithWorkflow(25, 'wf_real');

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    const stamped = mockRecordSpendAttribution.mock.calls[0][0].generationType;
    expect(stamped).toBe('textToImage:txt2img');
    // The coarse key survives the widening — a per-type fee keys on it.
    expect(String(stamped).split(':')[0]).toBe('textToImage');
    // And it is NOT the bare subtype, which would destroy that key.
    expect(stamped).not.toBe('txt2img');
  });

  it('A-flow: an img2img submit is distinguishable from a txt2img one — "textToImage:img2img"', async () => {
    // 🔴 THE REGRESSION THIS WIDENING EXISTS FOR. Before it, this submit and the
    // one above wrote the SAME value, and the difference — which the body
    // carries and nothing else records — was permanently lost. img2img is
    // PAGE-only in this phase, so the token is page-bound.
    //
    // The class is `img2img` rather than `img2img:edit` because the fixture
    // checkpoint is SD-family (`SDXL 1.0`); on an edit-capable ecosystem the
    // SAME body resolves to the edit class. That is precisely why the class
    // cannot be read off the body.
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({
        buzzBudget: 1000,
        blockInstanceId: 'page_apb_page',
        ctx: { slotId: 'app.page', entityType: 'none' },
      })
    );
    happyVersionLookup();
    happyUser();
    happySubmitWithWorkflow(25, 'wf_real');

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({
      blockToken: 'tok',
      body: validBody({
        sourceImage: { url: 'https://image.civitai.com/abc/def.jpeg', width: 768, height: 1024 },
      }),
    });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    const stamped = mockRecordSpendAttribution.mock.calls[0][0].generationType;
    expect(stamped).toBe('textToImage:img2img');
    expect(stamped).not.toBe('textToImage:txt2img');
    expect(stamped).not.toBe('textToImage');
    expect(String(stamped).split(':')[0]).toBe('textToImage');
  });

  // 🔴 THE PLATFORM-BUILT comfy PATH STAYS OPEN. `comfy` is on the pass-through
  // denylist (a block may not submit a RAW comfy graph), but img2img/hires on an
  // SD-family checkpoint is BUILT as a `comfy` step by the generation graph
  // (`createComfyInput`). That step reaches `submitWorkflow` without passing the
  // denylist, so this native submit must still go through with `$type: 'comfy'`.
  it("native kind:'textToImage' that the graph builds as a comfy step is still submitted", async () => {
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({
        buzzBudget: 1000,
        blockInstanceId: 'page_apb_page',
        ctx: { slotId: 'app.page', entityType: 'none' },
      })
    );
    happyVersionLookup();
    happyUser();
    happySubmitWithWorkflow(25, 'wf_comfy_native');
    mockCreateStepsFromGraph.mockResolvedValue({
      steps: [{ $type: 'comfy', name: 's1', input: { comfyWorkflow: {} } }],
      workflowMetadata: undefined,
    });

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({
      blockToken: 'tok',
      body: validBody({
        sourceImage: { url: 'https://image.civitai.com/abc/def.jpeg', width: 768, height: 1024 },
      }),
    });

    expect(result.snapshot.workflowId).toBe('wf_comfy_native');
    const submittedTypes = mockSubmitWorkflow.mock.calls.map(
      (c) => (c[0] as { body: { steps: Array<{ $type: string }> } }).body.steps[0].$type
    );
    expect(submittedTypes.length).toBeGreaterThan(0);
    expect(submittedTypes.every((t) => t === 'comfy')).toBe(true);
  });

  it('G5: threads the body sharedContentKey (opaque) through to the spend attribution', async () => {
    // The published-content-author key is app-supplied on the BODY and passed
    // OPAQUE to the service (which resolves the author server-side). Assert it
    // is threaded through; when absent it is null (unchanged behaviour).
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    happySubmitWithWorkflow(25, 'wf_real');

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({
      blockToken: 'tok',
      body: validBody({ sharedContentKey: 'k_content_01ABC' }),
    });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    expect(mockRecordSpendAttribution.mock.calls[0][0].sharedContentKey).toBe('k_content_01ABC');
  });

  it('G5: sharedContentKey is null on the attribution when the body omits it', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    happySubmitWithWorkflow(25, 'wf_real');

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    expect(mockRecordSpendAttribution.mock.calls[0][0].sharedContentKey).toBeNull();
  });

  // 🟡-1: the attribution's money BASIS must be taken from the REALIZED debit
  // on the submit snapshot, not the whatif preflight ESTIMATE. (The rail this
  // note used to say "accrues a bounty" is the removed platform-funded one; the
  // row accrues nothing now — what these cases pin is the recorded basis.)
  // Drive the whatif and the
  // real submit to DIFFERENT costs so a regression to `Math.ceil(cost)`
  // (the estimate) is caught.
  function submitWithEstimateAndRealized(
    estimate: number,
    realized: number | undefined,
    workflowId = 'wf_real'
  ) {
    // First call (whatif) → ESTIMATE; second call (real submit) → REALIZED.
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: estimate }, steps: [] })
      .mockResolvedValueOnce({
        id: workflowId,
        status: 'unassigned',
        // When `realized` is undefined, emit a snapshot with NO cost so the
        // router exercises its estimate-fallback branch.
        ...(realized === undefined ? {} : { cost: { total: realized } }),
        steps: [],
      });
  }

  it('🟡-1: records the money basis from the REALIZED debit (estimate 100, realized 40 → 40)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    submitWithEstimateAndRealized(100, 40);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    // Realized (40), NOT the whatif estimate (100). A revert to
    // `Math.ceil(cost)` makes this 100 and fails the assertion.
    expect(arg.buzzAmount).toBe(40);
  });

  it('🟡-1: a cache-hit / 0-realized accrues NOTHING even with a non-zero estimate', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // Estimate said 100 but the gen cost 0 (cache hit). The author must not
    // be credited for a generation the platform never charged for.
    submitWithEstimateAndRealized(100, 0);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzAmount).toBe(0);
  });

  it('🟡-1: falls back to the ESTIMATE when the realized value is absent', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // Submit snapshot carries no cost → realized absent → fall back to the
    // estimate (100) so attribution isn't silently zeroed when the
    // orchestrator omits the cost on the snapshot.
    submitWithEstimateAndRealized(100, undefined);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzAmount).toBe(100);
  });

  // #2833 — block payout EARN parity. The submit snapshot surfaces the REAL
  // per-account debit on `transactions.list` (the same signal on-site earns
  // off). When a PAID portion (green/yellow) is present, IT is what gets
  // recorded as the attribution's money BASIS. When there is none, the FREE
  // portion (blue) IS still recorded as the basis — it is simply never
  // payout-eligible (`isPayoutEligibleBuzz` excludes blue), which is what the
  // BLUE-ONLY case below asserts. These drive the real-debit branch. (The "must
  // accrue the author bounty" this note used to name is the removed
  // platform-funded rail — the row accrues nothing now, and what these cases
  // pin is the recorded basis.)
  function submitWithTransactions(
    realizedCost: number | undefined,
    transactions:
      | Array<{ type: 'debit' | 'credit'; amount: number; accountType: string }>
      | undefined,
    workflowId = 'wf_real'
  ) {
    mockSubmitWorkflow
      // whatif estimate — deliberately large so a regression that reads the
      // estimate instead of the realized paid debit is caught.
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 999 }, steps: [] })
      .mockResolvedValueOnce({
        id: workflowId,
        status: 'unassigned',
        ...(realizedCost === undefined ? {} : { cost: { total: realizedCost } }),
        ...(transactions === undefined ? {} : { transactions: { list: transactions } }),
        steps: [],
      });
  }

  it('#2833: a PAID green debit earns — stamps green + the summed PAID amount (not the blue free floor)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // Drained 90 FREE blue + 10 PAID green. Only the 10 green earns.
    submitWithTransactions(100, [
      { type: 'debit', amount: 90, accountType: 'blue' },
      { type: 'debit', amount: 10, accountType: 'green' },
    ]);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzType).toBe('green'); // the paid account → payout-eligible basis
    expect(arg.buzzAmount).toBe(10); // ONLY the paid portion, not 100
  });

  it('#2833: a PAID yellow debit (mature) earns — stamps yellow + the paid amount', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    submitWithTransactions(5, [{ type: 'debit', amount: 5, accountType: 'yellow' }]);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzType).toBe('yellow');
    expect(arg.buzzAmount).toBe(5);
  });

  it('#2833: multiple PAID debits are SUMMED', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    submitWithTransactions(60, [
      { type: 'debit', amount: 40, accountType: 'green' },
      { type: 'debit', amount: 20, accountType: 'green' },
    ]);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzType).toBe('green');
    expect(arg.buzzAmount).toBe(60);
  });

  it('#2833: TWO distinct PAID currencies (green + yellow) → defensive fall to blue floor, never sum across types', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // The current contract offers ['blue', green|yellow] so at most ONE paid
    // account drains. This guards a FUTURE change that offers BOTH: if two
    // distinct paid accountTypes appear we must NOT sum them under one type —
    // fall back to the conservative blue floor (blue + realized cost).
    // Realized cost (55) is deliberately != the 40+30=70 cross-type sum so a
    // regression that summed across types would assert 70, not the 55 floor.
    submitWithTransactions(55, [
      { type: 'debit', amount: 40, accountType: 'green' },
      { type: 'debit', amount: 30, accountType: 'yellow' },
    ]);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzType).toBe('blue'); // conservative floor, not green/yellow
    expect(arg.buzzAmount).toBe(55); // realized-cost floor, NOT the 70 cross-type sum
  });

  it('#2833: CREDIT entries (refunds) NET against debits on the paid account (10 debit − 3 credit → 7)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // A same-submit partial refund: the attribution's money basis must be what
    // the user NET paid (7), not the gross debit (10).
    submitWithTransactions(10, [
      { type: 'debit', amount: 10, accountType: 'green' },
      { type: 'credit', amount: 3, accountType: 'green' },
    ]);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzType).toBe('green');
    expect(arg.buzzAmount).toBe(7);
  });

  it('#2833: a fully-refunded paid spend (debit == credit → net 0) falls to the blue free floor', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // Net 0 paid → nothing was net-paid → conservative blue floor + realized cost.
    submitWithTransactions(12, [
      { type: 'debit', amount: 8, accountType: 'green' },
      { type: 'credit', amount: 8, accountType: 'green' },
    ]);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzType).toBe('blue');
    expect(arg.buzzAmount).toBe(12);
  });

  it('#2833: a BLUE-ONLY debit stays on the free floor — blue + realized cost, payout-EXCLUDED', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // Whole cost drained from FREE blue → must NOT earn. Falls to the floor:
    // blue (payout-excluded) + the realized cost.
    submitWithTransactions(25, [{ type: 'debit', amount: 25, accountType: 'blue' }]);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzType).toBe('blue');
    expect(arg.buzzAmount).toBe(25);
  });

  it('#2833: NO transactions on the snapshot → conservative blue free floor (anti-farming, unchanged)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // Orchestrator omitted transactions (e.g. cache path). We CANNOT see a
    // paid debit → fall back to blue + cost, which `isPayoutEligibleBuzz`
    // excludes, so nothing farms a payout.
    submitWithTransactions(40, undefined);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();

    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.buzzType).toBe('blue');
    expect(arg.buzzAmount).toBe(40);
  });

  it('A-flow: forge-safe — a forged appId/appBlockId in the BODY is ignored', async () => {
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({ buzzBudget: 1000, appId: 'app_real', appBlockId: 'apb_real' })
    );
    happyVersionLookup();
    happyUser();
    happySubmitWithWorkflow(25, 'wf_real');

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    // Inject forged attribution fields onto the body — the schema strips
    // unknowns, but even if it didn't, the write reads only from claims.
    await caller.submitWorkflow({
      blockToken: 'tok',
      body: {
        ...validBody(),
        appId: 'app_ATTACKER',
        appBlockId: 'apb_ATTACKER',
        appOwnerUserId: 9999,
      } as never,
    });
    await flushMicrotasks();

    const arg = mockRecordSpendAttribution.mock.calls[0][0];
    expect(arg.appId).toBe('app_real');
    expect(arg.appBlockId).toBe('apb_real');
    // No client-supplied owner/share is forwarded — the service derives it.
    expect(arg).not.toHaveProperty('appOwnerUserId');
  });

  it('A-flow: best-effort — a thrown attribution write does NOT break submit', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    happySubmitWithWorkflow(25, 'wf_real');
    mockRecordSpendAttribution.mockRejectedValue(new Error('attribution DB down'));

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    // The generation must still succeed despite the attribution failure.
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();
    expect(result.snapshot.workflowId).toBe('wf_real');
    expect(result.snapshot.status).toBe('pending');
    expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
  });

  it('A-flow: does NOT attribute a RESOLVED failed snapshot (no generation to credit)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // whatif resolves; real submit RESOLVES with a failed status + a
    // (non-sentinel) id. The reservation is kept, but no generation ran, so
    // there is nothing to attribute and no row is written.
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
      .mockResolvedValueOnce({ id: 'wf_real', status: 'failed', cost: { total: 25 }, steps: [] });

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();
    expect(result.snapshot.status).toBe('failed');
    expect(mockRecordSpendAttribution).not.toHaveBeenCalled();
  });

  it('A-flow: does NOT attribute the over-budget rejection (no submit happened)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 5 }));
    happyVersionLookup();
    happyUser();
    // Only the whatif fires; cost (25) > budget (5) → early failed return.
    mockSubmitWorkflow.mockResolvedValueOnce({
      id: '',
      status: 'succeeded',
      cost: { total: 25 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    await flushMicrotasks();
    expect(result.snapshot.status).toBe('failed');
    expect(mockRecordSpendAttribution).not.toHaveBeenCalled();
  });
});

/**
 * Daily-boost autoclaim path. After cost ≤ budget but before submit, the
 * router checks the user's actual Buzz balance and opportunistically claims
 * the 25-blue daily boost when it would close the gap. Tests cover the
 * trigger matrix from the spec: sufficient balance, claimed-today, hopeless
 * gap, gap-closer, and apply() failure.
 */
describe('blocks.submitWorkflow — daily boost autoclaim', () => {
  function happySubmitSequence(cost = 25) {
    // First call: whatif preflight returns cost. Second call: real submit.
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: cost }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: cost },
        steps: [],
      });
  }

  it('does NOT claim when the user has enough buzz already (boost unclaimed)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 1000, blue: 0, green: 0 });
    mockDailyBoostGetDetails.mockResolvedValue({
      awarded: 0,
      awardAmount: 25,
      accountType: 'blue',
      type: 'dailyBoost',
      description: 'd',
      cap: 25,
      onDemand: true,
    });
    happySubmitSequence(25);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).not.toHaveBeenCalled();
    expect(result.snapshot.autoClaim).toBeUndefined();
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('does NOT claim when boost was already claimed today', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    // Balance short of cost but the boost already fired today.
    mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 10, blue: 0, green: 0 });
    mockDailyBoostGetDetails.mockResolvedValue({
      awarded: 25,
      awardedCount: 1,
      awardAmount: 25,
      accountType: 'blue',
      type: 'dailyBoost',
      description: 'd',
      cap: 25,
      onDemand: true,
    });
    happySubmitSequence(25);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).not.toHaveBeenCalled();
    expect(result.snapshot.autoClaim).toBeUndefined();
    // Submit still proceeds — the orchestrator's own balance check is
    // authoritative; the host doesn't pre-fail on possibly-stale buzz API
    // data.
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('claims when user is short AND the boost would close the gap', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    // Cost 25, balance 5, boost 25 → 5 + 25 = 30 >= 25 ✓
    mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 5, blue: 0, green: 0 });
    mockDailyBoostGetDetails.mockResolvedValue({
      awarded: 0,
      awardAmount: 25,
      accountType: 'blue',
      type: 'dailyBoost',
      description: 'd',
      cap: 25,
      onDemand: true,
    });
    happySubmitSequence(25);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).toHaveBeenCalledTimes(1);
    expect(mockDailyBoostApply).toHaveBeenCalledWith({ userId: 42 }, expect.anything());
    expect(result.snapshot.autoClaim).toEqual({
      type: 'dailyBoost',
      amount: 25,
      accountType: 'blue',
    });
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  // A claim the cap trimmed to zero still consumed the day's dedup entry, so it
  // pays nothing on every later attempt. Gating on the amount instead of the
  // count would tell the iframe Buzz was claimed on every submit for the rest of
  // the day.
  it('does NOT claim again after a claim that the cap trimmed to zero', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 5, blue: 0, green: 0 });
    mockDailyBoostGetDetails.mockResolvedValue({
      awarded: 0,
      awardedCount: 1,
      awardAmount: 25,
      accountType: 'blue',
      type: 'dailyBoost',
      description: 'd',
      cap: 25,
      onDemand: true,
    });
    happySubmitSequence(25);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).not.toHaveBeenCalled();
    expect(result.snapshot.autoClaim).toBeUndefined();
  });

  // `getUserRewardDetails` returns null for a reward turned off through
  // `rewards:config`. Without the null guard the submit 500s the first time
  // anyone flips dailyBoost off.
  it('submit still proceeds when the dailyBoost reward is disabled at runtime', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 5, blue: 0, green: 0 });
    mockDailyBoostGetDetails.mockResolvedValue(null);
    happySubmitSequence(25);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).not.toHaveBeenCalled();
    expect(result.snapshot.autoClaim).toBeUndefined();
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('does NOT claim when the boost would NOT close the gap (hopeless)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
    happyVersionLookup();
    happyUser();
    // Cost 200, balance 10, boost 25 → 10 + 25 = 35 < 200. Don't burn the
    // boost on a still-hopeless submit; let the orchestrator surface the
    // insufficient-buzz error and let the block render Top-Up.
    mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 10, blue: 0, green: 0 });
    mockDailyBoostGetDetails.mockResolvedValue({
      awarded: 0,
      awardAmount: 25,
      accountType: 'blue',
      type: 'dailyBoost',
      description: 'd',
      cap: 25,
      onDemand: true,
    });
    happySubmitSequence(200);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).not.toHaveBeenCalled();
    expect(result.snapshot.autoClaim).toBeUndefined();
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('submit still proceeds when dailyBoostReward.apply throws (warning logged)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 5, blue: 0, green: 0 });
    mockDailyBoostGetDetails.mockResolvedValue({
      awarded: 0,
      awardAmount: 25,
      accountType: 'blue',
      type: 'dailyBoost',
      description: 'd',
      cap: 25,
      onDemand: true,
    });
    mockDailyBoostApply.mockRejectedValueOnce(new Error('redis down'));
    happySubmitSequence(25);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).toHaveBeenCalledTimes(1);
    // No autoClaim field on the snapshot — the claim failed.
    expect(result.snapshot.autoClaim).toBeUndefined();
    // But the workflow still went through to the real submit.
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('does NOT claim and submit still proceeds when precheck (balance lookup) throws', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    mockGetUserBuzzAccounts.mockRejectedValueOnce(new Error('buzz api 503'));
    happySubmitSequence(25);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).not.toHaveBeenCalled();
    expect(result.snapshot.autoClaim).toBeUndefined();
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('does NOT claim when the reward multiplier zeros the award (rewardsIneligible)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyVersionLookup();
    happyUser();
    mockGetUserBuzzAccounts.mockResolvedValue({ yellow: 5, blue: 0, green: 0 });
    // awardAmount = 0 means there's nothing to claim for this user.
    mockDailyBoostGetDetails.mockResolvedValue({
      awarded: 0,
      awardAmount: 0,
      accountType: 'blue',
      type: 'dailyBoost',
      description: 'd',
      cap: 25,
      onDemand: true,
    });
    happySubmitSequence(25);

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

    expect(mockDailyBoostApply).not.toHaveBeenCalled();
    expect(result.snapshot.autoClaim).toBeUndefined();
  });
});

/**
 * LoRA-install precedence tests. The earlier submitWorkflow tests use a
 * Checkpoint-type fixture for the bound model, which short-circuits
 * resolveBlockCheckpoint to the Checkpoint-self branch. These exercise the
 * full publisher-default ∪ viewer-override resolution.
 */
describe('blocks.submitWorkflow — LoRA install precedence', () => {
  function loraVersionLookup() {
    // First lookup: resolveBlockVersionContext fetches the LoRA's version.
    // Then resolveBlockCheckpoint fetches the chosen Checkpoint.
    mockDbRead.modelVersion.findUnique.mockImplementation((args: { where: { id: number } }) => {
      if (args.where.id === 99) {
        // The LoRA the block is bound to.
        return Promise.resolve({
          id: 99,
          baseModel: 'Flux.1 D',
          modelId: 7,
          status: 'Published',
          model: { id: 7, type: 'LORA' },
        });
      }
      if (args.where.id === 691639) {
        // The platform Flux Checkpoint.
        return Promise.resolve({
          id: 691639,
          name: 'v1.0',
          baseModel: 'Flux.1 D',
          modelId: 618692,
          status: 'Published',
          model: { id: 618692, name: 'FLUX', type: 'Checkpoint' },
        });
      }
      return Promise.resolve(null);
    });
  }

  it('falls back to platform default when no publisher default AND no viewer override', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyUser();
    loraVersionLookup();
    mockDbRead.modelBlockInstall.findUnique.mockResolvedValue({ settings: {} });
    mockDbRead.blockUserSettings.findUnique.mockResolvedValue(null);
    // Platform fallback returns the top-thumbed Flux Checkpoint metric.
    mockDbRead.modelMetric.findFirst.mockResolvedValue({
      modelId: 618692,
      model: {
        id: 618692,
        name: 'FLUX',
        modelVersions: [{ id: 691639, name: 'v1.0', baseModel: 'Flux.1 D' }],
      },
    });
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 10 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: 10 },
        steps: [],
      });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('rejects with BAD_REQUEST only when the ecosystem has no Checkpoints at all', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    happyUser();
    loraVersionLookup();
    mockDbRead.modelBlockInstall.findUnique.mockResolvedValue({ settings: {} });
    mockDbRead.blockUserSettings.findUnique.mockResolvedValue(null);
    // Platform fallback empty — no Published Checkpoint exists for this family.
    mockDbRead.modelMetric.findFirst.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  // Helper to override the resolveBlockInstance mock with a specific
  // publisher settings payload. The default mock returns empty settings;
  // tests that exercise the publisher-default path must inject their value.
  function publisherSettings(settings: Record<string, unknown>) {
    (BlockRegistry.resolveBlockInstance as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      source: 'install',
      modelId: 7,
      slotId: 'model.sidebar_top',
      enabled: true,
      settings,
      installedByUserId: 42,
      appBlock: {
        id: 'ab_x',
        blockId: 'gen-from-model',
        appId: 'app',
        status: 'approved',
        manifest: { targets: [{ slotId: 'model.sidebar_top' }] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 33554431n },
      },
    });
  }

  it('uses publisher default when no viewer override is set', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyUser();
    loraVersionLookup();
    publisherSettings({ default_checkpoint_version_id: 691639 });
    mockDbRead.blockUserSettings.findUnique.mockResolvedValue(null);
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 10 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: 10 },
        steps: [],
      });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('viewer override beats publisher default', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyUser();
    loraVersionLookup();
    publisherSettings({ default_checkpoint_version_id: 111 });
    mockDbRead.blockUserSettings.findUnique.mockResolvedValue({
      settings: { checkpoint_version_id: 691639 }, // viewer override
    });
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 10 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: 10 },
        steps: [],
      });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    // resolveBlockCheckpoint should have queried the override id (691639),
    // not the publisher default (111). loraVersionLookup returns null for
    // 111, so if the precedence is wrong the test fails on resolve.
    expect(mockDbRead.modelVersion.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 691639 } })
    );
  });

  it('drops a stale viewer override and falls through to publisher default', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    happyUser();
    loraVersionLookup();
    publisherSettings({ default_checkpoint_version_id: 691639 });
    // Override points at a deleted version (222 → null from loraVersionLookup).
    mockDbRead.blockUserSettings.findUnique.mockResolvedValue({
      settings: { checkpoint_version_id: 222 },
    });
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 10 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: 10 },
        steps: [],
      });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    // Submission lands — the stale override was dropped and publisher default
    // 691639 took over.
    expect(result.snapshot.workflowId).toBe('wf_real');
  });

  it('subscription-sourced install (bus_pub_*): submits using subscription settings', async () => {
    // The bug fix: pre-fix submitWorkflow → resolveBlockCheckpoint →
    // findUnique({blockInstanceId:'bus_pub_X'}) returned null and the call
    // threw BAD_REQUEST. Post-fix the resolver routes through to the
    // subscription row's settings and the workflow goes through.
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({ buzzBudget: 100, blockInstanceId: 'bus_pub_abcd' })
    );
    happyUser();
    loraVersionLookup();
    (BlockRegistry.resolveBlockInstance as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      source: 'publisher_subscription',
      modelId: 7,
      slotId: 'model.sidebar_top',
      enabled: true,
      settings: { default_checkpoint_version_id: 691639 },
      installedByUserId: 99, // the subscription owner
      appBlock: {
        id: 'ab_x',
        blockId: 'gen-from-model',
        appId: 'app',
        status: 'approved',
        manifest: { targets: [{ slotId: 'model.sidebar_top' }] },
        approvedScopes: ['ai:write:budgeted'],
        app: { allowedScopes: 33554431n },
      },
    });
    mockDbRead.blockUserSettings.findUnique.mockResolvedValue(null);
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 10 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: 10 },
        steps: [],
      });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(result.snapshot.workflowId).toBe('wf_real');
    // Resolver was called with the synthetic id + slot from JWT ctx.
    expect(BlockRegistry.resolveBlockInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        blockInstanceId: 'bus_pub_abcd',
        modelId: 7,
        slotId: 'model.sidebar_top',
      })
    );
  });
});

/**
 * The AUTHORING capability NO LONGER GATES THE BLOCK-TOKEN RUNTIME PROCEDURES.
 *
 * This block used to assert the opposite, procedure by procedure: a token whose
 * subject resolved to a non-author was rejected with FORBIDDEN by
 * `assertViewerIsAppDeveloper`. That was an AUTHORING capability standing in front
 * of RUNTIME actions, and its effect was that a viewer who was not an app author
 * could not USE an app at all. The platform now enforces the viewer's own SCOPE
 * GRANTS on these paths instead; the author gate survives on exactly one
 * procedure, `updateUserSettings`, which is pinned at the bottom of this block.
 *
 * 🔴 THE KILL-SWITCH IS NOW THE ONLY IDENTITY-SHAPED BELT ON THESE PROCS, so its
 * fail-closed behaviour is no longer backed up by a second one. The vanished-viewer
 * case below is therefore load-bearing in a way it was not before: it used to be
 * covered incidentally by the author gate, and the flag mock had to be taught the
 * REAL flag's shape (base-false, segment-gated ⇒ an undefined user resolves false)
 * for it to mean anything.
 */
describe('runtime procedures no longer require the AUTHORING capability', () => {
  function nonAuthorViewer() {
    const nonAuthor = {
      id: 42,
      isModerator: false,
      tier: 'free',
      email: 'u@example.com',
      username: 'u',
    };
    mockGetUserById.mockResolvedValue(nonAuthor);
    mockGetSessionUser.mockResolvedValue(nonAuthor);
    // The default author mock is the mod floor, so this subject is NOT an author.
    mockIsAppBlocksAuthorEnabled.mockImplementation(async () => false);
  }

  it('pollWorkflow SERVES a non-author resolved viewer', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    nonAuthorViewer();
    mockGetWorkflow.mockResolvedValue({
      tags: [BLOCK_APP_TAG],
      id: 'wf_1',
      status: 'succeeded',
      cost: { total: 0 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const res = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
    expect(res.snapshot.workflowId).toBe('wf_1');
    // The capability was not even consulted — the claim is that the runtime stopped
    // asking, not merely that this particular subject was let through.
    expect(mockIsAppBlocksAuthorEnabled).not.toHaveBeenCalled();
  });

  it('cancelWorkflow SERVES a non-author resolved viewer', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    nonAuthorViewer();
    mockCancelWorkflow.mockResolvedValue(undefined);
    mockGetWorkflow.mockResolvedValue({
      tags: [BLOCK_APP_TAG],
      id: 'wf_1',
      status: 'canceled',
      cost: { total: 0 },
      steps: [],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.cancelWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
    expect(mockCancelWorkflow).toHaveBeenCalled();
    expect(mockIsAppBlocksAuthorEnabled).not.toHaveBeenCalled();
  });

  it('submitWorkflow SERVES a non-author resolved viewer', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
    nonAuthorViewer();
    happyVersionLookup();
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: 25 },
        steps: [],
      });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const res = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
    expect(res.snapshot.workflowId).toBe('wf_real');
    expect(mockIsAppBlocksAuthorEnabled).not.toHaveBeenCalled();
  });

  it('the KILL-SWITCH still rejects a vanished viewer (UNAUTHORIZED, no orchestrator call)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    mockGetUserById.mockResolvedValue(null);
    mockGetSessionUser.mockResolvedValue(null);
    // Model the REAL flag rather than the suite's unconditional `true`: it is
    // base-false and segment-gated, so a vanished subject (undefined user) is
    // evaluated globally, matches no segment, and resolves false.
    mockIsAppBlocksEnabled.mockImplementation(async (opts?: { user?: unknown }) => !!opts?.user);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockGetWorkflow).not.toHaveBeenCalled();
  });

  it('updateUserSettings STILL requires the authoring capability (the one surviving site)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    nonAuthorViewer();
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.updateUserSettings({ blockToken: 'tok', settings: { theme: 'dark' } })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // ...and it is THIS gate that refused, not an incidental one.
    expect(mockIsAppBlocksAuthorEnabled).toHaveBeenCalled();
  });
});

/**
 * W10 — full-page apps spend Buzz on generation. A PAGE token's ctx is
 * `{ slotId, entityType: 'none' }` with NO modelId: a page lets the viewer pick
 * ANY model they're entitled to generate against. The runtime branch therefore
 * (a) SKIPS the model-binding `ctxModelId === body.modelId` check, and
 * (b) REPLACES it with the canonical generation-entitlement gate
 *     (resolveCanGenerateForVersions) against the REAL viewer.
 * Everything else (budget ceiling, daily cap reservation) is shared with the
 * model path and unchanged.
 */
describe('blocks workflow — W10 page token (entityType:none)', () => {
  // Page claim: ctx carries entityType:'none' + slotId, NO modelId. The
  // blockInstanceId is the synthetic page id (page_<appBlockId>).
  function pageClaims(over: Record<string, unknown> = {}) {
    return validClaims({
      blockInstanceId: 'page_apb_page',
      ctx: { slotId: 'app.page', entityType: 'none' },
      ...over,
    });
  }

  describe('estimateWorkflow', () => {
    it('a page token skips model-binding and passes the canGenerate gate → reaches whatif', async () => {
      // ctx has NO modelId, body.modelId=7 — a MODEL token would 403 here; a
      // page token must NOT.
      mockVerifyBlockToken.mockResolvedValue(pageClaims());
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 12 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.cost).toEqual({ total: 12, authorFee: 0 });
      // The entitlement gate ran against the picked version (99) with the REAL
      // viewer id, without the viewer's moderator rights (the viewer here is a moderator).
      expect(mockResolveCanGenerateForVersions).toHaveBeenCalledTimes(1);
      const [versions, gateCtx] = mockResolveCanGenerateForVersions.mock.calls[0];
      expect(versions[0]).toMatchObject({ id: 99 });
      expect(gateCtx.user).toEqual({ id: 42, isModerator: false });
      expect(mockSubmitWorkflow).toHaveBeenCalledWith(
        expect.objectContaining({ query: { whatif: true } })
      );
    });

    // The page arm uses the same resource rule as the step arms (civitai/civitai#9935): a resource
    // an app names is checked without the viewer's moderator rights. The gate below runs the real
    // access predicate over what the router passes it, so a moderator flag reaching it shows up.
    describe('page resources use the step-arm access rule', () => {
      type Gate = Parameters<typeof canAccessGenerationResource>[0] & { id: number };
      type GateUser = Parameters<typeof canAccessGenerationResource>[1];
      function versionOwnedBy(
        userId: number,
        over: { availability?: string; usageControl?: string; status?: string } = {}
      ) {
        mockDbRead.modelVersion.findUnique.mockResolvedValue({
          id: 99,
          baseModel: 'SDXL 1.0',
          modelId: 7,
          status: over.status ?? 'Published',
          availability: over.availability ?? 'Public',
          usageControl: over.usageControl ?? 'Download',
          flags: 0,
          meta: null,
          generationCoverage: { covered: true, coveredNext: true },
          model: { id: 7, type: 'Checkpoint', userId },
        });
      }
      function realAccessGate() {
        mockResolveCanGenerateForVersions.mockImplementation(
          async (versions: Gate[], gateCtx: { user: GateUser }) =>
            new Map(
              versions.map((v) => [
                v.id,
                { canGenerate: canAccessGenerationResource(v, gateCtx.user) },
              ])
            )
        );
      }
      function estimate() {
        mockVerifyBlockToken.mockResolvedValue(pageClaims());
        happyUser(); // viewer 42 is a moderator
        mockSubmitWorkflow.mockResolvedValue({
          id: '',
          status: 'succeeded',
          cost: { total: 12 },
          steps: [],
        });
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        return caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      }

      it.each([
        ['Private', { availability: 'Private' }],
        ['InternalGeneration', { usageControl: 'InternalGeneration' }],
      ])("a moderator viewer is refused another user's %s version", async (_label, over) => {
        versionOwnedBy(7001, over);
        realAccessGate();
        await expect(estimate()).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      });

      // Already refused before this gate (the page resolver serves Published versions only);
      // pinned so the rule holds if that resolver widens.
      it("a moderator viewer is refused another user's Draft version", async () => {
        versionOwnedBy(7001, { status: 'Draft' });
        realAccessGate();
        await expect(estimate()).rejects.toBeInstanceOf(TRPCError);
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      });

      it('the owner still passes with their own Private version', async () => {
        versionOwnedBy(42, { availability: 'Private' });
        realAccessGate();
        await expect(estimate()).resolves.toBeDefined();
        expect(mockSubmitWorkflow).toHaveBeenCalledWith(
          expect.objectContaining({ query: { whatif: true } })
        );
      });
    });

    it('derives sfwOnly:true from a SFW token maturity claim (not the request domain)', async () => {
      // FIX 2: the resource-selection gate's `sfwOnly` is now derived from the
      // AUTHORITATIVE token maturity (`resolveBlockMaturity` → allowMatureContent
      // === false on a SFW ceiling), NOT request-time `ctx.domain`. A SFW
      // maturity claim (green/blue ceiling = 3) must flow into
      // resolveCanGenerateForVersions' context arg as sfwOnly:true even when the
      // request `ctx.domain` is the default (blue, which used to map to false).
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ maxBrowsingLevel: 3 }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 12 },
        steps: [],
      });
      // fakeCtx() omits domain → defaults are irrelevant now; the claim drives it.
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockResolveCanGenerateForVersions).toHaveBeenCalledTimes(1);
      const [, gateCtx] = mockResolveCanGenerateForVersions.mock.calls[0];
      expect(gateCtx.sfwOnly).toBe(true);
      // wildcards is independent and untouched here → still false.
      expect(gateCtx.wildcardsEnabled).toBe(false);
    });

    it('a BLUE token (SFW per App-Blocks product decision) also derives sfwOnly:true', async () => {
      // FIX 2 regression guard: under the OLD `ctx.domain === 'green'` rule a
      // blue block had sfwOnly:false → could pick a mature resource. Now a blue
      // token mints a SFW ceiling (maxBrowsingLevel = 3) so the resource gate is
      // SFW too, unified with the generation-output clamp.
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ domain: 'blue', maxBrowsingLevel: 3 }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 12 },
        steps: [],
      });
      const caller = blocksRouter.createCaller({ ...fakeCtx(), domain: 'blue' } as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      const [, gateCtx] = mockResolveCanGenerateForVersions.mock.calls[0];
      expect(gateCtx.sfwOnly).toBe(true);
    });

    it('a RED token (mature ceiling) derives sfwOnly:false (mature resource selection allowed)', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ domain: 'red', maxBrowsingLevel: 31 }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 12 },
        steps: [],
      });
      const caller = blocksRouter.createCaller({ ...fakeCtx(), domain: 'red' } as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      const [, gateCtx] = mockResolveCanGenerateForVersions.mock.calls[0];
      expect(gateCtx.sfwOnly).toBe(false);
    });

    it('derives wildcardsEnabled:true from ctx.features.wildcards and forwards it into the canGenerate gate', async () => {
      // The page branch mirrors model-version.controller: the gate context's
      // wildcardsEnabled is `!!ctx.features.wildcards`. fakeCtx() omits the flag
      // (→ false), so an enabled-wildcards ctx is the only way to exercise this
      // branch — it must flow into the gate context arg as true.
      // Red ceiling (maxBrowsingLevel = 31) so sfwOnly stays false — this test
      // is about wildcards independence, not the maturity clamp. A token with no
      // claim would now FAIL CLOSED to sfwOnly:true (FIX 2), masking the point.
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ maxBrowsingLevel: 31 }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 12 },
        steps: [],
      });
      const ctx = fakeCtx();
      const caller = blocksRouter.createCaller({
        ...ctx,
        features: { ...(ctx.features as object), wildcards: true },
      } as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockResolveCanGenerateForVersions).toHaveBeenCalledTimes(1);
      const [, gateCtx] = mockResolveCanGenerateForVersions.mock.calls[0];
      expect(gateCtx.wildcardsEnabled).toBe(true);
      // maturity is independent here → with a red ceiling sfwOnly is false.
      expect(gateCtx.sfwOnly).toBe(false);
    });

    it('a page token whose picked model is NOT generatable → FORBIDDEN, no orchestrator call', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims());
      happyVersionLookup();
      happyUser();
      mockResolveCanGenerateForVersions.mockResolvedValue(new Map([[99, { canGenerate: false }]]));
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.estimateWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('fail-closed: page token where the picked version is MISSING from the result Map → FORBIDDEN', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims());
      happyVersionLookup();
      happyUser();
      mockResolveCanGenerateForVersions.mockResolvedValue(new Map()); // empty → miss
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.estimateWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });
  });

  // ── civitai_app_block_submit_failures_total ──────────────────────────────
  // The procedure's own middleware records every failed submit, thrown OR returned as a failed
  // snapshot. Red on origin/main: nothing recorded a submit failure at all.
  describe('submitWorkflow — failure telemetry', () => {
    beforeEach(() => {
      mockRecordSubmitFailure.mockClear();
    });

    it('records nothing for a successful submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        pageClaims({ buzzBudget: 100, appBlockId: 'apb_tele' })
      );
      happyVersionLookup();
      happyUser();
      mockSysRedis.incrBy.mockResolvedValue(25);
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockRecordSubmitFailure).not.toHaveBeenCalled();
    });

    it('a THROWN ecosystem refusal is recorded as ecosystem_unavailable for the verified app', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        pageClaims({ buzzBudget: 1000, appBlockId: 'apb_tele' })
      );
      happyVersionLookup();
      happyUser();
      mockResolveCanGenerateForVersions.mockResolvedValue(new Map([[99, { canGenerate: true }]]));
      // The exact message the generation graph produces for a hidden/disabled ecosystem.
      mockCreateStepsFromGraph.mockRejectedValueOnce(
        new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Validation failed: ecosystem: Ecosystem is currently unavailable',
        })
      );
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockRecordSubmitFailure.mock.calls).toEqual([['apb_tele', 'ecosystem_unavailable']]);
    });

    it('a RETURNED insufficient-budget snapshot is recorded as insufficient_buzz', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ buzzBudget: 5, appBlockId: 'apb_tele' }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 25 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      // Resolved, not thrown: a counter that only watched throws would miss this one.
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/insufficient buzz budget/);
      expect(mockRecordSubmitFailure.mock.calls).toEqual([['apb_tele', 'insufficient_buzz']]);
    });

    it('a failure before the token is verified is labelled unknown', async () => {
      mockVerifyBlockToken.mockResolvedValue(null);
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(mockRecordSubmitFailure.mock.calls).toEqual([['unknown', 'other']]);
    });

    it('a body the input schema refuses is recorded as validation', async () => {
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: { kind: 'not-a-kind' } as never })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockRecordSubmitFailure.mock.calls).toEqual([['unknown', 'validation']]);
    });
  });

  describe('submitWorkflow', () => {
    it('a page token submits when generatable + within budget (no spend bound bypassed)', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockSysRedis.incrBy.mockResolvedValue(25); // reservation under the cap
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      // Entitlement gate ran (security replacement for model-binding).
      expect(mockResolveCanGenerateForVersions).toHaveBeenCalledTimes(1);
      // The daily-cap reservation path runs for pages exactly as for models.
      expect(mockSysRedis.incrBy).toHaveBeenCalledTimes(1);
      expect(mockSysRedis.incrBy.mock.calls[0][1]).toBe(25);
      // Prompt was audited before any orchestrator interaction.
      expect(mockAuditPromptServer).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: 'a cat', userId: 42 })
      );
    });

    it('a page token whose picked model is NOT generatable → FORBIDDEN, no spend, no reservation', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockResolveCanGenerateForVersions.mockResolvedValue(new Map([[99, { canGenerate: false }]]));
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // No orchestrator interaction, no prompt audit, and CRUCIALLY no Buzz
      // reservation (the gate is BEFORE reserveBlockBuzzSpend).
      expect(mockAuditPromptServer).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('a page submit over budget → failed-shape snapshot (no throw), reservation refunded', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ buzzBudget: 5 }));
      happyVersionLookup();
      happyUser();
      // whatif cost 25 > budget 5. The over-budget check is BEFORE the
      // reservation, so no reserve/refund here — matches the model path.
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 25 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.cost).toEqual({ total: 25, authorFee: 0 });
      expect(result.snapshot.error).toMatch(/insufficient buzz/i);
      // Only the whatif ran; the real submit did not.
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      // No reservation was taken (over-budget rejected before reserve).
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('a page submit respects the per-USER daily cap (reservation over cap → failed + refund)', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ buzzBudget: 1000 }));
      happyVersionLookup();
      happyUser();
      // whatif clears the per-call budget, but the reservation tops the daily
      // cap → reject + refund, exactly as for a model token.
      mockSysRedis.incrBy.mockResolvedValue(50015);
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 25 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/daily Buzz cap/i);
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1); // whatif only
      expect(mockSysRedis.decrBy).toHaveBeenCalledTimes(1); // reservation refunded
      // Per-USER key (no appBlockId) — page spend shares the same daily ceiling.
      const incrKey = String(mockSysRedis.incrBy.mock.calls[0][0]);
      expect(incrKey).toMatch(/^system:blocks:buzz-cap:42:\d{4}-\d{2}-\d{2}$/);
    });

    // ──────────────────── GA-gap: orchestrator resource belt ─────────────────
    //
    // The pre-spend gate (`resolveCanGenerateForVersions`) deliberately does NOT
    // check early-access `hasAccess` or the `availability:Private` subscription
    // requirement (see the SCOPE comment on assertViewerCanGeneratePageResources).
    // Those are enforced DOWNSTREAM by the orchestrator resource belt
    // (`getGenerationResourceData` → `getResourceData`, which folds
    // `canGenerate = hasAccess && canGenerate` and throws on a Private resource
    // without an active subscription). That belt runs INSIDE
    // `createTextToImageStep`, and the whatIf step is built BEFORE any Buzz
    // reservation.
    //
    // WHAT THIS PROVES: a page viewer who is NOT entitled to an early-access /
    // Private model — but whose model PASSES the pre-spend gate (canGenerate is
    // the DEFAULT true here, modelling the gate's deliberate blind spot) — is
    // rejected by the belt at the whatIf step, BEFORE any reservation. The
    // reservation path (`reserveBlockBuzzSpend`/incrBy) is never reached, so the
    // viewer spends nothing.
    //
    // WHAT THIS DOES NOT PROVE: that getResourceData's REAL hasAccess/Private
    // logic actually rejects those models — that logic is mocked away here (it
    // lives in the orchestrator service and is exercised by its own suite). This
    // test pins the ORDERING + fail-shape contract (belt before spend, throw →
    // no reservation), not the belt's internal entitlement maths. A DEPLOYED
    // browser run against a real early-access / Private model is still required
    // to prove end-to-end entitlement enforcement on the live page surface.
    it('GA-gap: a page model that passes the pre-spend gate but is rejected by the orchestrator belt (early-access/Private) → no spend, no reservation', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims({ buzzBudget: 1000 }));
      happyVersionLookup();
      happyUser();
      // Pre-spend gate PASSES (default canGenerate:true) — modelling that the
      // gate does NOT see early-access / Private entitlement.
      mockResolveCanGenerateForVersions.mockResolvedValue(new Map([[99, { canGenerate: true }]]));
      // The orchestrator resource belt (inside createTextToImageStep) rejects an
      // un-entitled early-access / Private resource. The whatIf step is the FIRST
      // belt call in submit, and it is BEFORE the reservation.
      mockCreateStepsFromGraph.mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'early access pass required' })
      );
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // The belt threw at the whatIf step — BEFORE any orchestrator submit and
      // BEFORE any Buzz reservation. Nothing was spent.
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled(); // no reservation
      expect(mockSysRedis.decrBy).not.toHaveBeenCalled(); // nothing to refund
    });

    // Companion: the same belt rejection on the ESTIMATE (whatIf) path — the
    // pre-flight cost estimate also runs through createTextToImageStep, so an
    // un-entitled model is rejected before a cost is ever returned to the page.
    it('GA-gap: estimate of a belt-rejected (early-access/Private) page model → throws, no orchestrator submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims());
      happyVersionLookup();
      happyUser();
      mockResolveCanGenerateForVersions.mockResolvedValue(new Map([[99, { canGenerate: true }]]));
      mockCreateStepsFromGraph.mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'this model requires a subscription' })
      );
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.estimateWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });
  });

  // ───────────────────── Page-LoRA (Increment 1) ───────────────────────────
  //
  // A page token can carry `body.additionalResources: [{ modelVersionId,
  // strength }]` (LoRA stack). The server resolves each statelessly, enforces
  // LoRA-only + platform generation-compatibility (getResourceGenerationSupport,
  // GA — allows same-ecosystem AND platform-defined cross-ecosystem LoRAs, still
  // fail-closed on null/unknown), then gates the checkpoint AND every LoRA
  // through resolveCanGenerateForVersions in ONE call — fail-closed if any
  // resource is non-LoRA / not platform-compatible / not entitled. This runs
  // BEFORE resolveBlockCheckpoint / any cost / any reservation.
  describe('Page-LoRA — additionalResources', () => {
    // Multi-version lookup keyed by where.id. Checkpoint 99 = SDXL Checkpoint;
    // additional rows are LoRAs (override per-test for family/type cases).
    function versionRows(rows: Record<number, Record<string, unknown>>) {
      const defaults: Record<number, Record<string, unknown>> = {
        99: {
          id: 99,
          baseModel: 'SDXL 1.0',
          modelId: 7,
          status: 'Published',
          availability: 'Public',
          usageControl: 'Download',
          meta: null,
          generationCoverage: { covered: true },
          model: { id: 7, type: 'Checkpoint', userId: 1 },
        },
        ...rows,
      };
      mockDbRead.modelVersion.findUnique.mockImplementation(async (args: any) => {
        return defaults[args?.where?.id] ?? null;
      });
    }

    const sdxlLora = (id: number, over: Record<string, unknown> = {}) => ({
      id,
      baseModel: 'SDXL 1.0',
      modelId: 100 + id,
      status: 'Published',
      availability: 'Public',
      usageControl: 'Download',
      meta: null,
      generationCoverage: { covered: true },
      model: { id: 100 + id, type: 'LORA', userId: 2 },
      ...over,
    });

    const bodyWithLoras = (resources: Array<{ modelVersionId: number; strength?: number }>) =>
      validBody({ additionalResources: resources });

    function pageClaimsLocal(over: Record<string, unknown> = {}) {
      return validClaims({
        blockInstanceId: 'page_apb_page',
        ctx: { slotId: 'app.page', entityType: 'none' },
        ...over,
      });
    }

    // FIX1 tests use a NON-Checkpoint page body, so resolveBlockCheckpoint falls
    // through rungs 2-4 (viewer override / publisher default / popular). The
    // LoRA-install-precedence suite above leaves a `default_checkpoint_version_id`
    // on the (un-reset) resolveBlockInstance mock — clear both override sources
    // so these tests deterministically reach the platform-popular fallback.
    function clearCheckpointOverrides() {
      (BlockRegistry.resolveBlockInstance as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          source: 'install',
          modelId: 7,
          slotId: 'app.page',
          enabled: true,
          settings: {},
          installedByUserId: 42,
          appBlock: {
            id: 'ab_x',
            blockId: 'gen-from-model',
            appId: 'app',
            status: 'approved',
            manifest: { targets: [{ slotId: 'app.page' }] },
            approvedScopes: ['ai:write:budgeted'],
            app: { allowedScopes: 33554431n },
          },
        }
      );
      mockDbRead.blockUserSettings.findUnique.mockResolvedValue(null);
    }

    it('a page submit gates the checkpoint AND every LoRA in ONE call', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      versionRows({ 201: sdxlLora(201), 202: sdxlLora(202) });
      happyUser();
      mockSysRedis.incrBy.mockResolvedValue(25);
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({
        blockToken: 'tok',
        body: bodyWithLoras([{ modelVersionId: 201, strength: 0.8 }, { modelVersionId: 202 }]),
      });
      expect(result.snapshot.workflowId).toBe('wf_real');
      // The gate ran ONCE with checkpoint + both LoRAs in a single array.
      expect(mockResolveCanGenerateForVersions).toHaveBeenCalledTimes(1);
      const [versions] = mockResolveCanGenerateForVersions.mock.calls[0];
      expect(
        versions.map((v: { id: number }) => v.id).sort((a: number, b: number) => a - b)
      ).toEqual([99, 201, 202]);
    });

    it('SECURITY: an un-entitled LoRA (canGenerate:false) → FORBIDDEN, no spend, no reservation', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      versionRows({ 201: sdxlLora(201) });
      happyUser();
      // Checkpoint is generatable, the LoRA is NOT.
      mockResolveCanGenerateForVersions.mockResolvedValue(
        new Map<number, { canGenerate: boolean }>([
          [99, { canGenerate: true }],
          [201, { canGenerate: false }],
        ])
      );
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled(); // no reservation
      expect(mockAuditPromptServer).not.toHaveBeenCalled();
    });

    it('SECURITY fail-closed: a LoRA MISSING from the result Map → FORBIDDEN', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      versionRows({ 201: sdxlLora(201) });
      happyUser();
      // The LoRA (201) is simply absent from the Map → must be treated as deny.
      mockResolveCanGenerateForVersions.mockResolvedValue(
        new Map<number, { canGenerate: boolean }>([[99, { canGenerate: true }]])
      );
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('rejects a NON-LoRA additional resource (BAD_REQUEST), before the entitlement gate', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // 201 is a Checkpoint, not a LoRA.
      versionRows({ 201: sdxlLora(201, { model: { id: 301, type: 'Checkpoint', userId: 2 } }) });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      // Type rejection happens before the entitlement gate / any spend.
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('rejects a platform-INCOMPATIBLE cross-ecosystem LoRA (BAD_REQUEST), before the entitlement gate', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // GA: the boundary is now getResourceGenerationSupport (platform
      // compatibility), not exact-family equality. Checkpoint is SDXL; the LoRA
      // is SD 1.5 — and there is NO cross-ecosystem generation rule for a SD1
      // LORA into SDXL (the only SD1→SDXL rule covers TextualInversion, not
      // LORA), so getResourceGenerationSupport returns null → still rejected.
      versionRows({ 201: sdxlLora(201, { baseModel: 'SD 1.5' }) });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('rejects an unpublished LoRA (NOT_FOUND), no info leak', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      versionRows({ 201: sdxlLora(201, { status: 'Draft' }) });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('estimate: an un-entitled LoRA → FORBIDDEN, no orchestrator whatif', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal());
      versionRows({ 201: sdxlLora(201) });
      happyUser();
      mockResolveCanGenerateForVersions.mockResolvedValue(
        new Map<number, { canGenerate: boolean }>([
          [99, { canGenerate: true }],
          [201, { canGenerate: false }],
        ])
      );
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.estimateWorkflow({
          blockToken: 'tok',
          body: bodyWithLoras([{ modelVersionId: 201 }]),
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('BELT: a LoRA that passes the pre-spend gate but is rejected by the orchestrator belt (early-access/Private) → no spend', async () => {
      // The pre-spend gate deliberately does NOT see early-access / Private
      // entitlement (default canGenerate:true here). The orchestrator belt (run
      // inside createTextToImageStep for the FULL resource array at whatIf,
      // BEFORE any reservation) is the second fail-closed layer.
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      versionRows({ 201: sdxlLora(201) });
      happyUser();
      mockResolveCanGenerateForVersions.mockResolvedValue(
        new Map<number, { canGenerate: boolean }>([
          [99, { canGenerate: true }],
          [201, { canGenerate: true }],
        ])
      );
      mockCreateStepsFromGraph.mockRejectedValueOnce(
        new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Using Private resources require an active subscription.',
        })
      );
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled(); // belt threw before reserve
      expect(mockSysRedis.decrBy).not.toHaveBeenCalled();
    });

    // ── Money (Piece 4): the multi-resource cost is bounded by BOTH ceilings ──
    it('MONEY: a 2-LoRA gen whose cost exceeds the per-gen budget returns the failed snapshot', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 30 }));
      versionRows({ 201: sdxlLora(201), 202: sdxlLora(202) });
      happyUser();
      // whatif cost (with the LoRAs) is 75 > the 30 per-gen budget.
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 75 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({
        blockToken: 'tok',
        body: bodyWithLoras([{ modelVersionId: 201 }, { modelVersionId: 202 }]),
      });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.cost).toEqual({ total: 75, authorFee: 0 });
      expect(result.snapshot.error).toMatch(/insufficient buzz/i);
      // Only the whatif ran; no real submit, no reservation taken.
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('MONEY: a multi-LoRA gen accumulates against the per-user daily cap (reservation over cap → failed + refund)', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      versionRows({ 201: sdxlLora(201), 202: sdxlLora(202) });
      happyUser();
      // whatif clears the per-call budget, but the reservation (with the LoRA
      // cost folded in) tops the 50,000 daily cap → reject + refund.
      mockSysRedis.incrBy.mockResolvedValue(50040);
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 60 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({
        blockToken: 'tok',
        body: bodyWithLoras([{ modelVersionId: 201 }, { modelVersionId: 202 }]),
      });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/daily Buzz cap/i);
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1); // whatif only
      expect(mockSysRedis.decrBy).toHaveBeenCalledTimes(1); // reservation refunded
      // The reservation amount is the multi-resource cost (ceil 60).
      expect(mockSysRedis.incrBy.mock.calls[0][1]).toBe(60);
    });

    // ── FIX 1: family-match anchors on the RESOLVED checkpoint, not the body ──
    //
    // For a normal page the body model IS the Checkpoint, so resolved.baseModel
    // and the resolved-checkpoint baseModel coincide. But nothing forces the
    // page body to be a Checkpoint: if a page sends a NON-Checkpoint body,
    // resolveBlockCheckpoint resolves a DIFFERENT default checkpoint as the
    // anchor (viewer/publisher/popular-in-ecosystem). The LoRA family-match must
    // validate against THAT checkpoint's baseModel — not the body model's.
    it('FIX1: non-Checkpoint page body — LoRA family-matches the RESOLVED default checkpoint, not the body model', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // Body model 99 is a LoRA (NOT a Checkpoint), baseModel SD 1.5. The
      // additional LoRA 201 is SDXL — it MISMATCHES the body model's family but
      // MATCHES the resolved default checkpoint's family (SDXL, below).
      versionRows({
        99: {
          id: 99,
          baseModel: 'SD 1.5',
          modelId: 7,
          status: 'Published',
          availability: 'Public',
          usageControl: 'Download',
          meta: null,
          generationCoverage: { covered: true },
          model: { id: 7, type: 'LORA', userId: 1 },
        },
        201: sdxlLora(201),
      });
      happyUser();
      clearCheckpointOverrides();
      // resolveBlockCheckpoint (non-Checkpoint body) falls through to the
      // platform-popular fallback → modelMetric.findFirst returns an SDXL
      // checkpoint (version 500). redis.get default = null (cache miss).
      mockDbRead.modelMetric.findFirst.mockResolvedValue({
        modelId: 300,
        model: {
          id: 300,
          name: 'Popular SDXL',
          modelVersions: [{ id: 500, name: 'v1', baseModel: 'SDXL 1.0' }],
        },
      });
      mockSysRedis.incrBy.mockResolvedValue(25);
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      // The SDXL LoRA is compatible with the SDXL *resolved checkpoint* (it would
      // have been rejected if the match used the SD 1.5 body model).
      const result = await caller.submitWorkflow({
        blockToken: 'tok',
        body: bodyWithLoras([{ modelVersionId: 201 }]),
      });
      expect(result.snapshot.workflowId).toBe('wf_real');
      // The gate ran with the body version + the LoRA (both passed the
      // checkpoint-anchored family match).
      expect(mockResolveCanGenerateForVersions).toHaveBeenCalledTimes(1);
      const [versions] = mockResolveCanGenerateForVersions.mock.calls[0];
      expect(
        versions.map((v: { id: number }) => v.id).sort((a: number, b: number) => a - b)
      ).toEqual([99, 201]);
      // The graph input's `model` anchor is the RESOLVED checkpoint (500), not
      // the body version (99). (In the graph shape the checkpoint is `model`,
      // not `resources[0]` — the additional LoRA lives in `resources`.)
      const stepArg = mockCreateStepsFromGraph.mock.calls[0][0];
      expect(stepArg.input.model.id).toBe(500);
      // The block's input urls go through the generation input check as App Blocks input.
      expect(stepArg.inputGate).toEqual(
        expect.objectContaining({ entry: 'appBlocks', isApiCaller: false })
      );
    });

    it('FIX1: non-Checkpoint page body — a LoRA matching the BODY family but NOT the resolved checkpoint is REJECTED', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // Body model 99 is an SD 1.5 LoRA; additional LoRA 201 is ALSO SD 1.5
      // (matches the body) — but the resolved default checkpoint is SDXL, so the
      // checkpoint-anchored match must REJECT it. (Old body-anchored logic would
      // have wrongly accepted it.)
      versionRows({
        99: {
          id: 99,
          baseModel: 'SD 1.5',
          modelId: 7,
          status: 'Published',
          availability: 'Public',
          usageControl: 'Download',
          meta: null,
          generationCoverage: { covered: true },
          model: { id: 7, type: 'LORA', userId: 1 },
        },
        201: sdxlLora(201, { baseModel: 'SD 1.5', model: { id: 301, type: 'LORA', userId: 2 } }),
      });
      happyUser();
      clearCheckpointOverrides();
      mockDbRead.modelMetric.findFirst.mockResolvedValue({
        modelId: 300,
        model: {
          id: 300,
          name: 'Popular SDXL',
          modelVersions: [{ id: 500, name: 'v1', baseModel: 'SDXL 1.0' }],
        },
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      // Rejected at the family boundary — before the entitlement gate / any spend.
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    // ── FIX 2: an unrecognized base-model FAILS CLOSED under the GA check ──────
    //
    // GA: the boundary is getResourceGenerationSupport, which does
    // baseModelByName.get(...) for BOTH sides and returns null when either is
    // unrecognized. So an unknown checkpoint baseModel OR an unknown LoRA
    // baseModel → null → reject. This preserves the fail-closed-on-unknown
    // posture the old 'Other'-sentinel guards provided, without those guards.
    it('FIX2: a checkpoint + LoRA with unknown baseModels → BAD_REQUEST (fail-closed on unknown)', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // Checkpoint body baseModel is an unrecognized string; the LoRA has a
      // DIFFERENT unrecognized string. The unknown CHECKPOINT alone makes
      // getResourceGenerationSupport return null → reject (it never even looks
      // up the LoRA's ecosystem once the primary is unresolved).
      versionRows({
        99: {
          id: 99,
          baseModel: 'TotallyUnknownBase-Z',
          modelId: 7,
          status: 'Published',
          availability: 'Public',
          usageControl: 'Download',
          meta: null,
          generationCoverage: { covered: true },
          model: { id: 7, type: 'Checkpoint', userId: 1 },
        },
        201: sdxlLora(201, { baseModel: 'AnotherUnknownBase-Q' }),
      });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      // Denied before the entitlement gate / any spend.
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    it('FIX2: a known checkpoint + an unknown-baseModel LoRA → BAD_REQUEST', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // Checkpoint is a recognized SDXL baseModel; the LoRA baseModel is unknown.
      // getResourceGenerationSupport resolves the primary ecosystem but then
      // baseModelByName.get(loraBaseModel) is undefined → null → reject. An
      // unrecognized LoRA must be denied even against a known checkpoint.
      versionRows({ 201: sdxlLora(201, { baseModel: 'UnknownBaseModel-XYZ' }) });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    // ── LOW-1: the literal 'Other' base-model group FAILS CLOSED ──────────────
    //
    // Regression guard for the GA swap. The null check alone does NOT catch the
    // platform's RECOGNIZED baseModel record literally named 'Other' (BM.Other →
    // ECO.Other): baseModelByName.get('Other') SUCCEEDS, so an ('Other','Other')
    // pair resolves both sides to the SAME ECO.Other ecosystem and
    // getGenerationSupport short-circuits to 'full' BEFORE any disabled/coverage
    // check → non-null → ACCEPT — a fail-OPEN on a billing boundary. The re-added
    // getBaseModelSetType(...) === 'Other' guard must reject it (the entitlement
    // gate must NOT be reached and NO spend reserved).
    it("LOW-1: a checkpoint + LoRA both with the literal 'Other' baseModel → BAD_REQUEST (fail-closed on 'Other' group)", async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // Checkpoint body 99 is the recognized 'Other' baseModel record; the LoRA
      // is also 'Other'. Without the explicit guard getResourceGenerationSupport
      // would return 'full' (same ECO.Other ecosystem) and the pair would be
      // accepted — the fail-open this test pins shut.
      versionRows({
        99: {
          id: 99,
          baseModel: 'Other',
          modelId: 7,
          status: 'Published',
          availability: 'Public',
          usageControl: 'Download',
          meta: null,
          generationCoverage: { covered: true },
          model: { id: 7, type: 'Checkpoint', userId: 1 },
        },
        201: sdxlLora(201, { baseModel: 'Other' }),
      });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      // The entitlement gate must NOT be reached and NO Buzz reserved.
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    // LOW-1 (LoRA side): a recognized non-'Other' checkpoint + a literal-'Other'
    // LoRA must also fail closed — the LoRA-side guard rejects before the
    // support call even though the checkpoint is fine.
    it("LOW-1: a recognized checkpoint + a literal-'Other' LoRA → BAD_REQUEST", async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // Checkpoint 99 is SDXL (versionRows default); the LoRA is the literal
      // 'Other' baseModel record. getResourceGenerationSupport('SDXL 1.0',
      // 'Other', LORA) is null here (different ecosystems, no rule) so this also
      // passes via the null check — but the explicit guard rejects it FIRST,
      // independent of the support call.
      versionRows({ 201: sdxlLora(201, { baseModel: 'Other' }) });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    // ── GA: platform-VALID cross-ecosystem LoRA is now ACCEPTED ────────────────
    //
    // This is the core proof of the GA swap. Before GA, the exact-family
    // equality (getBaseModelSetType) collapsed Pony into its own family ('Pony')
    // distinct from SDXL and REJECTED a Pony LoRA on an SDXL checkpoint. The
    // platform, however, defines an explicit cross-ecosystem generation rule
    // (crossEcosystemRules: Pony → SDXL for LORA/DoRA/LoCon/etc. = 'partial'), so
    // getResourceGenerationSupport('SDXL 1.0', 'Pony', LORA) is non-null → the
    // gate must now PROCEED to the entitlement gate (no family BAD_REQUEST).
    it('GA: a platform-compatible cross-ecosystem LoRA (Pony on an SDXL checkpoint) is ACCEPTED', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      // Checkpoint 99 is SDXL (versionRows default); the additional LoRA is Pony.
      versionRows({ 201: sdxlLora(201, { baseModel: 'Pony' }) });
      happyUser();
      mockSysRedis.incrBy.mockResolvedValue(25);
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({
        blockToken: 'tok',
        body: bodyWithLoras([{ modelVersionId: 201 }]),
      });
      expect(result.snapshot.workflowId).toBe('wf_real');
      // It cleared the compatibility boundary and reached the entitlement gate
      // (checkpoint + the cross-ecosystem LoRA in ONE call) — NOT a family
      // BAD_REQUEST.
      expect(mockResolveCanGenerateForVersions).toHaveBeenCalledTimes(1);
      const [versions] = mockResolveCanGenerateForVersions.mock.calls[0];
      expect(
        versions.map((v: { id: number }) => v.id).sort((a: number, b: number) => a - b)
      ).toEqual([99, 201]);
    });

    // ── GA: a genuinely-incompatible cross-ecosystem LoRA is STILL rejected ────
    //
    // A Flux LoRA on an SDXL checkpoint: different ecosystems with NO
    // cross-ecosystem generation rule between them, so
    // getResourceGenerationSupport('SDXL 1.0', 'Flux.1 D', LORA) is null → reject.
    // This proves the GA widening did NOT collapse into "accept any cross-
    // ecosystem LoRA" — only the platform-permitted pairs pass.
    it('GA: a genuinely-incompatible cross-ecosystem LoRA (Flux on an SDXL checkpoint) is STILL BAD_REQUEST', async () => {
      mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
      versionRows({ 201: sdxlLora(201, { baseModel: 'Flux.1 D' }) });
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    });

    // ─────────────────────────────────────────────────────────────────────────
    // REGRESSION — issue #4159: `additionalResources` was dead for EVERY LoRA
    // that survived the compatibility gate.
    //
    // 🔴 WHY THE REST OF THIS FILE COULD NOT SEE IT. `createWorkflowStepsFromGraphInput`
    // is mocked at the module boundary for the whole suite, so the generation
    // graph — the thing that rejected the built input — never ran. Every test
    // above that submits a compatible LoRA is green on `main` while production
    // returns HTTP 400. So these tests re-arm the ONE step that was stubbed out:
    // the mock runs the REAL `generationHub.parse` on the input the router
    // actually built, and reproduces `validateInput`'s throw on failure (same
    // `Validation failed: <key>: <message>` shape). Nothing else is unmocked.
    //
    // The defect: `buildImageWorkflowInput` emitted `{ id, strength }`, which
    // satisfies the resources node's loose INPUT schema but not its OUTPUT
    // schema (`resourceSchema`, which requires `model: { type }`) — the enrichment
    // that fills `model` runs AFTER validation. Observable as
    // `Validation failed: resources: Invalid input: expected object, received undefined`.
    // ─────────────────────────────────────────────────────────────────────────
    describe('REGRESSION #4159 — a compatible LoRA survives REAL graph validation', () => {
      // A free viewer's server-shaped generation context — the same fields
      // `buildGenerationContext` produces, hand-built so this stays off DB/redis.
      // (Mirrors `baseCtx` in model-substitution.test.ts.)
      const graphCtx = {
        limits: { maxQuantity: 4, maxResources: 10, vidQuantity: 1 },
        user: { isMember: false, tier: 'free' },
        flags: {},
        selfHostedDisabledEcosystems: [],
        selfHostedMode: 'enabled',
        gateRules: [],
      };

      /**
       * Re-arm the step builder with REAL graph validation. Returns the parse
       * results so a test can assert on them directly as well as through the
       * procedure's outcome.
       */
      function withRealGraphValidation() {
        const parses: Array<{ success: boolean; errors?: Record<string, { message: string }> }> =
          [];
        mockCreateStepsFromGraph.mockImplementation(
          async ({ input }: { input: Record<string, unknown> }) => {
            const result = generationHub.parse(
              reconcileSelectors(input).raw,
              graphCtx as never
            ) as {
              success: boolean;
              errors?: Record<string, { message: string }>;
              data?: Record<string, unknown>;
            };
            parses.push({ success: result.success, errors: result.errors });
            if (!result.success) {
              // Byte-for-byte the message shape `validateInput` throws, which is
              // what reached the block as the failure snapshot's `error`.
              const errorMessages = Object.entries(result.errors ?? {})
                .map(([key, error]) => `${key}: ${error.message}`)
                .join(', ');
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: `Validation failed: ${errorMessages}`,
              });
            }
            return {
              steps: [{ $type: 'textToImage', name: 's1', input: {} }],
              workflowMetadata: undefined,
            };
          }
        );
        return parses;
      }

      // 🔴 THE ARM THAT WAS RED BEFORE THE FIX. A compatible SDXL LoRA on an
      // SDXL checkpoint must price. On `main` this rejects with
      // `Validation failed: resources: Invalid input: expected object, received undefined`.
      it('estimate: a COMPATIBLE LoRA prices — the graph accepts the built resources', async () => {
        mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
        versionRows({ 201: sdxlLora(201) });
        happyUser();
        const parses = withRealGraphValidation();
        mockSubmitWorkflow.mockResolvedValueOnce({
          id: '',
          status: 'succeeded',
          cost: { total: 7 },
          steps: [],
        });
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        const result = await caller.estimateWorkflow({
          blockToken: 'tok',
          body: bodyWithLoras([{ modelVersionId: 201, strength: 0.8 }]),
        });
        // The block's fail-closed guard is `typeof cost.total === 'number'`.
        expect(typeof result.snapshot.cost?.total).toBe('number');
        expect(result.snapshot.cost?.total).toBe(7);
        // The graph really ran, really succeeded, and really carried the LoRA
        // (a positive control: a validator wired to nothing would record none).
        expect(parses).toHaveLength(1);
        expect(parses[0].success).toBe(true);
        // …and the input it accepted carries the resolved type, not a placeholder.
        const stepArg = mockCreateStepsFromGraph.mock.calls[0][0];
        expect(stepArg.input.resources).toEqual([
          { id: 201, strength: 0.8, model: { type: 'LORA' } },
        ]);
      });

      // 🔴 MUTANT-KILLER for the ROUTER's half of the thread. Every other
      // fixture in this file is LORA-typed (`sdxlLora`), so replacing
      // `resourceTypes.set(id, lora.modelType)` with the literal `'LORA'`
      // SURVIVED a 4168-test sweep — the builder-side LoCon test pins only the
      // BOUND model, not the additional-resource map. Without this, the
      // fail-closed throw guards nothing: a hardcoded `'LORA'` would be
      // indistinguishable from a resolved one. Two DISTINCT non-LORA types, so
      // no single literal can satisfy the assertion.
      it('the resolved type is THREADED per-resource — a LoCon + DoRA stack is not flattened to LORA', async () => {
        mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
        versionRows({
          202: sdxlLora(202, { model: { id: 302, type: 'LoCon', userId: 2 } }),
          203: sdxlLora(203, { model: { id: 303, type: 'DoRA', userId: 2 } }),
        });
        happyUser();
        const parses = withRealGraphValidation();
        mockSubmitWorkflow.mockResolvedValueOnce({
          id: '',
          status: 'succeeded',
          cost: { total: 11 },
          steps: [],
        });
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        const result = await caller.estimateWorkflow({
          blockToken: 'tok',
          body: bodyWithLoras([
            { modelVersionId: 202, strength: 0.6 },
            { modelVersionId: 203, strength: 0.4 },
          ]),
        });
        expect(result.snapshot.cost?.total).toBe(11);
        expect(parses[0].success).toBe(true);
        const stepArg = mockCreateStepsFromGraph.mock.calls[0][0];
        expect(stepArg.input.resources).toEqual([
          { id: 202, strength: 0.6, model: { type: 'LoCon' } },
          { id: 203, strength: 0.4, model: { type: 'DoRA' } },
        ]);
      });

      // The bound-model push is now type-bounded: a type the graph routes to its
      // OWN singleton node (Upscaler/VAE) must be refused, not billed as an
      // additional network. Reviving the push without this would have widened
      // the surface well past what the fix describes.
      it('a bound model whose type belongs in a SINGLETON graph slot is refused, not billed as a network', async () => {
        mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
        versionRows({
          99: {
            id: 99,
            baseModel: 'SDXL 1.0',
            modelId: 7,
            status: 'Published',
            availability: 'Public',
            usageControl: 'Download',
            meta: null,
            generationCoverage: { covered: true },
            model: { id: 7, type: 'VAE', userId: 1 },
          },
        });
        happyUser();
        clearCheckpointOverrides();
        mockDbRead.modelMetric.findFirst.mockResolvedValue({
          modelId: 300,
          model: {
            id: 300,
            name: 'Popular SDXL',
            modelVersions: [{ id: 500, name: 'v1', baseModel: 'SDXL 1.0' }],
          },
        });
        withRealGraphValidation();
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        await expect(
          caller.estimateWorkflow({ blockToken: 'tok', body: validBody() })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: /bound to a VAE model/ });
        // Refused before the orchestrator is reached — no whatIf, no spend.
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      });

      it('submit: the SAME builder feeds submitWorkflow, so it must pass the SAME validation', async () => {
        mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
        versionRows({ 201: sdxlLora(201) });
        happyUser();
        const parses = withRealGraphValidation();
        mockSysRedis.incrBy.mockResolvedValue(9);
        mockSubmitWorkflow
          .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 9 }, steps: [] })
          .mockResolvedValueOnce({
            id: 'wf_real',
            status: 'unassigned',
            cost: { total: 9 },
            steps: [],
          });
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        const result = await caller.submitWorkflow({
          blockToken: 'tok',
          body: bodyWithLoras([{ modelVersionId: 201, strength: 1.1 }]),
        });
        expect(result.snapshot.workflowId).toBe('wf_real');
        // whatIf preflight + real submit both validated, both succeeded.
        expect(parses.every((p) => p.success)).toBe(true);
        expect(parses.length).toBeGreaterThanOrEqual(1);
      });

      // NEGATIVE CONTROL for the harness above: the same re-armed validator must
      // be able to go RED. Without this, a green first arm is indistinguishable
      // from a parse that cannot fail.
      it('CONTROL: the re-armed validator DOES reject a genuinely invalid graph input', async () => {
        const bad = generationHub.parse(
          {
            workflow: 'txt2img',
            ecosystem: 'SDXL',
            model: { id: 99 },
            // The pre-fix shape, verbatim.
            resources: [{ id: 201, strength: 0.8 }],
            prompt: 'a cat',
            sampler: 'Euler',
            steps: 25,
            quantity: 1,
            priority: 'low',
          },
          graphCtx as never
        ) as { success: boolean; errors?: Record<string, { message: string }> };
        expect(bad.success).toBe(false);
        // The exact string the issue records off the wire.
        expect(bad.errors?.resources?.message).toMatch(/expected object, received undefined/);
      });

      // The compatibility gate is upstream of graph validation and must keep its
      // clean, intentional rejection — the fix must not widen it.
      it('an INCOMPATIBLE LoRA still gets the existing clean rejection (gate not widened)', async () => {
        mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
        // SD 1.5 LoRA against the SDXL checkpoint — no SD1→SDXL LORA rule.
        versionRows({ 201: sdxlLora(201, { baseModel: 'SD 1.5' }) });
        happyUser();
        withRealGraphValidation();
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        await expect(
          caller.estimateWorkflow({
            blockToken: 'tok',
            body: bodyWithLoras([{ modelVersionId: 201 }]),
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'a selected LoRA is not compatible with the checkpoint base model',
        });
        expect(mockCreateStepsFromGraph).not.toHaveBeenCalled();
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      });

      // CONTROL: a no-LoRA estimate priced before the fix and must still price —
      // so a green suite cannot be explained by the LoRA arm having been made
      // trivially reachable.
      it('CONTROL: a no-LoRA estimate still prices under the same real validation', async () => {
        mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
        versionRows({});
        happyUser();
        const parses = withRealGraphValidation();
        mockSubmitWorkflow.mockResolvedValueOnce({
          id: '',
          status: 'succeeded',
          cost: { total: 4 },
          steps: [],
        });
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
        expect(result.snapshot.cost?.total).toBe(4);
        expect(parses[0].success).toBe(true);
        const stepArg = mockCreateStepsFromGraph.mock.calls[0][0];
        expect(stepArg.input.resources).toEqual([]);
      });

      // 🔴 WIDER THAN THE ISSUE TITLE. The bound-model network takes the SAME
      // `resources.push`, so a block bound to a LoRA (rather than a Checkpoint)
      // was equally dead — with NO `additionalResources` at all. Also RED on
      // `main`, with the identical message.
      it('a LoRA-BOUND body (no additionalResources) also prices — same push, same defect', async () => {
        mockVerifyBlockToken.mockResolvedValue(pageClaimsLocal({ buzzBudget: 1000 }));
        // Body model 99 is itself an SDXL LoRA, so the builder pushes it into
        // `resources` and resolves a DIFFERENT checkpoint (500) as the anchor.
        versionRows({
          99: {
            id: 99,
            baseModel: 'SDXL 1.0',
            modelId: 7,
            status: 'Published',
            availability: 'Public',
            usageControl: 'Download',
            meta: null,
            generationCoverage: { covered: true },
            model: { id: 7, type: 'LORA', userId: 1 },
          },
        });
        happyUser();
        clearCheckpointOverrides();
        mockDbRead.modelMetric.findFirst.mockResolvedValue({
          modelId: 300,
          model: {
            id: 300,
            name: 'Popular SDXL',
            modelVersions: [{ id: 500, name: 'v1', baseModel: 'SDXL 1.0' }],
          },
        });
        const parses = withRealGraphValidation();
        mockSubmitWorkflow.mockResolvedValueOnce({
          id: '',
          status: 'succeeded',
          cost: { total: 5 },
          steps: [],
        });
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
        expect(result.snapshot.cost?.total).toBe(5);
        expect(parses[0].success).toBe(true);
        const stepArg = mockCreateStepsFromGraph.mock.calls[0][0];
        expect(stepArg.input.model.id).toBe(500);
        expect(stepArg.input.resources).toEqual([{ id: 99, strength: 1, model: { type: 'LORA' } }]);
      });
    });

    // ── Model-path guard: additionalResources is page-only ─────────────────
    it('MODEL token with additionalResources → FORBIDDEN (page-only feature, no un-gated fan-out)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      happyVersionLookup();
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: bodyWithLoras([{ modelVersionId: 201 }]) })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // Rejected before the entitlement gate / any orchestrator interaction.
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('MODEL token estimate with additionalResources → FORBIDDEN', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.estimateWorkflow({
          blockToken: 'tok',
          body: bodyWithLoras([{ modelVersionId: 201 }]),
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });
  });

  describe('REGRESSION — model token still enforces model binding', () => {
    it('estimate: a MODEL token (no entityType) with a mismatched body.modelId → FORBIDDEN', async () => {
      // ctx.modelId 999 ≠ body.modelId 7, and NO entityType → model path → the
      // model-binding check must still fire. The entitlement gate must NOT run
      // (model tokens never reach the page branch).
      mockVerifyBlockToken.mockResolvedValue(validClaims({ ctx: { modelId: 999 } }));
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.estimateWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
    });

    it('submit: a MODEL token with a mismatched body.modelId → FORBIDDEN (binding unchanged)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 100, ctx: { modelId: 999 } })
      );
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('submit: a matching MODEL token does NOT run the page entitlement gate', async () => {
      // The standard happy model path (ctx.modelId 7 === body 7) must keep its
      // exact behaviour — no canGenerate call (model binding IS the gate).
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockSysRedis.incrBy.mockResolvedValue(25);
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockResolveCanGenerateForVersions).not.toHaveBeenCalled();
    });
  });
});

/**
 * MATURITY ENFORCEMENT (GA gate) — the authoritative server-side belt.
 *
 * The maturity ceiling is derived from the TOKEN's `maxBrowsingLevel` claim
 * (server-minted from the request host), NEVER from a client body field. A
 * SFW-domain token (green/blue → claim = sfwBrowsingLevelsFlag) must force
 * `allowMatureContent: false` into the orchestrator workflow body; a red token
 * (claim = allBrowsingLevelsFlag) must leave it unset (no clamp). A token with
 * NO claim (legacy / pre-feature) fails CLOSED to SFW.
 *
 * Browsing-level flag values (NsfwLevel bits): PG=1, PG13=2 → SFW=3;
 * R|X|XXX add 4|8|16 → all = 31.
 */
const SFW_CEILING = 3; // sfwBrowsingLevelsFlag (PG | PG13)
const ALL_CEILING = 31; // allBrowsingLevelsFlag (PG | PG13 | R | X | XXX)

describe('blocks workflow — color-domain maturity enforcement', () => {
  function lastSubmitBody() {
    const calls = mockSubmitWorkflow.mock.calls;
    return (calls[calls.length - 1][0] as { body: Record<string, unknown> }).body;
  }
  function firstSubmitBody() {
    return (mockSubmitWorkflow.mock.calls[0][0] as { body: Record<string, unknown> }).body;
  }

  describe('estimateWorkflow', () => {
    it('green-domain token (SFW ceiling) forces allowMatureContent=false into the whatif body', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ domain: 'green', maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 5 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(firstSubmitBody().allowMatureContent).toBe(false);
    });

    it('blue-domain token (SFW ceiling, product decision) ALSO forces allowMatureContent=false', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ domain: 'blue', maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 5 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(firstSubmitBody().allowMatureContent).toBe(false);
    });

    it('red-domain token (mature ceiling) does NOT clamp — allowMatureContent omitted', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ domain: 'red', maxBrowsingLevel: ALL_CEILING })
      );
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 5 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(firstSubmitBody()).not.toHaveProperty('allowMatureContent');
    });

    it('legacy token (no maxBrowsingLevel claim) FAILS CLOSED to SFW', async () => {
      // validClaims() carries NO maxBrowsingLevel — the pre-feature shape.
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 5 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(firstSubmitBody().allowMatureContent).toBe(false);
    });
  });

  describe('submitWorkflow', () => {
    function happySubmit(cost = 10) {
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: cost }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: cost },
          steps: [],
        });
    }

    it('green-domain token forces allowMatureContent=false on BOTH whatif and real submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, domain: 'green', maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
      expect(firstSubmitBody().allowMatureContent).toBe(false); // whatif
      expect(lastSubmitBody().allowMatureContent).toBe(false); // real submit
    });

    it('blue-domain token (SFW per product decision) forces allowMatureContent=false on the real submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, domain: 'blue', maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(lastSubmitBody().allowMatureContent).toBe(false);
    });

    it('red-domain token leaves allowMatureContent UNSET (mature allowed)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, domain: 'red', maxBrowsingLevel: ALL_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(firstSubmitBody()).not.toHaveProperty('allowMatureContent');
      expect(lastSubmitBody()).not.toHaveProperty('allowMatureContent');
    });

    it('legacy token (no claim) FAILS CLOSED to SFW on the real submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(lastSubmitBody().allowMatureContent).toBe(false);
    });

    it('clamp is TOKEN-derived: a malicious body cannot widen a SFW token to mature', async () => {
      // The token is SFW (green). The attacker stuffs allowMatureContent:true
      // (and an nsfwLevel) onto the BODY. The schema strips unknowns, and even
      // if it didn't, the clamp reads the TOKEN claim — the submitted body MUST
      // still carry allowMatureContent:false.
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, domain: 'green', maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({
        blockToken: 'tok',
        body: { ...validBody(), allowMatureContent: true, nsfwLevel: 'xxx' } as never,
      });
      expect(lastSubmitBody().allowMatureContent).toBe(false);
    });

    it('prompt audit isGreen is DOMAIN-derived: SFW token → isGreen=true', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, domain: 'blue', maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockAuditPromptServer).toHaveBeenCalledWith(
        expect.objectContaining({ isGreen: true })
      );
    });

    it('prompt audit isGreen is DOMAIN-derived: red token → isGreen=false', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, domain: 'red', maxBrowsingLevel: ALL_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockAuditPromptServer).toHaveBeenCalledWith(
        expect.objectContaining({ isGreen: false })
      );
    });
  });
});

/**
 * Buzz-type PARITY with the on-site generator. Block-initiated workflows used
 * to hardcode currencies=['yellow']; they now derive blue-first + the domain
 * currency from the AUTHORITATIVE token maturity ceiling (resolveBlockMaturity
 * → isGreen), at parity with on-site resolveGenerationCurrencies:
 *   - SFW (green/blue, SFW ceiling) → ['blue','green']
 *   - mature (.red, mature ceiling) → ['blue','yellow']
 * And the SPENT currency is recorded on the spend-attribution row so the
 * (dark) payout rail can exclude free/granted Buzz.
 */
describe('blocks workflow — buzz-type parity + spend-attribution currency', () => {
  function happySubmit(cost = 10) {
    mockSubmitWorkflow
      .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: cost }, steps: [] })
      .mockResolvedValueOnce({
        id: 'wf_real',
        status: 'unassigned',
        cost: { total: cost },
        steps: [],
      });
  }
  function bodyOf(callIdx: number) {
    return (mockSubmitWorkflow.mock.calls[callIdx][0] as { body: Record<string, unknown> }).body;
  }

  // NOTE: these assert the SHAPE (a 2-element set at every submit site). The global
  // `@civitai/orchestration-client` mock now carries the real BuzzClientAccount values,
  // so the exact ORDER is asserted with literal arrays in the
  // "accountType on kind:'step' bodies" block at the end of this file; the pure
  // `BuzzSpendType` ordering is in src/server/utils/__tests__/buzz-helpers.test.ts.
  describe('estimateWorkflow currencies (whatIf)', () => {
    it('derives a 2-element parity currency set (was 1-element yellow-only)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ maxBrowsingLevel: SFW_CEILING }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        cost: { total: 5 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      const currencies = bodyOf(0).currencies as unknown[];
      expect(Array.isArray(currencies)).toBe(true);
      expect(currencies).toHaveLength(2);
    });
  });

  describe('submitWorkflow currencies (whatIf cost-check AND real submit MATCH)', () => {
    it('applies the SAME 2-element parity currency set to both submit bodies', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
      const whatIf = bodyOf(0).currencies as unknown[];
      const real = bodyOf(1).currencies as unknown[];
      // Both sites get a 2-element set, and the real submit's set is identical
      // to the whatIf cost-check's (so the estimate matches what's drained).
      expect(whatIf).toHaveLength(2);
      expect(real).toEqual(whatIf);
    });
  });

  describe('spend-attribution records a payout-safe currency basis (conservative free floor)', () => {
    // green is PAID/payout-eligible, but the orchestrator doesn't surface the
    // real per-account split and blocks drain blue (free) FIRST, so we stamp the
    // conservative free floor (blue) → 0 payout until a follow-up records the
    // real debit. Both domains stamp blue.
    it('SFW block records buzzType="blue" (free first-drained floor → 0 payout)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      // The spend write is fire-and-forget; flush the microtask queue.
      await Promise.resolve();
      await Promise.resolve();
      expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
      expect(mockRecordSpendAttribution.mock.calls[0][0]).toMatchObject({
        buzzType: 'blue',
        workflowId: 'wf_real',
      });
    });

    it('mature (.red) block ALSO records buzzType="blue" (free first-drained floor → 0 payout)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, maxBrowsingLevel: ALL_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
      expect(mockRecordSpendAttribution.mock.calls[0][0]).toMatchObject({
        buzzType: 'blue',
        workflowId: 'wf_real',
      });
    });
  });

  // ---- viewer-picked accountType (money page blocks) ----------------------
  // Here: an ALLOWED / ABSENT pick submits normally, and a DISALLOWED pick is
  // REJECTED before any orchestrator spend. The exact reordered `currencies` are
  // asserted with literal arrays at the end of this file.
  describe('honors body.accountType (preferred-first, domain-clamped)', () => {
    it('absent accountType → submits normally (Auto, both submit sites fire)', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
      // Auto still derives the 2-element parity currency set at both sites.
      expect((bodyOf(0).currencies as unknown[]).length).toBe(2);
      expect((bodyOf(1).currencies as unknown[]).length).toBe(2);
    });

    it('ALLOWED accountType (green on a SFW block) → submits normally', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      happySubmit();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({
        blockToken: 'tok',
        body: validBody({ accountType: 'green' }),
      });
      expect(result.snapshot.workflowId).toBe('wf_real');
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(2);
      // whatIf + real still carry the same currency set (estimate matches drain).
      expect((bodyOf(1).currencies as unknown[]).length).toBe(2);
    });

    it('DISALLOWED accountType (yellow on a SFW block) → BAD_REQUEST, no spend', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, maxBrowsingLevel: SFW_CEILING })
      );
      happyVersionLookup();
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody({ accountType: 'yellow' }) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      // The domain clamp must fire BEFORE any orchestrator interaction.
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('DISALLOWED accountType (green on a mature .red block) → BAD_REQUEST, no spend', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({ buzzBudget: 1000, maxBrowsingLevel: ALL_CEILING })
      );
      happyVersionLookup();
      happyUser();
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({ blockToken: 'tok', body: validBody({ accountType: 'green' }) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('rejects an out-of-enum accountType at the schema boundary (zod)', async () => {
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await expect(
        caller.submitWorkflow({
          blockToken: 'tok',
          // `red` is disabled and not in the spendable enum → zod rejects.
          body: validBody({ accountType: 'red' }) as never,
        })
      ).rejects.toThrow();
    });
  });
});

// ---- getMyBuzzBalance (host-mediated, token-bound balance read) ------------
// Money page blocks read the VIEWER's OWN spendable balances via the block
// token WITHOUT holding buzz:read:self. userId is derived from the self-bound
// token sub, never client input — a page can only read its own session's user.
// `getMyBuzzBalance` is no longer the scope-free convenience path it was: it now
// requires the same `buzz:read:self` CONSENT its sibling self-reads require. The author
// capability that used to be its only narrowing gate is gone from the runtime, and a
// scope-free balance read would have been a widening.
const BALANCE_READ = ['buzz:read:self'];

describe('blocks.getMyBuzzBalance', () => {
  it('returns the three spendable balances for a valid token (from getUserBuzzAccounts)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BALANCE_READ }));
    happyUser();
    // getUserBuzzAccounts returns every spend type; the proc projects to three.
    mockGetUserBuzzAccounts.mockResolvedValue({ blue: 100, green: 20, yellow: 5, red: 999 });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyBuzzBalance({ blockToken: 'tok' });
    expect(result).toEqual({ blue: 100, green: 20, yellow: 5 });
    // Never returns internal types (red / creatorProgram / cash).
    expect(result).not.toHaveProperty('red');
    // The balance is read for the TOKEN subject (42), not any client input.
    expect(mockGetUserBuzzAccounts).toHaveBeenCalledWith({ userId: 42 });
  });

  it('defaults missing account values to 0', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BALANCE_READ }));
    happyUser();
    mockGetUserBuzzAccounts.mockResolvedValue({ blue: 50 } as never);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyBuzzBalance({ blockToken: 'tok' });
    expect(result).toEqual({ blue: 50, green: 0, yellow: 0 });
  });

  it('rejects an invalid block token with UNAUTHORIZED (never reads a balance)', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzBalance({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockGetUserBuzzAccounts).not.toHaveBeenCalled();
  });

  it('rejects an anon subject with UNAUTHORIZED (no balance to read)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ sub: 'anon', scopes: BALANCE_READ }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzBalance({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockGetUserBuzzAccounts).not.toHaveBeenCalled();
  });

  it('rejects when the App Blocks flag is disabled (kill-switch)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BALANCE_READ }));
    happyUser();
    mockIsAppBlocksEnabled.mockResolvedValue(false);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzBalance({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Apps are not enabled',
    });
    expect(mockGetUserBuzzAccounts).not.toHaveBeenCalled();
  });

  // REPLACES the old "rejects a non-author subject with FORBIDDEN (author gate)". The
  // author gate is gone from this procedure; CONSENT is what narrows it now, and this is
  // the test that keeps the removal from being a widening.
  it('rejects a token lacking buzz:read:self with FORBIDDEN (no balance read)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: ['ai:write:budgeted'] }));
    happyUser();
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzBalance({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'block lacks buzz:read:self scope',
    });
    expect(mockGetUserBuzzAccounts).not.toHaveBeenCalled();
  });

  // The complement: a NON-AUTHOR carrying the consent scope is SERVED. Without this pair
  // the FORBIDDEN above could equally be attributed to the subject rather than the scope.
  it('SERVES a non-author subject whose token carries buzz:read:self', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BALANCE_READ }));
    mockGetSessionUser.mockResolvedValue({ id: 42, isModerator: false, tier: 'free' });
    mockIsAppBlocksAuthorEnabled.mockResolvedValue(false);
    mockGetUserBuzzAccounts.mockResolvedValue({ blue: 1, green: 2, yellow: 3 });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzBalance({ blockToken: 'tok' })).resolves.toEqual({
      blue: 1,
      green: 2,
      yellow: 3,
    });
  });
});

// ---- getMyViewer (host-mediated, token-bound viewer identity read) ----------
// A page block reads the VIEWER's OWN identity ("who am I") via the block token,
// backing the SDK useViewer() hook. userId is derived from the self-bound token
// sub (never client input), gated on the `user:read:self` consent scope. (So is
// getMyBuzzBalance now, on `buzz:read:self` — this used to contrast against it as the
// scope-free read.) Mirrors /api/v1/blocks/me: dbWrite ban/mute/
// deleted lookup, 404 on deleted, 403 on banned, `status:'muted'` for muted.
const VIEWER_READ = ['user:read:self'];

describe('blocks.getMyViewer', () => {
  it('returns the SELF-BOUND viewer identity for a valid token (id/username/status/buzzBudget)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyViewer({ blockToken: 'tok' });
    // buzzBudget comes from the token claim (validClaims default 50).
    expect(result).toEqual({
      id: 42,
      username: 'u',
      status: 'active',
      image: null,
      buzzBudget: 50,
    });
    // The identity is read for the TOKEN subject (42) — NEVER a client input.
    expect(mockDbWriteUserFindUnique.mock.calls[0][0].where).toEqual({ id: 42 });
  });

  it('passes a muted viewer through with status:muted', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ }));
    mockDbWriteUserFindUnique.mockResolvedValue({
      id: 42,
      username: 'u',
      bannedAt: null,
      muted: true,
      deletedAt: null,
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyViewer({ blockToken: 'tok' });
    expect(result.status).toBe('muted');
  });

  it('surfaces buzzBudget as null when the token carries no budget claim', async () => {
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({ scopes: VIEWER_READ, buzzBudget: undefined })
    );
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyViewer({ blockToken: 'tok' });
    expect(result.buzzBudget).toBeNull();
  });

  it('rejects a token missing user:read:self with FORBIDDEN (never reads the db)', async () => {
    // Default validClaims scopes are ['ai:write:budgeted'] — no viewer consent.
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyViewer({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockDbWriteUserFindUnique).not.toHaveBeenCalled();
  });

  it('rejects an invalid block token with UNAUTHORIZED (never reads the db)', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyViewer({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockDbWriteUserFindUnique).not.toHaveBeenCalled();
  });

  it('rejects an anon subject with UNAUTHORIZED (no viewer identity to read)', async () => {
    // Carries the scope so it reaches the self-bind step, which rejects anon.
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ, sub: 'anon' }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyViewer({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockDbWriteUserFindUnique).not.toHaveBeenCalled();
  });

  it('rejects when the App Blocks flag is disabled (kill-switch, no db read)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ }));
    mockIsAppBlocksEnabled.mockResolvedValue(false);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyViewer({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Apps are not enabled',
    });
    expect(mockDbWriteUserFindUnique).not.toHaveBeenCalled();
  });

  // REPLACES the old "rejects a non-author subject with FORBIDDEN (author gate)". The
  // author gate no longer runs here; a non-author holding the CONSENT scope is served,
  // which is the whole point of the change. The `user:read:self` requirement — asserted
  // by the sibling test below — is what keeps this narrow.
  it('SERVES a non-author subject whose token carries user:read:self', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ }));
    mockGetSessionUser.mockResolvedValue({ id: 42, isModerator: false, tier: 'free' });
    mockIsAppBlocksAuthorEnabled.mockResolvedValue(false);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyViewer({ blockToken: 'tok' });
    expect(result).toMatchObject({ id: 42 });
    expect(mockDbWriteUserFindUnique).toHaveBeenCalled();
  });

  it('rate-limits per blockInstanceId BEFORE the db read (TOO_MANY_REQUESTS)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ }));
    mockCheckBlockCatalogRateLimit.mockResolvedValue({ allowed: false });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyViewer({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    // The rate limit is checked on the SELF-BOUND blockInstanceId, before the db.
    expect(mockCheckBlockCatalogRateLimit).toHaveBeenCalledWith('bki_test');
    expect(mockDbWriteUserFindUnique).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND when the resolved viewer is deleted', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ }));
    mockDbWriteUserFindUnique.mockResolvedValue({
      id: 42,
      username: 'u',
      bannedAt: null,
      muted: false,
      deletedAt: new Date('2026-01-01T00:00:00Z'),
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyViewer({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('returns NOT_FOUND when the viewer row has vanished', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ }));
    mockDbWriteUserFindUnique.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyViewer({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('returns FORBIDDEN (banned) when the resolved viewer is banned', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: VIEWER_READ }));
    mockDbWriteUserFindUnique.mockResolvedValue({
      id: 42,
      username: 'u',
      bannedAt: new Date('2026-01-01T00:00:00Z'),
      muted: false,
      deletedAt: null,
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyViewer({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'banned',
    });
  });
});

describe('blocks.listMyWorkflows (G6 — persistent output queue read)', () => {
  it("returns the caller's own workflows, scoped to the TOKEN appBlockId + viewer", async () => {
    mockVerifyBlockToken.mockResolvedValue(
      validClaims({ appBlockId: 'apb_from_token', sub: 'user:42' })
    );
    mockListMyBlockWorkflows.mockResolvedValue({
      items: [{ workflowId: 'wf_2', status: 'succeeded', submittedAt: 'iso2', updatedAt: 'iso2' }],
      nextCursor: null,
    });

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.listMyWorkflows({ blockToken: 'tok', limit: 10 });

    expect(result.items.map((i) => i.workflowId)).toEqual(['wf_2']);
    // userId (from claims.sub) + appBlockId (from the token) are server-scoped —
    // a block can't read another user's or another app's queue.
    expect(mockListMyBlockWorkflows).toHaveBeenCalledWith({
      userId: 42,
      appBlockId: 'apb_from_token',
      limit: 10,
      cursor: undefined,
    });
  });

  it('threads a cursor through for keyset pagination', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ appBlockId: 'apb_1', sub: 'user:42' }));
    mockListMyBlockWorkflows.mockResolvedValue({ items: [], nextCursor: null });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.listMyWorkflows({ blockToken: 'tok', cursor: 'iso|wf_9' });
    expect(mockListMyBlockWorkflows.mock.calls[0][0].cursor).toBe('iso|wf_9');
  });

  it('rejects an invalid block token with UNAUTHORIZED and never reads the queue', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.listMyWorkflows({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockListMyBlockWorkflows).not.toHaveBeenCalled();
  });

  it('rejects a token missing ai:write:budgeted scope with FORBIDDEN', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: [] }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.listMyWorkflows({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockListMyBlockWorkflows).not.toHaveBeenCalled();
  });

  it('rejects anon subjects with UNAUTHORIZED', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ sub: 'anon' }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.listMyWorkflows({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockListMyBlockWorkflows).not.toHaveBeenCalled();
  });
});

// ---- Buzz self-read bridges (getMyBuzz{Transactions,Accounts} + -----------
// getMyDailyCompensation) — host-mediated, token-bound, buzz:read:self consent.
// A `buzz:read:self` claim is REQUIRED (as it now is on getMyBuzzBalance too).
// ---------------------------------------------------------------------------
const BUZZ_READ = ['buzz:read:self'];

describe('blocks.getMyBuzzTransactions', () => {
  it('returns the SELF-BOUND ledger with the hardened projection (details allowlist + externalTransactionId nulled)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BUZZ_READ }));
    happyUser();
    mockGetUserBuzzTransactions.mockResolvedValue({
      cursor: new Date('2026-06-30T00:00:00Z'),
      transactions: [
        {
          date: new Date('2026-07-01T00:00:00Z'),
          type: TransactionType.Purchase,
          fromAccountId: 0,
          toAccountId: 42,
          fromAccountType: 'yellow',
          toAccountType: 'yellow',
          amount: 100,
          description: 'buy',
          details: { entityId: 5, entityType: 'Model', stripePaymentIntentId: 'pi_secret' },
          externalTransactionId: 'pi_secret',
          toUser: { id: 42, username: 'me', status: 'active' },
          fromUser: undefined,
        },
      ],
    });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyBuzzTransactions({ blockToken: 'tok', accountType: 'yellow' });
    // Self-bound: accountId is always the token subject (42), never client input.
    expect(mockGetUserBuzzTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 42, accountType: 'yellow' })
    );
    const row = result.transactions[0];
    expect(row.type).toBe('Purchase');
    // Details allowlist drops the Stripe payment-intent ref.
    expect(row.details).not.toHaveProperty('stripePaymentIntentId');
    // Purchase row → externalTransactionId nulled (processor-reference leak class).
    expect(row.externalTransactionId).toBeNull();
    // Counterparty stripped to {id, username}.
    expect(row.toUser).toEqual({ id: 42, username: 'me' });
  });

  it('maps the TransactionType NAME to the enum for the service call', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BUZZ_READ }));
    happyUser();
    mockGetUserBuzzTransactions.mockResolvedValue({ cursor: null, transactions: [] });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await caller.getMyBuzzTransactions({ blockToken: 'tok', type: 'Tip', limit: 200 });
    expect(mockGetUserBuzzTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 42, type: TransactionType.Tip, limit: 200 })
    );
  });

  it('FORBIDDEN without the buzz:read:self scope (consent gate), before any read', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: ['models:read:self'] }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzTransactions({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockGetUserBuzzTransactions).not.toHaveBeenCalled();
  });

  it('UNAUTHORIZED for an invalid token / anon subject (never reads)', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    let caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzTransactions({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BUZZ_READ, sub: 'anon' }));
    caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzTransactions({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockGetUserBuzzTransactions).not.toHaveBeenCalled();
  });

  it('rate-limit trips → TOO_MANY_REQUESTS BEFORE the service call', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BUZZ_READ }));
    happyUser();
    mockCheckBlockCatalogRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 7 });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzTransactions({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(mockCheckBlockCatalogRateLimit).toHaveBeenCalledWith('bki_test');
    expect(mockGetUserBuzzTransactions).not.toHaveBeenCalled();
  });

  it('rejects a bad accountType at the input boundary (never reads)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BUZZ_READ }));
    happyUser();
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.getMyBuzzTransactions({ blockToken: 'tok', accountType: 'red' } as never)
    ).rejects.toBeDefined();
    expect(mockGetUserBuzzTransactions).not.toHaveBeenCalled();
  });
});

describe('blocks.getMyBuzzAccounts', () => {
  it('reads every exposed pool for the SELF-BOUND subject, projecting {accountType, balance}', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BUZZ_READ }));
    happyUser();
    mockGetUserBuzzAccount.mockResolvedValue([
      { id: 42, balance: 100, lifetimeBalance: null, accountType: 'yellow' },
      { id: 42, balance: 5, lifetimeBalance: null, accountType: 'cashSettled' },
    ]);
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyBuzzAccounts({ blockToken: 'tok' });
    expect(mockGetUserBuzzAccount).toHaveBeenCalledWith(expect.objectContaining({ accountId: 42 }));
    expect(result.accounts).toEqual([
      { accountType: 'yellow', balance: 100 },
      { accountType: 'cashSettled', balance: 5 },
    ]);
  });

  it('FORBIDDEN without buzz:read:self; UNAUTHORIZED for invalid token', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: ['models:read:self'] }));
    let caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzAccounts({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    mockVerifyBlockToken.mockResolvedValue(null);
    caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(caller.getMyBuzzAccounts({ blockToken: 'tok' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockGetUserBuzzAccount).not.toHaveBeenCalled();
  });
});

describe('blocks.getMyDailyCompensation', () => {
  it('reads the SELF-BOUND per-model compensation for the month of date', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BUZZ_READ }));
    happyUser();
    mockGetDailyCompensation.mockResolvedValue({ resources: [], hasPublishedResources: false });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.getMyDailyCompensation({
      blockToken: 'tok',
      date: new Date('2026-07-01'),
    });
    expect(result).toEqual({ resources: [], hasPublishedResources: false });
    expect(mockGetDailyCompensation).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 42, source: 'compensation' })
    );
  });

  it('rate-limit trips → TOO_MANY_REQUESTS before the ClickHouse-backed read', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: BUZZ_READ }));
    happyUser();
    mockCheckBlockCatalogRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 7 });
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.getMyDailyCompensation({ blockToken: 'tok', date: new Date('2026-07-01') })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(mockGetDailyCompensation).not.toHaveBeenCalled();
  });

  it('FORBIDDEN without buzz:read:self (consent gate)', async () => {
    mockVerifyBlockToken.mockResolvedValue(validClaims({ scopes: ['models:read:self'] }));
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    await expect(
      caller.getMyDailyCompensation({ blockToken: 'tok', date: new Date('2026-07-01') })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockGetDailyCompensation).not.toHaveBeenCalled();
  });
});

// W13 — updateUserSettings records an audit row with a static settings.update
// detail. Drives the real proc (via createCaller) with the default happy-path
// mocks and asserts the emitted detail.
describe('blocks.updateUserSettings — W13 action detail', () => {
  it('emits a settings.update detail after persisting the viewer settings', async () => {
    vi.mocked(recordScopeInvocation).mockClear();
    mockVerifyBlockToken.mockResolvedValue(validClaims());

    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const result = await caller.updateUserSettings({ blockToken: 'tok', settings: {} });
    expect(result).toEqual({ ok: true });
    expect(BlockRegistry.upsertUserSettings).toHaveBeenCalled();

    await vi.waitFor(() => expect(vi.mocked(recordScopeInvocation)).toHaveBeenCalled());
    // The audit row must NOT assert `block:settings:write` — that scope was
    // decorative/unenforced (never checked here) and has been removed. The row
    // labels the action itself (matching `endpoint`) instead of lying about a
    // token scope that was never verified.
    const auditArg = vi.mocked(recordScopeInvocation).mock.calls[0][0];
    expect(auditArg).toMatchObject({
      scope: 'user-settings:write',
      endpoint: 'user-settings:write',
      detail: { action: 'settings.update', outcome: 'ok' },
    });
    expect(auditArg.scope).not.toBe('block:settings:write');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks customComfy bridge (v1) — the SECURITY-CRITICAL post-paid path.
// Covers every seam of plan §7 exercised at the ROUTER boundary: the page-only
// guard, the entitlement gate over the recipe's pinned civitai versions, the
// prompt audit on the new branch, and the §5.3 timeout-cap BUDGET BELT (static
// maxBuzz<=buzzBudget gate, reserve-the-CEILING on both caps, refund-on-throw,
// terminal settle). The settle refund arithmetic itself is unit-tested in
// custom-comfy-settle.service.test.ts; here we assert the router CALLS it with
// the correct server-derived args.
// ─────────────────────────────────────────────────────────────────────────────
describe('customComfy bridge (submit/estimate/settle)', () => {
  // The pinned 360Redmond LoRA versions the entitlement gate resolves (one per
  // DiT engine of public model 118025 — see the recipe registry).
  const CC_LORA_VERSION_IDS = [2702227, 2702222, 2702214];

  // A PAGE token (ctx.entityType==='none') — customComfy recipes are page-only.
  function ccPageClaims(over: Record<string, unknown> = {}) {
    return validClaims({
      ctx: { entityType: 'none', slotId: 'page' },
      appBlockId: 'apb_test',
      // Comfortably above every per-engine ceiling.
      buzzBudget: 500,
      ...over,
    });
  }

  function ccBody(over: Record<string, unknown> = {}) {
    return {
      kind: 'customComfy' as const,
      recipe: 'seamless-pano-360',
      params: { prompt: 'a sunset over mountains', engine: 'zimage-turbo' },
      ...over,
    };
  }

  // Resolve every pinned LoRA version as a published, generatable resource so the
  // entitlement belt passes on the happy path. Tests override the canGenerate map.
  function happyCcResources() {
    happyUser(); // moderator subject for the developer gate + getBlockSessionUser
    mockDbRead.modelVersion.findUnique.mockImplementation(
      async (args: { where: { id: number } }) => ({
        id: args.where.id,
        baseModel: 'Flux.1 D',
        modelId: 118025,
        status: 'Published',
        availability: 'Public',
        usageControl: 'Allow',
        meta: {},
        generationCoverage: { covered: true },
        model: { id: 118025, type: 'LORA', userId: 999 },
      })
    );
    mockResolveCanGenerateForVersions.mockResolvedValue(
      new Map(CC_LORA_VERSION_IDS.map((id) => [id, { canGenerate: true }]))
    );
  }

  function happySubmit() {
    mockSubmitWorkflow.mockResolvedValue({
      id: 'wf_cc_1',
      status: 'processing',
      steps: [{ $type: 'customComfy', output: { blobs: [] } }],
      cost: { total: 0 },
    });
  }

  const caller = () => blocksRouter.createCaller(fakeCtx() as never);

  describe('estimateWorkflow', () => {
    it('returns the recipe per-engine DISPLAY estimate WITHOUT an orchestrator whatIf', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyUser();
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot).toMatchObject({
        workflowId: 'wf_estimate',
        status: 'pending',
        cost: { total: 20 }, // zimage-turbo display estimate
      });
      // No real orchestrator round-trip on a customComfy estimate.
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    // The submit already refuses a disallowed recipe pick; the estimate priced it.
    // Kills: an estimate that never resolves the currencies (red before this change).
    it('a yellow pick on an SFW app is BAD_REQUEST on the estimate, like the submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        ccPageClaims({ domain: 'green', maxBrowsingLevel: SFW_CEILING })
      );
      happyUser();
      await expect(
        caller().estimateWorkflow({
          blockToken: 'tok',
          body: ccBody({
            params: {
              prompt: 'a sunset over mountains',
              engine: 'zimage-turbo',
              accountType: 'yellow',
            },
          }),
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: "buzz account 'yellow' is not spendable for this app's content rating",
      });
    });

    // An invariant guard: an allowed pick still gets the display estimate.
    it('an allowed pick (yellow on a mature app) still estimates', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        ccPageClaims({ domain: 'red', maxBrowsingLevel: ALL_CEILING })
      );
      happyUser();
      const result = await caller().estimateWorkflow({
        blockToken: 'tok',
        body: ccBody({
          params: {
            prompt: 'a sunset over mountains',
            engine: 'zimage-turbo',
            accountType: 'yellow',
          },
        }),
      });
      expect(result.snapshot).toMatchObject({ status: 'pending', cost: { total: 20 } });
    });

    it('REJECTS a model token (customComfy is page-only)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims()); // model token (ctx.modelId)
      happyUser();
      await expect(
        caller().estimateWorkflow({ blockToken: 'tok', body: ccBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  describe('submitWorkflow — recipe runner', () => {
    const RUNNER_CLIENT = 'rcl_test';
    const RUN = 'run_t1';
    const LEDGER_MIGRATION =
      'packages/civitai-db-schema/prisma/migrations/20271204120000_recipe_runner_ledger/migration.sql';
    const RESERVATION_MIGRATION =
      'packages/civitai-db-schema/prisma/migrations/20271205120000_recipe_runner_reservation/migration.sql';

    function runnerClaims(over: Record<string, unknown> = {}) {
      return ccPageClaims({
        blockInstanceId: `rbi_${RUNNER_CLIENT}`,
        mintOrigin: 'runner',
        runId: RUN,
        authorizationId: 'rra_t',
        runKey: RUN,
        jti: 'jti_runner',
        ...over,
      });
    }

    async function authorizedHashes() {
      const { runnerBindingHashes } = await import('~/server/services/blocks/runner-binding');
      const { buildCustomComfyWorkflowInput } = await import(
        '~/server/services/blocks/workflow.service'
      );
      const { getRecipe } = await import('~/server/services/blocks/recipes');
      const recipe = getRecipe('seamless-pano-360')!;
      const body = ccBody();
      const r = runnerBindingHashes(body as never, [], {
        ceiling: recipe.budgetFor(recipe.paramSchema.parse(body.params)).maxBuzz,
        resources: buildCustomComfyWorkflowInput(recipe, body.params, {}).resources,
      });
      if (!r.ok) throw new Error(r.refusal);
      return r.hashes;
    }

    async function attemptRows() {
      return (
        await runnerPg.current!.query<{
          state: string;
          workflow_id: string | null;
          reserved_amount: number;
        }>(
          `SELECT state, workflow_id, reserved_amount FROM runner_run_attempts ORDER BY attempt_no`
        )
      ).rows;
    }

    beforeEach(async () => {
      const { PGlite } = await import('@electric-sql/pglite');
      const { readFileSync } = await import('node:fs');
      runnerPg.current = new PGlite();
      runnerFlag.offlineGrant = true;
      await runnerPg.current.exec(`
        CREATE TABLE "User" (id int PRIMARY KEY);
        CREATE TABLE "OauthClient" (id text PRIMARY KEY, "userId" int, "isConfidential" boolean,
          "skipConsent" boolean, grants text[], "accessMode" text);
        CREATE TABLE app_blocks (id text PRIMARY KEY, app_id text, block_id text, status text);
        CREATE TABLE "OauthConsent" (id serial PRIMARY KEY, "userId" int, "clientId" text,
          "offlineGrantedAt" timestamp(3));
        INSERT INTO "User" VALUES (42);
        INSERT INTO "OauthClient" VALUES ('${RUNNER_CLIENT}', -1, true, false, '{authorization_code}', 'open');
        INSERT INTO app_blocks VALUES ('apb_test', 'app_test', 'blk_test', 'approved');
      `);
      await runnerPg.current.exec(readFileSync(LEDGER_MIGRATION, 'utf8'));
      await runnerPg.current.exec(readFileSync(RESERVATION_MIGRATION, 'utf8'));
      const h = await authorizedHashes();
      await runnerPg.current.query(
        `INSERT INTO runner_client_bindings (runner_client_id, app_block_id, created_by_user_id)
           VALUES ($1, 'apb_test', 1)`,
        [RUNNER_CLIENT]
      );
      await runnerPg.current.query(
        `INSERT INTO "OauthConsent" ("userId", "clientId", "offlineGrantedAt", "offlineBuzzLimit", "offlineBuzzPeriod")
           VALUES (42, $1, now() - interval '2 days', 1000, 'week')`,
        [RUNNER_CLIENT]
      );
      await runnerPg.current.query(
        `INSERT INTO runner_run_authorizations (id, user_id, runner_client_id, kind, run_id,
           recipe_version_hash, params_hash, max_amount_per_run, created_at, expires_at)
         VALUES ('rra_t', 42, $1, 'single', $2, $3, $4, 200, now() - interval '1 hour', now() + interval '1 hour')`,
        [RUNNER_CLIENT, RUN, h.recipeVersionHash, h.paramsHash]
      );
      dbMock.dbWrite.appBlock.findUnique.mockResolvedValue({
        status: 'approved',
        approvedScopes: ['ai:write:budgeted'],
        app: { userId: 7, user: { bannedAt: null } },
        appListing: null,
      } as never);
    });
    afterEach(async () => {
      await runnerPg.current?.close();
      runnerPg.current = null;
    });

    const submit = (over: Record<string, unknown> = {}) =>
      caller().submitWorkflow({ blockToken: 'tok', body: ccBody(), idempotencyKey: RUN, ...over });

    it('submits once, with tips forced to zero, and records the attempt as submitted', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      happySubmit();
      const result = await submit();
      expect(result.snapshot.workflowId).toBe('wf_cc_1');
      expect(result).toMatchObject({ runner: { state: 'submitted' } });
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      expect(mockSubmitWorkflow.mock.calls[0][0].body.tips).toEqual({ civitai: 0, creators: 0 });
      expect(await attemptRows()).toEqual([
        { state: 'submitted', workflow_id: 'wf_cc_1', reserved_amount: 90 },
      ]);
    });

    it('an ambiguous failure holds the attempt as unknown and refunds no leg', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      mockSubmitWorkflow.mockRejectedValue(new Error('socket hang up'));
      const result = await submit();
      expect(result).toMatchObject({
        snapshot: { error: 'runner submit temporarily unavailable' },
        runner: { state: 'unknown' },
      });
      expect(JSON.stringify(result)).not.toContain('socket hang up');
      expect((await attemptRows()).map((r) => r.state)).toEqual(['unknown']);
      expect(mockSysRedis.decrBy).not.toHaveBeenCalled();
      expect(mockRefundAppSpend).not.toHaveBeenCalled();
    });

    it('a refusal after the reserve refunds the attempt and every leg', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      happySubmit();
      mockReserveAppSpend.mockResolvedValueOnce({ allowed: false, reason: 'cap' });
      const result = await submit();
      expect(result).toMatchObject({
        snapshot: { status: 'failed' },
        runner: { state: 'refunded' },
      });
      expect((await attemptRows()).map((r) => r.state)).toEqual(['refunded']);
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('an attempt another writer moved first is never sent, and its legs are left to that writer', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      happySubmit();
      // The per-app reserve runs after the ledger reserve: stand in for the sweeper there.
      mockReserveAppSpend.mockImplementationOnce(async () => {
        await runnerPg.current!.exec(`UPDATE runner_run_attempts SET state = 'refunded'`);
        return { allowed: true, dailyKey: 'system:blocks:app-spend-cap:apb_test:day' };
      });
      const result = await submit();
      expect(result).toMatchObject({
        snapshot: { status: 'failed' },
        runner: { state: 'refunded' },
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockSysRedis.decrBy).not.toHaveBeenCalled();
      expect(mockRefundAppSpend).not.toHaveBeenCalled();
    });

    it('records the reserved legs on the attempt and writes no settle record', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      happySubmit();
      await submit();
      const { rows } = await runnerPg.current!.query<{ reservation: Record<string, unknown> }>(
        `SELECT reservation FROM runner_run_attempts`
      );
      expect(rows).toEqual([
        {
          reservation: {
            buzzCapKey: expect.stringContaining('42'),
            consentBudgetKey: null,
            appSpendKey: expect.any(String),
            amount: 90,
          },
        },
      ]);
      // A poll or cancel by another of the user's tokens must find nothing to settle.
      expect(mockPersistCustomComfySettle).not.toHaveBeenCalled();
    });

    it('reserves no dev-session leg for a runner, even with an active dev tunnel', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      happyCcResources();
      happySubmit();
      expect(await submit()).toMatchObject({ runner: { state: 'submitted' } });
      expect(mockReserveDevSessionBuzz).not.toHaveBeenCalled();
    });

    it('refuses a token minted before the user disconnected the runner client', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      mockRedis.get.mockImplementation((async (key: string) =>
        key === `blocks:runner-revoked:42:${RUNNER_CLIENT}` ? '1' : null) as never);
      try {
        await expect(submit()).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'runner submit refused: revoked',
        });
      } finally {
        mockRedis.get.mockImplementation((async () => null) as never);
      }
      expect(await attemptRows()).toEqual([]);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('a new run submits under its own externalId, never the previous run’s', async () => {
      await runnerPg.current!.exec(`
        INSERT INTO runner_run_authorizations (id, user_id, runner_client_id, kind, run_id,
            recipe_version_hash, params_hash, max_amount_per_run, created_at, expires_at)
          SELECT 'rra_t2', user_id, runner_client_id, kind, 'run_t2', recipe_version_hash,
            params_hash, max_amount_per_run, created_at, expires_at
          FROM runner_run_authorizations WHERE id = 'rra_t'`);
      happyCcResources();
      happySubmit();
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      await submit();
      mockVerifyBlockToken.mockResolvedValue(
        runnerClaims({ runId: 'run_t2', runKey: 'run_t2', authorizationId: 'rra_t2', jti: 'jti_2' })
      );
      await submit({ idempotencyKey: 'run_t2' });
      const [first, second] = mockSubmitWorkflow.mock.calls.map((c) => c[0].body.externalId);
      expect(first).toContain(RUN);
      expect(second).toContain('run_t2');
      expect(second).not.toBe(first);
    });

    it('admits a token minted after the disconnect, once the user reconnected', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims({ iat: 2000 }));
      mockRedis.get.mockImplementation((async (key: string) =>
        key === `blocks:runner-revoked:42:${RUNNER_CLIENT}` ? '1999' : null) as never);
      happyCcResources();
      happySubmit();
      try {
        expect(await submit()).toMatchObject({ runner: { state: 'submitted' } });
      } finally {
        mockRedis.get.mockImplementation((async () => null) as never);
      }
    });

    it('fails closed when the revocation marker cannot be read', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      mockRedis.get.mockImplementation((async (key: string) => {
        if (key.startsWith('blocks:runner-revoked:')) throw new Error('redis down');
        return null;
      }) as never);
      try {
        await expect(submit()).rejects.toThrow('redis down');
      } finally {
        mockRedis.get.mockImplementation((async () => null) as never);
      }
      expect(await attemptRows()).toEqual([]);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('adopts an attempt the sweeper moved to unknown while its submit was in flight', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      mockSubmitWorkflow.mockImplementation((async () => {
        await runnerPg.current!.exec(`UPDATE runner_run_attempts SET state = 'unknown'`);
        return {
          id: 'wf_cc_1',
          status: 'processing',
          steps: [{ $type: 'customComfy', output: { blobs: [] } }],
          cost: { total: 0 },
        };
      }) as never);
      expect(await submit()).toMatchObject({ runner: { state: 'submitted' } });
      expect(await attemptRows()).toEqual([
        { state: 'submitted', workflow_id: 'wf_cc_1', reserved_amount: 90 },
      ]);
    });

    it('a lost response to the submitting move sends nothing and refunds no leg', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      happySubmit();
      // The write commits; only its answer is lost.
      const pg = runnerPg.current!;
      const query = pg.query.bind(pg);
      pg.query = (async (sql: string, params?: unknown[]) => {
        const result = await query(sql, params);
        if (/SET state = \$1/.test(sql) && params?.[0] === 'submitting') {
          throw new Error('connection reset');
        }
        return result;
      }) as typeof pg.query;
      const result = await submit();
      expect(result).toMatchObject({
        snapshot: { status: 'failed' },
        runner: { state: 'submitting' },
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockSysRedis.decrBy).not.toHaveBeenCalled();
      expect(mockRefundAppSpend).not.toHaveBeenCalled();
    });

    it('inline arm: a filled slot passes the binding, a changed fixed input does not', async () => {
      const { blockWorkflowBodySchema } = await import('~/server/schema/blocks/workflow.schema');
      const { runnerBindingHashes } = await import('~/server/services/blocks/runner-binding');
      const body = (text: string, width = 512) => ({
        kind: 'customComfy' as const,
        mode: 'inline' as const,
        workflow: {
          '1': {
            class_type: 'EmptyLatentImage',
            inputs: { width, height: 512, batch_size: 1 },
          },
          '2': { class_type: 'CLIPTextEncode', inputs: { text, clip: ['1', 1] } },
        },
        resources: [],
        maxBuzz: 60,
      });
      const slots = [{ path: '/workflow/2/inputs/text', type: 'text' as const }];
      const authorized = runnerBindingHashes(
        blockWorkflowBodySchema.parse(body('a serene lake')) as never,
        slots,
        { ceiling: 60, resources: [] }
      );
      if (!authorized.ok) throw new Error(authorized.refusal);
      await runnerPg.current!.query(
        `UPDATE runner_run_authorizations SET recipe_version_hash = $1, params_hash = $2`,
        [authorized.hashes.recipeVersionHash, authorized.hashes.paramsHash]
      );
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyUser();
      mockGetResourceData.mockImplementation(async (ids: number[]) =>
        ids.map((id) => ({ id, name: 'a resource', canGenerate: true, availability: 'Public' }))
      );
      mockGetHighestTierSubscription.mockResolvedValue(null);
      happySubmit();
      await expect(
        submit({ body: body('a quiet harbour', 640), runnerSlots: slots })
      ).rejects.toMatchObject({ message: 'runner submit refused: binding' });
      const result = await submit({ body: body('a quiet harbour'), runnerSlots: slots });
      expect(result).toMatchObject({ runner: { state: 'submitted' } });
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    });

    it('a definite orchestrator refusal refunds the attempt and the Redis legs', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      const refused = new TRPCError({ code: 'BAD_REQUEST', message: 'invalid workflow' });
      annotateOrchestratorSubmitFailure(refused, { attempt: 1, status: 400 });
      mockSubmitWorkflow.mockRejectedValue(refused);
      const result = await submit();
      expect(result).toMatchObject({ runner: { state: 'refunded' } });
      expect((await attemptRows()).map((r) => r.state)).toEqual(['refunded']);
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
    });

    it('after a refund the run retries as a new attempt with a freshly minted token, not the spent one', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      const refused = new TRPCError({ code: 'BAD_REQUEST', message: 'invalid workflow' });
      annotateOrchestratorSubmitFailure(refused, { attempt: 1, status: 400 });
      mockSubmitWorkflow.mockRejectedValueOnce(refused);
      expect(await submit()).toMatchObject({ runner: { state: 'refunded' } });
      // The same token again: its jti was spent.
      mockRedis.set.mockResolvedValueOnce(null as never);
      await expect(submit()).rejects.toMatchObject({ message: 'runner submit refused: replay' });
      mockVerifyBlockToken.mockResolvedValue(runnerClaims({ jti: 'jti_runner_retry' }));
      happyCcResources();
      happySubmit();
      expect(await submit()).toMatchObject({ runner: { state: 'submitted' } });
      expect((await attemptRows()).map((r) => r.state)).toEqual(['refunded', 'submitted']);
    });

    it('a request that does not match its authorization is refused before any spend, without using the token', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      happySubmit();
      mockRedis.set.mockClear();
      await expect(
        submit({ body: ccBody({ params: { prompt: 'something else', engine: 'zimage-turbo' } }) })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'runner submit refused: binding' });
      expect(mockLogToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'runner-submit',
          payload: expect.objectContaining({
            reason: 'runner_binding_mismatch',
            detail: 'mismatch',
            runId: RUN,
            authorizationId: 'rra_t',
            recipeVersionHash: expect.stringMatching(/^[0-9a-f]{64}$/),
            paramsHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        })
      );
      expect(await attemptRows()).toEqual([]);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockRedis.set).not.toHaveBeenCalledWith(
        expect.stringContaining('runner-submit-jti'),
        expect.anything(),
        expect.anything()
      );
    });

    it('refuses a replayed token', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      happySubmit();
      mockRedis.set.mockResolvedValueOnce(null as never);
      await expect(submit()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'runner submit refused: replay',
      });
      expect(await attemptRows()).toEqual([]);
    });

    it('refuses an idempotency key other than the run', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      await expect(submit({ idempotencyKey: 'other' })).rejects.toMatchObject({
        message: 'runner submit refused: idempotency',
      });
    });

    it('refuses when the app block lost its spend scope, or its publisher is banned', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      dbMock.dbWrite.appBlock.findUnique.mockResolvedValueOnce({
        status: 'approved',
        approvedScopes: ['user:read:self'],
        app: { userId: 7, user: { bannedAt: null } },
        appListing: null,
      } as never);
      await expect(submit()).rejects.toMatchObject({
        message: 'runner submit refused: approved_scopes',
      });
      dbMock.dbWrite.appBlock.findUnique.mockResolvedValueOnce({
        status: 'approved',
        approvedScopes: ['ai:write:budgeted'],
        app: { userId: 7, user: { bannedAt: new Date() } },
        appListing: null,
      } as never);
      await expect(submit()).rejects.toMatchObject({
        message: 'runner submit refused: publisher_banned',
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('refuses while the offline-grant flag is off', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      runnerFlag.offlineGrant = false;
      await expect(submit()).rejects.toMatchObject({
        message: 'runner submit refused: offline_flag',
      });
    });

    it('a second submit for a run that already has a live attempt is refused by the ledger', async () => {
      mockVerifyBlockToken.mockResolvedValue(runnerClaims());
      happyCcResources();
      happySubmit();
      await submit();
      mockVerifyBlockToken.mockResolvedValue(runnerClaims({ jti: 'jti_runner_2' }));
      happyCcResources();
      await expect(submit()).rejects.toMatchObject({
        message: 'runner submit refused: run_live',
      });
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    });
  });

  describe('submitWorkflow — budget belt', () => {
    it('happy path: reserves the CEILING on BOTH caps, submits the timeout step, persists the settle record', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot.workflowId).toBe('wf_cc_1');
      // (2) per-user daily cap reserved the per-engine CEILING (zimage default =
      // 90), not the 0 estimate.
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      // (3) per-app aggregate cap reserved the CEILING.
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 90);
      // The submitted step's timeout matches the reserved ceiling (90s → 00:01:30).
      expect(mockSubmitWorkflow.mock.calls[0][0].body.steps[0].timeout).toBe('00:01:30');
      // settle record persisted with BOTH reservation keys + the ceiling, plus the
      // per-engine observability fields (engine/recipe/submittedAt — never affect spend).
      expect(mockPersistCustomComfySettle).toHaveBeenCalledWith({
        workflowId: 'wf_cc_1',
        buzzCapKey: expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        // NULL: this viewer set no per-app consent budget, so no second reservation
        // was taken and the settle has nothing extra to unwind.
        consentBudgetKey: null,
        appSpendKey: 'system:blocks:app-spend-cap:apb_test:day',
        ceiling: 90,
        engine: 'zimage-turbo', // ccBody default engine (== recipe default)
        recipe: 'seamless-pano-360',
        submittedAt: expect.any(Number),
      });
    });

    it('IDEMPOTENCY (audit 🔴-1): a same-key retry REPLAYS the cached snapshot — NO 2nd reserve/submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      const first = await caller().submitWorkflow({
        blockToken: 'tok',
        body: ccBody(),
        idempotencyKey: 'cc-key',
      });
      expect(first.snapshot.workflowId).toBe('wf_cc_1');
      happyCcResources();
      const second = await caller().submitWorkflow({
        blockToken: 'tok',
        body: ccBody(),
        idempotencyKey: 'cc-key',
      });
      expect(second.snapshot.workflowId).toBe('wf_cc_1');
      // customComfy has NO whatIf — exactly ONE orchestrator submit + ONE reservation
      // across both calls (the 2nd replayed the cached snapshot before reserving).
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      expect(mockReserveAppSpend).toHaveBeenCalledTimes(1);
      expect(mockFinalizeGen).toHaveBeenCalledTimes(1);
      // The (single) real submit carried the namespaced externalId (2nd defense layer).
      expect(mockSubmitWorkflow.mock.calls[0][0].body.externalId).toBe('blk08apb_testcc-key');
    });

    it('🔴 a client key whose composed externalId the ORCHESTRATOR would reject FAILS CLOSED (no reserve, no submit)', async () => {
      // composeBlockExternalId throws BEFORE any cap reservation, so a violation can
      // never be silently truncated into a BROKEN (userId, externalId) dedupe — and
      // no money moves. The orchestrator validates `^[A-Za-z0-9_-]+$` behind
      // [ApiController]: an out-of-charset id is a hard 400, not a truncation.
      // (The txt2img branch composes at the same point; this covers the customComfy
      // branch's own call site, which had no coverage.)
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ appBlockId: 'apb:bad' }));
      happyCcResources();
      happySubmit();
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: ccBody(), idempotencyKey: 'cc-key' })
      ).rejects.toThrow(/characters the orchestrator/);
      expect(mockClaimGen).not.toHaveBeenCalled();
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('an appBlockId too long to length-encode also FAILS CLOSED', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ appBlockId: 'a'.repeat(100) }));
      happyCcResources();
      happySubmit();
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: ccBody(), idempotencyKey: 'cc-key' })
      ).rejects.toThrow(/outside 1\.\.99/);
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('holds the output to PG-13 when a pinned file is on a base model that restricts mature generation', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ maxBrowsingLevel: 31 }));
      happyCcResources();
      happySubmit();
      dbMock.dbRead.modelVersion.findMany.mockImplementation((async (args: {
        where: { id: { in: number[] } };
      }) =>
        args.where.id.in.map((id) => ({
          id,
          status: 'Published',
          availability: 'Public',
          model: { userId: 1 },
          baseModel: 'SDXL Turbo',
        }))) as never);
      await caller().submitWorkflow({
        blockToken: 'tok',
        body: ccBody(),
        idempotencyKey: 'cc-key',
      });
      expect(mockSubmitWorkflow.mock.calls[0][0].body).toMatchObject({
        nsfwLevel: 'pg13',
        allowMatureContent: false,
      });
    });

    // The check runs as the viewer (`user:42`): version rows are Private, owned by `ownerId`.
    it.each([
      ['refuses', 43],
      ['allows', 42],
    ])('%s a pinned file on a Private version owned by user %d', async (verdict, ownerId) => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      dbMock.dbRead.modelVersion.findMany.mockImplementation((async (args: {
        where: { id: { in: number[] } };
      }) =>
        args.where.id.in.map((id) => ({
          id,
          status: 'Published',
          availability: 'Private',
          model: { userId: ownerId },
          baseModel: 'ZImageTurbo',
        }))) as never);
      const run = caller().submitWorkflow({
        blockToken: 'tok',
        body: ccBody(),
        idempotencyKey: 'cc-key',
      });
      if (verdict === 'refuses') {
        await expect(run).rejects.toThrow(/is not available for generation/);
        expect(mockReserveAppSpend).not.toHaveBeenCalled();
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      } else {
        await run;
        expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      }
    });

    it('refuses a pinned file on a base model no app may use, before any spend', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      dbMock.dbRead.modelVersion.findMany.mockImplementation((async (args: {
        where: { id: { in: number[] } };
      }) =>
        args.where.id.in.map((id) => ({
          id,
          status: 'Published',
          availability: 'Public',
          model: { userId: 1 },
          baseModel: 'Flux.2 Klein 9B',
        }))) as never);
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: ccBody(), idempotencyKey: 'cc-key' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('IDEMPOTENCY (audit 🔴-1): a concurrent claim in-progress → 409 CONFLICT, NO reserve, NO submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      mockClaimGen.mockResolvedValue({ state: 'in_progress' });
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: ccBody(), idempotencyKey: 'cc-key' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('tags reflect the recipe id + customComfy (never txt2img), preserving app-block provenance', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      const body = mockSubmitWorkflow.mock.calls[0][0].body;
      expect(body.tags).toContain('customComfy');
      expect(body.tags).toContain('seamless-pano-360');
      expect(body.tags).toContain('app-block');
      expect(body.tags).toContain('app-block:app_test'); // appBlockTag(appId) — subqueue read
      expect(body.tags).not.toContain('txt2img');
    });

    it('STATIC gate: recipe ceiling > buzzBudget → failed snapshot, NO reserve, NO submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ buzzBudget: 50 })); // zimage 90 > 50
      happyCcResources();
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot).toMatchObject({ workflowId: 'failed', status: 'failed' });
      expect(result.snapshot.error).toMatch(/ceiling 90 exceeds budget 50/);
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled(); // never reserved
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('daily-cap breach → failed snapshot + refund of the reserved CEILING, NO submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      mockSysRedis.incrBy.mockResolvedValue(60000); // reservation pushes over 50k cap
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot).toMatchObject({ workflowId: 'failed', status: 'failed' });
      expect(result.snapshot.error).toMatch(/daily Buzz cap/);
      // refunded the reserved ceiling (zimage 90) on the pinned key.
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      expect(mockReserveAppSpend).not.toHaveBeenCalled(); // never reached the app cap
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('app-cap breach → failed snapshot + refund of the per-user CEILING reservation, NO submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      mockReserveAppSpend.mockResolvedValue({
        allowed: false,
        reason: 'daily',
        dailyTotal: 9_999_999,
        velocityCount: 1,
      });
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot).toMatchObject({ workflowId: 'failed', status: 'failed' });
      expect(result.snapshot.error).toMatch(/app daily spend cap/);
      // per-user daily reservation (zimage 90) rolled back.
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('refund-on-throw: a failing orchestrator submit refunds the CEILING on BOTH keys and re-throws', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      mockSubmitWorkflow.mockRejectedValue(new Error('orchestrator down'));
      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ccBody() })).rejects.toThrow(
        /orchestrator down/
      );
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      expect(mockRefundAppSpend).toHaveBeenCalledWith(
        'system:blocks:app-spend-cap:apb_test:day',
        90
      );
      // never persisted a settle record for a submit that threw.
      expect(mockPersistCustomComfySettle).not.toHaveBeenCalled();
    });
  });

  // ── Durable audit + attribution (dogfood follow-up). Before this fix a
  // successful customComfy generation billed real Buzz but wrote NO
  // block_scope_invocations row (per-user activity trail) and NO
  // block_spend_attribution row (the spend attribution's money basis) — the branch early-returned
  // before both writes. Parity with the txt2img path.
  describe('submitWorkflow — durable audit + attribution', () => {
    it('writes a block_scope_invocations row mirroring txt2img (scope + workflow:submit endpoint + ok detail)', async () => {
      vi.mocked(recordScopeInvocation).mockClear();
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      await vi.waitFor(() => expect(vi.mocked(recordScopeInvocation)).toHaveBeenCalled());
      expect(vi.mocked(recordScopeInvocation).mock.calls[0][0]).toMatchObject({
        userId: 42, // from claims.sub
        appBlockId: 'apb_test',
        blockInstanceId: 'bki_test',
        scope: 'ai:write:budgeted',
        // BOUNDED template — the workflow id must NOT be in the aggregation key.
        endpoint: 'workflow:submit',
        statusCode: 200,
        // …it rides in `detail` instead, so the Activity panel keeps its Detail cell.
        detail: { action: 'workflow.submit', outcome: 'ok', workflowId: 'wf_cc_1' },
        dev: false, // non-dev page token
      });
    });

    // 🔴 Cardinality: `block_scope_invocations.endpoint` is the GROUP BY key of
    // the `topEndpoints` rollup. It used to be `workflow:submit:<workflowId>`,
    // so every row was its own bucket and the rollup was pure noise (measured:
    // all five "top endpoints" for two production apps were count-1 workflow
    // ids). Two DIFFERENT submits must now collapse to ONE endpoint value while
    // keeping their distinct ids in `detail`.
    it('two different workflows AGGREGATE to one endpoint value, ids kept in detail', async () => {
      vi.mocked(recordScopeInvocation).mockClear();
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());

      happyCcResources();
      mockSubmitWorkflow.mockResolvedValue({
        id: 'wf_aaa',
        status: 'processing',
        steps: [{ $type: 'customComfy', output: { blobs: [] } }],
        cost: { total: 0 },
      });
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });

      happyCcResources();
      mockSubmitWorkflow.mockResolvedValue({
        id: 'wf_bbb',
        status: 'processing',
        steps: [{ $type: 'customComfy', output: { blobs: [] } }],
        cost: { total: 0 },
      });
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });

      await vi.waitFor(() =>
        expect(vi.mocked(recordScopeInvocation).mock.calls.length).toBeGreaterThanOrEqual(2)
      );
      const calls = vi.mocked(recordScopeInvocation).mock.calls.map((c) => c[0]);
      // ONE bucket…
      expect(new Set(calls.map((c) => c.endpoint))).toEqual(new Set(['workflow:submit']));
      // …two distinct per-row payloads.
      expect(calls.map((c) => (c.detail as { workflowId?: string } | null)?.workflowId)).toEqual([
        'wf_aaa',
        'wf_bbb',
      ]);
    });

    it('a submit with NO workflow id still writes the SAME endpoint (no `:pending` variant)', async () => {
      vi.mocked(recordScopeInvocation).mockClear();
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'processing',
        steps: [{ $type: 'customComfy', output: { blobs: [] } }],
        cost: { total: 0 },
      });
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      await vi.waitFor(() => expect(vi.mocked(recordScopeInvocation)).toHaveBeenCalled());
      const call = vi.mocked(recordScopeInvocation).mock.calls[0][0];
      expect(call.endpoint).toBe('workflow:submit');
      // No id to carry → the key is OMITTED rather than written as 'pending'.
      expect((call.detail as { workflowId?: string } | null)?.workflowId).toBeUndefined();
    });

    it('routes the dev/ephemeral synthetic-app case via dev:true (service writes appBlockId:null + synthetic_app_id)', async () => {
      // A dev token carries a SYNTHETIC non-FK appBlockId (a pre-approval app has
      // no AppBlock row). The router passes `dev:true` + the synthetic id so
      // recordScopeInvocation's FK-fallback persists the row with synthetic_app_id.
      vi.mocked(recordScopeInvocation).mockClear();
      mockVerifyBlockToken.mockResolvedValue(
        ccPageClaims({ dev: true, appBlockId: 'ephemeral-my-recipe' })
      );
      happyCcResources();
      happySubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      await vi.waitFor(() => expect(vi.mocked(recordScopeInvocation)).toHaveBeenCalled());
      expect(vi.mocked(recordScopeInvocation).mock.calls[0][0]).toMatchObject({
        appBlockId: 'ephemeral-my-recipe',
        scope: 'ai:write:budgeted',
        dev: true,
      });
    });

    it('writes a block_spend_attribution TRACK-row with SERVER-DERIVED args (free-floor buzzType, null modelId + sharedContentKey)', async () => {
      mockRecordSpendAttribution.mockClear();
      mockVerifyBlockToken.mockResolvedValue(
        ccPageClaims({
          appId: 'app_from_token',
          appBlockId: 'apb_from_token',
          blockInstanceId: 'bki_from_token',
        })
      );
      happyCcResources();
      happySubmit(); // no transactions surfaced → conservative free floor (blue)
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      await vi.waitFor(() => expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1));
      expect(mockRecordSpendAttribution.mock.calls[0][0]).toMatchObject({
        userId: 42,
        appId: 'app_from_token',
        appBlockId: 'apb_from_token',
        blockInstanceId: 'bki_from_token',
        workflowId: 'wf_cc_1',
        buzzType: 'blue', // free-first floor when no paid debit is surfaced → 0 payout
        modelId: null, // recipe-based, no single user-picked model
        sharedContentKey: null, // customComfy body has no sharedContentKey field
        // The app-facing key for this kind, carrying WHICH registered recipe
        // ran. The coarse key (before the first colon) is still `customComfy`.
        generationType: 'customComfy:seamless-pano-360',
      });
      // 🔴 Not the bare kind — that is what this widening replaced, and it is
      // the value a regressed resolver would fall back to.
      const stamped = mockRecordSpendAttribution.mock.calls[0][0].generationType;
      expect(stamped).not.toBe('customComfy');
      expect(String(stamped).split(':')[0]).toBe('customComfy');
    });

    it('derives the PAID currency basis (green debit) off the REALIZED transactions', async () => {
      mockRecordSpendAttribution.mockClear();
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      // Orchestrator surfaces a realized green (payout-eligible) debit.
      mockSubmitWorkflow.mockResolvedValue({
        id: 'wf_cc_paid',
        status: 'processing',
        steps: [{ $type: 'customComfy', output: { blobs: [] } }],
        cost: { total: 120 },
        transactions: { list: [{ type: 'debit', amount: 120, accountType: 'green' }] },
      });
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      await vi.waitFor(() => expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1));
      expect(mockRecordSpendAttribution.mock.calls[0][0]).toMatchObject({
        buzzType: 'green',
        buzzAmount: 120,
        workflowId: 'wf_cc_paid',
      });
    });

    it('nets a same-workflow refund out of the paid basis (debit 120 − credit 20 = 100)', async () => {
      mockRecordSpendAttribution.mockClear();
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      mockSubmitWorkflow.mockResolvedValue({
        id: 'wf_cc_net',
        status: 'processing',
        steps: [{ $type: 'customComfy', output: { blobs: [] } }],
        cost: { total: 120 },
        transactions: {
          list: [
            { type: 'debit', amount: 120, accountType: 'green' },
            { type: 'credit', amount: 20, accountType: 'green' },
          ],
        },
      });
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      await vi.waitFor(() => expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1));
      expect(mockRecordSpendAttribution.mock.calls[0][0]).toMatchObject({
        buzzType: 'green',
        buzzAmount: 100,
      });
    });

    it('over-budget static gate returns BEFORE submit → NO scope-invocation, NO attribution', async () => {
      vi.mocked(recordScopeInvocation).mockClear();
      mockRecordSpendAttribution.mockClear();
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ buzzBudget: 50 })); // zimage 90 > 50
      happyCcResources();
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot.status).toBe('failed');
      // Flush any detached microtasks the happy path would have scheduled.
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.mocked(recordScopeInvocation)).not.toHaveBeenCalled();
      expect(mockRecordSpendAttribution).not.toHaveBeenCalled();
    });

    it('an attribution write failure NEVER breaks the submit (fire-and-forget)', async () => {
      mockRecordSpendAttribution.mockClear();
      mockRecordSpendAttribution.mockRejectedValue(new Error('attribution db down'));
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      // The already-billed submit still returns its snapshot.
      expect(result.snapshot.workflowId).toBe('wf_cc_1');
      await vi.waitFor(() => expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1));
    });
  });

  // ── F4: dev-tunnel per-session spend backstop on the customComfy branch. Same
  // semantics as the txt2img F4 backstop, but reserves the CEILING (recipe.maxBuzz)
  // and is SETTLED at terminal (the session id rides the settle record), so it is
  // safe to add over the post-paid path.
  describe('submitWorkflow — dev-session backstop (F4)', () => {
    it('a dev-token submit with an active tunnel reserves the CEILING on the session cap + persists the session id', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ dev: true }));
      happyCcResources();
      happySubmit();
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 90 });

      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot.workflowId).toBe('wf_cc_1');
      // Reserved the CEILING (zimage default = 90), not the 0 estimate, against the session cap.
      expect(mockReserveDevSessionBuzz).toHaveBeenCalledWith('bki_dev', 90, 5000);
      // Dev token → NO per-app reserve, but the settle record carries the session
      // id (so terminal settle refunds ceiling-actual on the session cap too).
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockPersistCustomComfySettle).toHaveBeenCalledWith({
        workflowId: 'wf_cc_1',
        buzzCapKey: expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        consentBudgetKey: null,
        appSpendKey: null,
        devSessionId: 'bki_dev',
        ceiling: 90,
        engine: 'zimage-turbo',
        recipe: 'seamless-pano-360',
        submittedAt: expect.any(Number),
      });
    });

    it('a NON-dev token WITH an active tunnel reserves BOTH the app cap and the session cap', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims()); // non-dev token
      happyCcResources();
      happySubmit();
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 90 });

      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 90);
      expect(mockReserveDevSessionBuzz).toHaveBeenCalledWith('bki_dev', 90, 5000);
      expect(mockPersistCustomComfySettle).toHaveBeenCalledWith({
        workflowId: 'wf_cc_1',
        buzzCapKey: expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        consentBudgetKey: null,
        appSpendKey: 'system:blocks:app-spend-cap:apb_test:day',
        devSessionId: 'bki_dev',
        ceiling: 90,
        engine: 'zimage-turbo',
        recipe: 'seamless-pano-360',
        submittedAt: expect.any(Number),
      });
    });

    it('over the session ceiling → failed snapshot + refund of the reserved CEILING, NO submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ dev: true }));
      happyCcResources();
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 100 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: false, total: 100 });

      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot).toMatchObject({ workflowId: 'failed', status: 'failed' });
      expect(result.snapshot.error).toMatch(/dev tunnel session Buzz cap reached/);
      // The per-user daily CEILING (zimage 90) reservation was rolled back.
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockPersistCustomComfySettle).not.toHaveBeenCalled();
    });

    it('refund-on-throw ALSO refunds the dev-session CEILING when the submit throws', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ dev: true }));
      happyCcResources();
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 90 });
      mockSubmitWorkflow.mockRejectedValue(new Error('orchestrator down'));

      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ccBody() })).rejects.toThrow(
        /orchestrator down/
      );
      // Daily + dev-session ceiling (zimage 90) both refunded on the throw.
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      expect(mockRefundDevSessionBuzz).toHaveBeenCalledWith('bki_dev', 90);
      expect(mockPersistCustomComfySettle).not.toHaveBeenCalled();
    });

    it('is INERT for a normal (no-tunnel) submit — reserve never called, NO session id persisted', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      // default mockGetActiveDevTunnel → null
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(mockReserveDevSessionBuzz).not.toHaveBeenCalled();
      const persistArg = mockPersistCustomComfySettle.mock.calls[0][0];
      expect(persistArg).not.toHaveProperty('devSessionId');
    });
  });

  // ── CONSENT BUDGET — the per-(user, app, UTC-day) ceiling the VIEWER set for this
  // app (`app_user_scope_grants.buzz_budget_per_day`).
  //
  // 🔴 THIS SUITE EXISTS BECAUSE THE WHOLE LEG WAS UNGUARDED. Audit round 1 ran a
  // mutation sweep against the shipped 5,214-test suite: neutralising the customComfy
  // consent DENY (M3), and blanking `consentBudgetKey` on the settle record (M6), both
  // SURVIVED — because no test in this file ever drove a submit with a NON-NULL budget,
  // so the second reservation was never taken and every assertion read `null`.
  describe("submitWorkflow — CONSENT BUDGET (the viewer's own per-app ceiling)", () => {
    afterEach(() => {
      // Per-FILE reset only (see src/__tests__/mocks) — hand the shared handle back to
      // its "no grant row" default so nothing after this suite inherits a budget.
      mockScopeGrantFindUnique.mockReset();
    });

    it('reserves the CEILING on the consent key too and persists that key on the settle record', async () => {
      withConsentBudget(5000); // comfortably above the 90 ceiling — non-binding
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();

      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot.workflowId).toBe('wf_cc_1');
      // BOTH legs reserved the same per-engine CEILING (zimage default = 90).
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(expect.stringMatching(CONSENT_KEY_RE), 90);
      // 🔴 M6: the settle record must carry the consent key, or the post-paid refund
      // has nothing to unwind and the user's limit stays charged the CEILING all day.
      expect(mockPersistCustomComfySettle).toHaveBeenCalledWith(
        expect.objectContaining({
          workflowId: 'wf_cc_1',
          consentBudgetKey: expect.stringMatching(CONSENT_KEY_RE),
          ceiling: 90,
        })
      );
    });

    it('🔴 DENIES the submit when the ceiling would exceed the budget — no spend, BOTH legs refunded', async () => {
      withConsentBudget(100); // 90-Buzz ceiling on top of prior spend → over
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      // Prior spend on the CONSENT key only: the platform 50k cap stays non-binding,
      // so a denial can only come from the consent leg. (A test that let both bind
      // could not tell which guard fired.)
      mockSysRedis.incrBy.mockImplementation(async (key: string) =>
        CONSENT_KEY_RE.test(key) ? 150 : 90
      );

      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot).toMatchObject({ workflowId: 'failed', status: 'failed' });
      // NUMBER-BEARING copy — the user's own setting, so it is theirs to be told.
      expect(result.snapshot.error).toBe(
        'app Buzz limit reached: 60 already spent today by this app on your behalf, ' +
          'this generation may cost up to 90, your limit for this app is 100'
      );
      // Machine-readable, and marked, so the host may offer the viewer the raise.
      expect(result.snapshot.errorCode).toBe('daily-limit-exceeded');
      // The refusal record is a 5-minute flag on the cache cluster.
      expect(mockRedis.set).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:consent-limit-refused:\d+:/),
        '100',
        { EX: 300 }
      );
      // NOTHING was spent…
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      // …and BOTH counters were given back — a denial that burned either one would
      // charge the user for a generation that never ran.
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        90
      );
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(expect.stringMatching(CONSENT_KEY_RE), 90);
    });

    it('ALLOWS a submit that lands exactly ON the budget (the boundary is not a breach)', async () => {
      withConsentBudget(100);
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      // running total === cap → `total > cap` is false → allowed.
      mockSysRedis.incrBy.mockImplementation(async (key: string) =>
        CONSENT_KEY_RE.test(key) ? 100 : 90
      );
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(result.snapshot.workflowId).toBe('wf_cc_1');
    });

    it('a NULL budget takes NO second reservation and persists a null key (pre-PR behaviour)', async () => {
      withConsentBudget(null);
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      const consentIncrs = mockSysRedis.incrBy.mock.calls.filter((c) =>
        String(c[0]).startsWith('system:blocks:consent-budget:')
      );
      expect(consentIncrs).toHaveLength(0);
      expect(mockPersistCustomComfySettle).toHaveBeenCalledWith(
        expect.objectContaining({ consentBudgetKey: null })
      );
    });

    it('a DEV token skips the consent leg entirely (self-bound; synthetic appBlockId joins no grant row)', async () => {
      withConsentBudget(100);
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ dev: true }));
      happyCcResources();
      happySubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      // Not even READ — the skip is before the DB call, so a dev token can never be
      // denied by someone else's grant row.
      expect(mockScopeGrantFindUnique).not.toHaveBeenCalled();
      const consentIncrs = mockSysRedis.incrBy.mock.calls.filter((c) =>
        String(c[0]).startsWith('system:blocks:consent-budget:')
      );
      expect(consentIncrs).toHaveLength(0);
    });

    // ── The PARTIAL-FAILURE unwind (audit round 1, finding 2). The INCRBY lands, then
    // the SEPARATE `expire`/`ttl` round-trip throws. The caller refunds the PLATFORM
    // key and rethrows — it never learns the consent key, because the throw happens
    // before the reserve returns — so without a self-unwind inside the reserve the
    // consent counter alone stays charged. Worse on a first write: the call that threw
    // IS the `expire` that would have armed the TTL, so the leak has no expiry.
    it('🔴 an expire FAILURE on the consent leg unwinds BOTH counters to their pre-attempt values', async () => {
      withConsentBudget(5000);
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      // A running tally, so the assertion is about the NET position of each counter
      // rather than about which calls happened to be made.
      const net = new Map<string, number>();
      mockSysRedis.incrBy.mockImplementation(async (key: string, by: number) => {
        const total = (net.get(key) ?? 0) + by;
        net.set(key, total);
        return total;
      });
      mockSysRedis.decrBy.mockImplementation(async (key: string, by: number) => {
        const total = (net.get(key) ?? 0) - by;
        net.set(key, total);
        return total;
      });
      mockSysRedis.expire.mockImplementation(async (key: string) => {
        if (CONSENT_KEY_RE.test(key)) throw new Error('redis expire failed');
        return true;
      });

      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ccBody() })).rejects.toThrow(
        /redis expire failed/
      );

      // Fail CLOSED — nothing was submitted…
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      // …and NEITHER counter is left holding the reservation.
      const consentKey = [...net.keys()].find((k) => CONSENT_KEY_RE.test(k));
      expect(consentKey, 'the consent leg must have been reserved at all').toBeDefined();
      expect(net.get(consentKey as string)).toBe(0);
      const platformKey = [...net.keys()].find((k) => k.startsWith('system:blocks:buzz-cap:42:'));
      expect(net.get(platformKey as string)).toBe(0);
    });

    it('🔴 an expire FAILURE on the PLATFORM leg unwinds it too (same primitive, same guarantee)', async () => {
      withConsentBudget(null); // consent leg absent — this is purely the platform leg
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      const net = new Map<string, number>();
      mockSysRedis.incrBy.mockImplementation(async (key: string, by: number) => {
        const total = (net.get(key) ?? 0) + by;
        net.set(key, total);
        return total;
      });
      mockSysRedis.decrBy.mockImplementation(async (key: string, by: number) => {
        const total = (net.get(key) ?? 0) - by;
        net.set(key, total);
        return total;
      });
      mockSysRedis.expire.mockRejectedValue(new Error('redis expire failed'));

      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ccBody() })).rejects.toThrow(
        /redis expire failed/
      );
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      const platformKey = [...net.keys()].find((k) => k.startsWith('system:blocks:buzz-cap:42:'));
      expect(platformKey, 'the platform leg must have been reserved at all').toBeDefined();
      expect(net.get(platformKey as string)).toBe(0);
    });
  });

  describe('submitWorkflow — security seams', () => {
    it('page-only guard: a MODEL token is rejected fail-closed BEFORE any spend', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 500 })); // model token
      happyUser();
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: ccBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('entitlement gate: a gated/ungeneratable pinned version is rejected BEFORE submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      // One pinned version resolves to NOT generatable → assertViewerCanGeneratePageResources throws.
      mockResolveCanGenerateForVersions.mockResolvedValue(
        new Map([[CC_LORA_VERSION_IDS[0], { canGenerate: false }]])
      );
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: ccBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled(); // no reservation before the gate
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('prompt audit runs on the customComfy branch (raw prompt + recipe negative) and blocks a flagged prompt', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      mockAuditPromptServer.mockRejectedValue(
        new TRPCError({ code: 'BAD_REQUEST', message: 'prompt blocked' })
      );
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: ccBody({ params: { prompt: 'disallowed content', engine: 'zimage-turbo' } }),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      // audited the RAW prompt + the recipe's negative, before any orchestrator call / spend.
      expect(mockAuditPromptServer).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: 'disallowed content',
          negativePrompt: expect.stringContaining('ugly'),
          userId: 42,
        })
      );
      expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('unknown recipe id is rejected at the wire schema (never reaches the handler)', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyUser();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: { kind: 'customComfy', recipe: 'not-a-recipe', params: { prompt: 'x' } } as never,
        })
      ).rejects.toBeTruthy();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });
  });

  describe('settle-to-actual on terminal poll/cancel', () => {
    it('poll to a terminal status settles the workflow to its REAL accrued cost', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_cc_1',
        status: 'succeeded',
        cost: { total: 30 },
        steps: [{ $type: 'customComfy', output: { blobs: [] } }],
      });
      await caller().pollWorkflow({ blockToken: 'tok', workflowId: 'wf_cc_1' });
      expect(mockSettleCustomComfySpend).toHaveBeenCalledWith({
        workflowId: 'wf_cc_1',
        actualCost: 30,
      });
    });

    it('does NOT settle on a non-terminal (processing) poll', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_cc_1',
        status: 'processing',
        cost: { total: 10 },
        steps: [{ $type: 'customComfy', output: { blobs: [] } }],
      });
      await caller().pollWorkflow({ blockToken: 'tok', workflowId: 'wf_cc_1' });
      expect(mockSettleCustomComfySpend).not.toHaveBeenCalled();
    });

    it('cancel bills accrued + settles the ceiling down to the accrued cost', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      mockCancelWorkflow.mockResolvedValue(undefined);
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_cc_1',
        status: 'canceled',
        cost: { total: 12 }, // accrued-so-far billed by the orchestrator on cancel
        steps: [{ $type: 'customComfy', output: { blobs: [] } }],
      });
      await caller().cancelWorkflow({ blockToken: 'tok', workflowId: 'wf_cc_1' });
      expect(mockSettleCustomComfySpend).toHaveBeenCalledWith({
        workflowId: 'wf_cc_1',
        actualCost: 12,
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 🔴 THE INLINE ARM, AT THE ROUTER SEAM.
  //
  // `inline-comfy.service.test.ts` proves the belt is CORRECT. These prove it is
  // WIRED — a distinction that matters, because a belt can be hermetically
  // tested, mutation-swept and audit-clean and simply never called. The belt runs
  // FOR REAL here (only `getResourceData` / `getHighestTierSubscription` are
  // stubbed), so a router that forgot to call it fails these.
  //
  // The other half is the money path: an inline body must be bounded by the SAME
  // belt the recipe arm uses, with `maxBuzz` as the ceiling.
  // ───────────────────────────────────────────────────────────────────────────
  describe('INLINE arm (mode: inline)', () => {
    const INLINE_LORA_AIR = 'urn:air:sdxl:lora:civitai:118025@136251';

    function inlineBody(over: Record<string, unknown> = {}) {
      return {
        kind: 'customComfy' as const,
        mode: 'inline' as const,
        // No loader input holds a model filename: a filename makes a graph
        // unrunnable, and the runnability describe below refuses it.
        workflow: {
          '1': {
            class_type: 'EmptyLatentImage',
            inputs: { width: 512, height: 512, batch_size: 1 },
          },
          '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a serene lake', clip: ['1', 1] } },
        },
        resources: [],
        maxBuzz: 60,
        ...over,
      };
    }

    function happyInline() {
      happyUser();
      mockGetResourceData.mockImplementation(async (ids: number[]) =>
        ids.map((id) => ({ id, name: 'a resource', canGenerate: true, availability: 'Public' }))
      );
      mockGetHighestTierSubscription.mockResolvedValue(null);
      happySubmit();
    }

    it('estimate quotes the declared maxBuzz as the ceiling, with no orchestrator round-trip', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyUser();
      const result = await caller().estimateWorkflow({
        blockToken: 'tok',
        body: inlineBody({ maxBuzz: 77 }),
      });
      expect(result.snapshot).toMatchObject({ status: 'pending', cost: { total: 77 } });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    // The inline graph is one step with no arguments: nothing in it is a reference to place.
    it('refuses a reference in a node input before any spend (app-step-positions)', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      const body = inlineBody();
      (body.workflow['1'].inputs as Record<string, unknown>).width = {
        $ref: '$arguments',
        path: 'w',
        default: 512,
      };
      await expect(caller().submitWorkflow({ blockToken: 'tok', body })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining("cannot take this value at 'width'"),
      });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('happy path: reserves the declared maxBuzz as the CEILING and stamps it as the step timeout', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await caller().submitWorkflow({ blockToken: 'tok', body: inlineBody({ maxBuzz: 90 }) });
      // The whole post-paid spend belt is REUSED — same per-app reservation call
      // the recipe arm makes, with the declared ceiling.
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 90);
      const step = mockSubmitWorkflow.mock.calls[0][0].body.steps[0];
      expect(step.$type).toBe('customComfy');
      // maxBuzz === stepTimeoutSeconds, BY CONSTRUCTION: 90s → '00:01:30'.
      expect(step.timeout).toBe('00:01:30');
    });

    it('stamps "customComfy:inline" — the ARM is distinguishable from a recipe submit', async () => {
      // 🔴 The second sub-axis this widening captures. Both arms carry
      // `kind: 'customComfy'`, so before this they wrote the SAME value and the
      // arm — an app-authored graph vs a code-reviewed server recipe, which is
      // exactly the distinction a per-type fee would want — was lost. Inline is
      // ONE bucket by design: an inline graph has no stable server-side identity
      // to key a fee on, which is the whole difference from a recipe.
      mockRecordSpendAttribution.mockClear();
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await caller().submitWorkflow({ blockToken: 'tok', body: inlineBody() });
      await vi.waitFor(() => expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1));
      const stamped = mockRecordSpendAttribution.mock.calls[0][0].generationType;
      expect(stamped).toBe('customComfy:inline');
      expect(stamped).not.toBe('customComfy');
      expect(stamped).not.toBe('customComfy:seamless-pano-360');
      expect(String(stamped).split(':')[0]).toBe('customComfy');
    });

    it('🔴 the emitted step input carries ONLY resources/trace/workflow — the body is never spread', async () => {
      // If the router ever spreads the app's body into the step input, an app
      // gets `sessionOwnerApiToken` (a Civitai API token forwarded to the
      // claiming worker) and `comfyImage` (an arbitrary container). The wire
      // schema's `.strict()` is the first belt; this is the second.
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await caller().submitWorkflow({ blockToken: 'tok', body: inlineBody() });
      const input = mockSubmitWorkflow.mock.calls[0][0].body.steps[0].input;
      expect(Object.keys(input).sort()).toEqual(['resources', 'trace', 'workflow']);
      expect(input.trace).toBe('binary');
    });

    it('🔴 GATE 1 IS WIRED: an undeclared AIR in the graph is rejected, with NO reserve and NO submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({
            workflow: {
              '1': { class_type: 'LoraLoader', inputs: { lora_name: INLINE_LORA_AIR } },
            },
            resources: [],
          }),
        })
      ).rejects.toThrow(/not declared in resources/);
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('🔴 GATE 1 IS WIRED: entitlement runs over the app-supplied resources — a non-generatable version is FORBIDDEN', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      mockGetResourceData.mockResolvedValue([
        { id: 136251, name: 'a lora', canGenerate: false, availability: 'Public' },
      ]);
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({ resources: [INLINE_LORA_AIR] }),
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // The REAL belt ran, with the version id parsed out of the app's AIR.
      expect(mockGetResourceData).toHaveBeenCalledWith([136251], expect.anything());
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    // 🔴 THE PRIVATE-SUBSCRIPTION BRANCH IS NOT REACHABLE AT THIS SEAM TODAY, AND
    // THAT IS RECORDED RATHER THAN FORCED. App Blocks is moderator-only
    // pre-GA (`assertViewerIsModerator` — see the "NON-MOD token → 401" tests
    // above), so every viewer who can reach a submit is a moderator; and the
    // belt deliberately exempts moderators from the subscription requirement,
    // matching the onsite belt it is ported from. A router-level test for it
    // would therefore be green for the wrong reason (the mod exemption), not
    // because the gate fired. It IS exercised, over both a subscriber and a
    // non-subscriber, in `inline-comfy.service.test.ts`.
    //
    // This becomes reachable the moment App Blocks opens past mod-only; add the
    // router-level case then, with a non-moderator subject.
    it('the belt exempts a MODERATOR from the Private subscription requirement (the live path)', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      mockGetResourceData.mockResolvedValue([
        { id: 136251, name: 'a lora', canGenerate: true, availability: 'Private' },
      ]);
      mockGetHighestTierSubscription.mockResolvedValue(null);
      await caller().submitWorkflow({
        blockToken: 'tok',
        body: inlineBody({ resources: [INLINE_LORA_AIR] }),
      });
      expect(mockSubmitWorkflow).toHaveBeenCalled();
      // The exemption is what made it pass — the subscription was never queried.
      expect(mockGetHighestTierSubscription).not.toHaveBeenCalled();
    });

    // 🔴 INVERTED, NOT DELETED — see `inline-comfy.service.test.ts`. This case has
    // now been pointed both ways: it asserted REJECT while the kill switch was
    // off, ACCEPT while #3663 had it on, and REJECT again now that #3663 is
    // reverted. Keeping one case that flips with the constant, rather than
    // deleting and re-adding coverage, is what makes the flag a genuine one-line
    // switch in both directions.
    //
    // 🔴 THE REVERT'S REASON IS THAT THE FLAG GRANTS THE WRONG SPELLING, NOT A
    // SAFETY POSTURE — AND THAT IS WHY THIS IS A ROUTER TEST AND NOT ONLY A
    // SERVICE TEST. Measured live against production: a bare `comfy:nodepack`
    // AIR passes civitai's allowlist and is then 400'd by the ORCHESTRATOR,
    // which prescribes `comfy:nodepacklayer`. Letting the submit through bought
    // nothing except a worse error one round-trip later. What this case pins is
    // that the refusal happens HERE, before any orchestrator call:
    // `mockSubmitWorkflow` must not be reached at all.
    it('🔴 a nodepack URN is REJECTED at the router, and never reaches the orchestrator', async () => {
      const NODEPACK = 'urn:air:comfy:nodepack:comfyregistry:kijai/comfyui-kjnodes@1.4.0';
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({ resources: [NODEPACK] }),
        })
      ).rejects.toThrow(/nodepack resources are not permitted/);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('🔴 …and so is the LAYER spelling the orchestrator prescribes — one voice, not a circle', async () => {
      // 🔴 THIS REFUSAL IS CIVITAI'S ALONE — the orchestrator ACCEPTS the layer
      // AIR. Before the revert a developer who followed the orchestrator's
      // advice landed on the type allowlist's generic `resource AIR type
      // 'nodepacklayer' is not permitted` and had no way to tell whose gate that
      // was. Both spellings now take the same informative guard, which says
      // which side refuses which; this asserts it end-to-end through the router
      // rather than only at the service. When the layer form is eventually
      // allowlisted, THIS is the case that should go red and be inverted.
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({
            resources: ['urn:air:comfy:nodepacklayer:comfyregistry:comfyui-kjnodes@1.0.0'],
          }),
        })
      ).rejects.toThrow(/nodepack resources are not permitted/);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('🔴 an OCI container-image AIR is rejected at the router too — unchanged by the revert', async () => {
      // The control that keeps the two cases above honest: `image` was never
      // keyed off the nodepack flag in either direction, so its rejection must
      // survive the revert unchanged. Asserting the TYPE guard's own token rather
      // than the shared tail, because the source guard's message ends in the same
      // words and would otherwise stand in for it.
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({ resources: ['urn:air:oci:image:ghcr:evil/comfy@v1'] }),
        })
      ).rejects.toThrow(/AIR type 'image' is not permitted in an inline workflow/);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('🔴 GATE 2 IS WIRED: the audited text is the SWEPT GRAPH, not the declared prompt', async () => {
      // The failure this pins is silent: audit the declared field only, and an
      // inline graph's real prompt is never moderated while every gate stays
      // green. Assert the audit was handed the graph's leaf text.
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await caller().submitWorkflow({
        blockToken: 'tok',
        body: inlineBody({
          prompt: 'a clean declared prompt',
          workflow: {
            '2': { class_type: 'CLIPTextEncode', inputs: { text: 'GRAPH_PROMPT_XYZ' } },
          },
        }),
      });
      expect(mockAuditPromptServer).toHaveBeenCalledTimes(1);
      const audited = mockAuditPromptServer.mock.calls[0][0].prompt as string;
      expect(audited).toContain('GRAPH_PROMPT_XYZ');
      expect(audited).toContain('a clean declared prompt');
    });

    it('🔴 GATE 2 IS WIRED: a flagged GRAPH prompt blocks the submit even when the declared prompt is clean', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      mockAuditPromptServer.mockRejectedValueOnce(
        new TRPCError({ code: 'BAD_REQUEST', message: 'Your prompt was flagged' })
      );
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({
            prompt: 'a clean declared prompt',
            workflow: { '2': { class_type: 'CLIPTextEncode', inputs: { text: 'bad' } } },
          }),
        })
      ).rejects.toThrow(/flagged/);
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('the static budget gate still bounds an inline body against the token budget', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims({ buzzBudget: 50 }));
      happyInline();
      const result = await caller().submitWorkflow({
        blockToken: 'tok',
        body: inlineBody({ maxBuzz: 200 }),
      });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/insufficient buzz budget/);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('the settle record carries the constant inline labels, not an app-derived one', async () => {
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyInline();
      await caller().submitWorkflow({ blockToken: 'tok', body: inlineBody({ maxBuzz: 42 }) });
      expect(mockPersistCustomComfySettle).toHaveBeenCalledWith(
        expect.objectContaining({ ceiling: 42, engine: 'inline', recipe: '__inline__' })
      );
    });

    it('an inline body is still PAGE-ONLY and still developer-gated', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims()); // model token
      happyInline();
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: inlineBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('REGRESSION: the RECIPE arm is unaffected — it still runs the recipe entitlement gate', async () => {
      // The inline belt must not have displaced the recipe path's own gate.
      mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
      happyCcResources();
      happySubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
      expect(mockResolveCanGenerateForVersions).toHaveBeenCalled();
      // …and the inline belt was NOT consulted for a recipe body.
      expect(mockGetResourceData).not.toHaveBeenCalled();
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 RUNNABILITY (civitai-app-starters#774). A graph that is certain to fail
    // on the worker is refused by the estimate AND the submit with a failed
    // snapshot carrying `errorCode`, before any quote, reservation, orchestrator
    // token or submit. The codes are `checkComfyGraph`'s from
    // `@civitai/app-sdk/blocks`: `not-api-format` (an editor graph) and
    // `model-filenames` (a loader input naming a file the worker cannot load).
    // Custom nodes are advisory on the host and NOT refused.
    //
    // The refusal cases are red on the pre-change code: a UI graph was refused by
    // the wire schema with a thrown BAD_REQUEST (no snapshot, no code), and a
    // filename graph was quoted and submitted like any other.
    // ─────────────────────────────────────────────────────────────────────────
    describe('🔴 runnability — an unrunnable graph is refused before any spend', () => {
      /** A ComfyUI editor (UI-format) export: what posted workflow files contain. */
      const UI_GRAPH = {
        last_node_id: 3,
        last_link_id: 1,
        nodes: [
          {
            id: 1,
            type: 'CheckpointLoaderSimple',
            widgets_values: ['sd_xl_base_1.0.safetensors'],
            properties: { cnr_id: 'comfy-core' },
          },
          { id: 2, type: 'CLIPTextEncode', widgets_values: ['a serene lake'] },
          { id: 3, type: 'ImageResizeKJ', properties: { cnr_id: 'comfyui-kjnodes' } },
        ],
        links: [[1, 1, 1, 2, 0, 'CLIP']],
        groups: [],
        config: {},
        extra: {},
        version: 0.4,
      };

      /** The server's own starter recipe graph: core nodes, models named by AIR. */
      const AIR_GRAPH = buildStarterTxt2imgGraph({ prompt: 'a serene lake', seed: 7 });
      const AIR_RESOURCES = [...starterComfyTxt2imgRecipe.resourceAllowlist.staticAirs];

      /** The same graph with its diffusion model named by local filename. */
      const FILENAME = 'flux1-dev-fp8.safetensors';
      const FILENAME_GRAPH = {
        ...AIR_GRAPH,
        '1': { class_type: 'UNETLoader', inputs: { unet_name: FILENAME, weight_dtype: 'default' } },
      };

      /** The AIR graph plus one custom node (a KJNodes resize after the decode). */
      const CUSTOM_NODE_GRAPH = {
        ...AIR_GRAPH,
        '11': {
          class_type: 'ImageResizeKJ',
          inputs: { image: ['9', 0], width: 768, height: 768, upscale_method: 'lanczos' },
        },
      };

      function expectNothingSpent() {
        expect(mockGetOrchestratorToken).not.toHaveBeenCalled();
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
        expect(mockReserveAppSpend).not.toHaveBeenCalled();
        expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
        expect(mockPersistCustomComfySettle).not.toHaveBeenCalled();
      }

      it('estimate: a UI graph is refused with not-api-format, uncosted, and nothing is called', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyUser();
        const result = await caller().estimateWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: UI_GRAPH, maxBuzz: 77 }),
        });
        expect(result.snapshot).toEqual({
          workflowId: 'failed',
          status: 'failed',
          error: expect.stringContaining('not a ComfyUI API-format graph (detected: ui)'),
          errorCode: 'not-api-format',
        });
        // An API export carries `_meta` on every node, which the strict node schema
        // rejects, so the advice must say to strip it.
        expect(result.snapshot.error).toContain('`_meta`');
        expectNothingSpent();
      });

      it('submit: a UI graph is refused with not-api-format, and nothing is reserved or submitted', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyInline();
        const result = await caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: UI_GRAPH, maxBuzz: 90 }),
        });
        expect(result.snapshot).toEqual({
          workflowId: 'failed',
          status: 'failed',
          error: expect.stringContaining('not a ComfyUI API-format graph (detected: ui)'),
          errorCode: 'not-api-format',
        });
        expectNothingSpent();
        // Refused before the other inline gates: no entitlement read, no audit.
        expect(mockGetResourceData).not.toHaveBeenCalled();
        expect(mockAuditPromptServer).not.toHaveBeenCalled();
      });

      it('an API-shaped graph whose node lacks `inputs` is not API format either (detected: unknown)', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyUser();
        const result = await caller().estimateWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: { '1': { class_type: 'KSampler' } } }),
        });
        expect(result.snapshot.errorCode).toBe('not-api-format');
        expect(result.snapshot.error).toContain('(detected: unknown)');
        expectNothingSpent();
      });

      it('estimate: a model filename in a loader input is refused with model-filenames, naming the input', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyUser();
        const result = await caller().estimateWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: FILENAME_GRAPH, resources: AIR_RESOURCES, maxBuzz: 77 }),
        });
        expect(result.snapshot).toEqual({
          workflowId: 'failed',
          status: 'failed',
          error: expect.stringContaining(`node 1 (UNETLoader) unet_name = '${FILENAME}'`),
          errorCode: 'model-filenames',
        });
        // Only the filename input is named; the AIR-valued loaders are not.
        expect(result.snapshot.error).not.toContain('clip_name');
        expect(result.snapshot.error).not.toContain('vae_name');
        expectNothingSpent();
      });

      it('submit: a model filename in a loader input is refused with model-filenames before any spend', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyInline();
        const result = await caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: FILENAME_GRAPH, resources: AIR_RESOURCES, maxBuzz: 90 }),
        });
        expect(result.snapshot).toMatchObject({
          workflowId: 'failed',
          status: 'failed',
          errorCode: 'model-filenames',
        });
        expect(result.snapshot.error).toContain(FILENAME);
        expect(result.snapshot).not.toHaveProperty('cost');
        expectNothingSpent();
      });

      // INVARIANT GUARD, not regression coverage: green before and after. It pins
      // that the check does not refuse the graph shape the platform's own recipe
      // sends, at both ends.
      it('a core API graph that names models by AIR is still quoted and submitted', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyInline();
        const estimate = await caller().estimateWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: AIR_GRAPH, resources: AIR_RESOURCES, maxBuzz: 77 }),
        });
        expect(estimate.snapshot).toEqual({
          workflowId: 'wf_estimate',
          status: 'pending',
          cost: { total: 77 },
        });
        await caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: AIR_GRAPH, resources: AIR_RESOURCES, maxBuzz: 90 }),
        });
        expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 90);
        expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
        const input = mockSubmitWorkflow.mock.calls[0][0].body.steps[0].input;
        expect(input.workflow).toEqual(AIR_GRAPH);
        expect(input.resources).toEqual(AIR_RESOURCES);
      });

      // INVARIANT GUARD: custom nodes stay ADVISORY on the host. The SDK reports
      // `custom-nodes` for this graph; the host must not refuse on it, because the
      // worker image, not the pinned core list, decides which nodes exist.
      it('an API graph with a custom node is NOT refused, at estimate or submit', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyInline();
        const estimate = await caller().estimateWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: CUSTOM_NODE_GRAPH, resources: AIR_RESOURCES, maxBuzz: 77 }),
        });
        expect(estimate.snapshot).toEqual({
          workflowId: 'wf_estimate',
          status: 'pending',
          cost: { total: 77 },
        });
        await caller().submitWorkflow({
          blockToken: 'tok',
          body: inlineBody({ workflow: CUSTOM_NODE_GRAPH, resources: AIR_RESOURCES, maxBuzz: 90 }),
        });
        expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
        const input = mockSubmitWorkflow.mock.calls[0][0].body.steps[0].input;
        expect(input.workflow['11'].class_type).toBe('ImageResizeKJ');
      });
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 ARM ROUTING — the recipe arm has THREE legal spellings, not one.
    //
    // `blockCustomComfyBodySchema` declares `mode: z.literal('recipe').optional()`,
    // so `{…, mode:'recipe', …}` and `{…, mode:undefined, …}` are BOTH valid
    // recipe bodies, and both leave `mode` as an OWN KEY on the parsed object the
    // router receives (measured against the repo's zod, not assumed — the parse
    // output own-keys are `kind,mode,params,recipe` for both). A router that
    // narrowed on PRESENCE (`'mode' in body`) therefore sent a valid RECIPE body
    // down the INLINE path: submit died in the graph walk (no `workflow` field →
    // a 500 on the block's submit) and estimate silently returned
    // `cost:{total: undefined}` instead of the recipe's estimate. `undefined`
    // survives the wire (superjson), so an SDK spreading an optional `mode`
    // variable reaches this — it is not a hand-crafted body.
    //
    // Each case below asserts the RECIPE path was taken by something only the
    // recipe path produces (the recipe's own estimate; the recipe entitlement
    // gate + a reserve), never by the absence of an error.
    // ─────────────────────────────────────────────────────────────────────────
    describe('🔴 recipe-arm routing — an explicit `mode` must NOT reach the inline path', () => {
      // The three legal recipe spellings, exercised identically. `no mode` is the
      // control: it was already covered and must stay green.
      const RECIPE_SPELLINGS: Array<[string, Record<string, unknown>]> = [
        ['no `mode` key (every deployed body)', {}],
        ["explicit `mode:'recipe'`", { mode: 'recipe' }],
        ['`mode: undefined` (an SDK spreading an unset optional)', { mode: undefined }],
      ];

      for (const [label, modeSpelling] of RECIPE_SPELLINGS) {
        it(`estimate — ${label} quotes the RECIPE estimate, not an inline ceiling`, async () => {
          mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
          happyUser();
          const result = await caller().estimateWorkflow({
            blockToken: 'tok',
            body: ccBody(modeSpelling),
          });
          // 20 = the zimage-turbo DISPLAY estimate. The inline path would have
          // read `body.maxBuzz` — absent on a recipe body — and quoted
          // `{ total: undefined }`, so this is the recipe branch's own output.
          expect(result.snapshot.cost).toEqual({ total: 20 });
          expect(typeof result.snapshot.cost.total).toBe('number');
        });

        it(`submit — ${label} runs the RECIPE gates and reserves normally`, async () => {
          mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
          happyCcResources();
          happySubmit();
          await caller().submitWorkflow({ blockToken: 'tok', body: ccBody(modeSpelling) });
          // Recipe path: the recipe entitlement gate ran over the recipe's pinned
          // versions, and the inline entitlement belt was never consulted.
          expect(mockResolveCanGenerateForVersions).toHaveBeenCalled();
          expect(mockGetResourceData).not.toHaveBeenCalled();
          // …and the spend belt reserved the RECIPE's per-engine CEILING (90 for
          // zimage-turbo). The inline path reserves the body's declared `maxBuzz`,
          // which a recipe body does not carry — it could never produce 90.
          expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 90);
          // The recipe path stamps the NAMED recipe + its engine on the settle
          // record; the inline path stamps the constants `__inline__` / `inline`.
          // This is the tell the inline branch cannot fake.
          expect(mockPersistCustomComfySettle).toHaveBeenCalledWith(
            expect.objectContaining({
              ceiling: 90,
              engine: 'zimage-turbo',
              recipe: 'seamless-pano-360',
            })
          );
        });
      }
    });

    // ───────────────────────────────────────────────────────────────────────────
    // 🔴 ARM-AWARE REJECTION MESSAGES — the wire's ANSWER, not its verdict.
    //
    // These assert the TEXT a developer gets back when a `customComfy` body is
    // bounced, at the REAL router seam (tRPC's `.input()` parse), because that is
    // the only surface a developer ever sees. The verdict is unchanged and is
    // pinned separately by `workflow.schema.inline-comfy.test.ts`'s accept/reject
    // boundary table — nothing here relaxes `.strict()`.
    //
    // WHY THIS IS WORTH TESTS. In a blind dogfood a capable developer holding a
    // ComfyUI graph guessed `{kind:'customComfy', recipe:'…', graph:{…}, params}`,
    // got back `Unrecognized key: "graph"`, and concluded the inline arm did not
    // exist on the wire. It does. The union knows both of its arms at rejection
    // time; the message now says so, matching how every other rejection on this
    // platform enumerates what IS valid.
    //
    // 🔴 AND THE ENUMERATION MUST NOT BECOME A DISCLOSURE. `CustomComfyInput`
    // carries fields an app must never set; `.strict()` is what refuses them. The
    // arm key lists are derived from the arms' own shapes, so they cannot name
    // one — `NEVER_APP_SETTABLE` below is the guard that says so out loud.
    // ───────────────────────────────────────────────────────────────────────────
    describe('🔴 customComfy rejection messages name the arm and enumerate the alternative', () => {
      // The orchestrator-side `CustomComfyInput` fields the wire deliberately
      // REJECTS rather than strips. None may appear in a message we emit.
      // Same list as `workflow.schema.inline-comfy.test.ts`'s forbidden table.
      const NEVER_APP_SETTABLE = [
        'sessionOwnerApiToken',
        'comfyImage',
        'minVramGb',
        'sessionId',
        'useSageAttention',
        'minimumDurationSeconds',
        'trace',
      ];

      /** Submit a body and return the developer-visible error text, or throw if it parsed. */
      async function rejectionText(body: unknown): Promise<string> {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyCcResources();
        happySubmit();
        try {
          await caller().submitWorkflow({ blockToken: 'tok', body: body as never });
        } catch (err) {
          // tRPC stringifies the ZodError's issues into `message`; that JSON is
          // literally what came back over the wire in the dogfood.
          return String((err as Error).message);
        }
        throw new Error('expected the body to be REJECTED, but it parsed');
      }

      /**
       * The same rejection, parsed back into the issue array tRPC serialised.
       *
       * Asserting on the PARSED issue lets a test pin one issue's whole `message`
       * instead of fishing for substrings in a JSON blob where every `"` is
       * backslash-escaped. It also fails loudly if the wire shape stops being a
       * JSON issue array at all, which no substring assertion would notice.
       */
      async function rejectionIssues(
        body: unknown
      ): Promise<Array<{ code?: string; path?: unknown[]; message?: string }>> {
        const text = await rejectionText(body);
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new Error(`expected tRPC to return a JSON issue array, got: ${text}`);
        }
        if (!Array.isArray(parsed)) {
          throw new Error(`expected tRPC to return a JSON issue ARRAY, got: ${text}`);
        }
        return parsed as Array<{ code?: string; path?: unknown[]; message?: string }>;
      }

      /** The one `unrecognized_keys` issue's message — asserts there is exactly one. */
      function soleUnrecognizedKeysMessage(
        issues: Array<{ code?: string; path?: unknown[]; message?: string }>
      ): string {
        const hits = issues.filter((i) => i.code === 'unrecognized_keys');
        expect(hits.map((h) => h.message)).toHaveLength(1);
        expect(hits[0].path).toEqual(['body']);
        return String(hits[0].message);
      }

      // ─────────────────────────────────────────────────────────────────────────
      // 🔴 THE ARM BLURBS, PINNED WHOLE — and deliberately NOT derived from the
      // schema.
      //
      // Every message below is ONE concatenated string carrying BOTH arms'
      // blurbs, so a `toContain` on it sees the UNION of the two key sets and can
      // never attribute a key to an arm. Under `toContain`, SWAPPING the two arms'
      // key lists — a message that tells a developer `mode:"recipe"` accepts
      // `workflow, resources, prompt, negativePrompt, maxBuzz` — is green. That
      // inversion is precisely the "the message misleads a developer" failure this
      // whole change exists to remove, so the assertions have to be able to see
      // it. Same for the echoed key: the static blurb spells the word "graph"
      // itself, so `toContain('graph')` is satisfied by the blurb whether or not
      // the rejected key was echoed at all.
      //
      // 🔴 ACCEPTED TRADE, DO NOT LOOSEN THIS BACK TO `toContain`. Pinning the
      // whole string means a purely COSMETIC reword of the message turns these
      // red. That is the correct trade here — the text IS the deliverable, it is
      // what a developer reads instead of reading the schema, and a reword should
      // be a deliberate, reviewed edit rather than something that slips through a
      // green suite. Rewording? Update these two constants. Adding a public key to
      // an arm? That is a WIRE CONTRACT change and updating the expected list here
      // is the point, not friction.
      //
      // Written by reading the rendered output, not by re-deriving the template:
      // `Object.keys(shape)` order is the arms' declaration order in
      // `workflow.schema.ts`.
      // ─────────────────────────────────────────────────────────────────────────
      const RECIPE_ARM =
        'mode:"recipe" (the default when `mode` is omitted) runs a server-registered recipe by id' +
        ' and accepts only: kind, mode, recipe, params';
      const INLINE_ARM =
        'mode:"inline" carries the ComfyUI graph itself — the graph goes under `workflow` —' +
        ' and accepts only: kind, mode, workflow, resources, prompt, negativePrompt, maxBuzz';

      // 🔴 THE MOTIVATING BODY, verbatim. `recipe` present pins the RECIPE arm and
      // `.strict()` refuses `graph` — correct, and previously the whole answer.
      it('the exact recipe+graph body names the recipe arm AND points at mode:"inline" / `workflow`', async () => {
        const issues = await rejectionIssues({
          kind: 'customComfy',
          recipe: 'starter-comfy-txt2img',
          graph: { '1': { class_type: 'CheckpointLoaderSimple', inputs: {} } },
          params: { prompt: 'a cat' },
        });
        // The WHOLE message, pinned. In order: the ECHOED offending key (`"graph"`
        // — not the word "graph" that the inline blurb happens to spell), the arm
        // the body landed on, that arm's own key list, then the other arm's.
        expect(soleUnrecognizedKeysMessage(issues)).toBe(
          'Unrecognized key on a `customComfy` recipe body: "graph"' +
            ' — a `customComfy` body has two forms.' +
            ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
        // It never reached a handler — this is a wire rejection, as before.
        expect(mockReserveAppSpend).not.toHaveBeenCalled();
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      });

      it('a bare unknown key on a body with NO `mode` still enumerates both arms', async () => {
        const issues = await rejectionIssues({
          kind: 'customComfy',
          recipe: 'starter-comfy-txt2img',
          params: { prompt: 'a cat' },
          stpes: 20, // a typo, not a graph — the generic case
        });
        // `"stpes"` appears NOWHERE in the static blurbs, so this one also
        // independently proves the echo is real rather than blurb spill-over.
        expect(soleUnrecognizedKeysMessage(issues)).toBe(
          'Unrecognized key on a `customComfy` recipe body: "stpes"' +
            ' — a `customComfy` body has two forms.' +
            ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
      });

      // The other likely guess: drop `recipe`, keep the graph under the wrong key,
      // and omit `mode` entirely. Lands on the recipe arm too (its `mode` is
      // `.optional()`), so the same enumeration has to carry the developer.
      it('a graph-shaped body with NEITHER `mode` nor `recipe` is still told about mode:"inline"', async () => {
        const issues = await rejectionIssues({
          kind: 'customComfy',
          graph: { '1': { class_type: 'CheckpointLoaderSimple', inputs: {} } },
          maxBuzz: 60,
        });
        // TWO unknown keys here, so this row also pins the plural ("keys") and the
        // echo ORDER — `"graph", "maxBuzz"`, the body's own key order.
        expect(soleUnrecognizedKeysMessage(issues)).toBe(
          'Unrecognized keys on a `customComfy` recipe body: "graph", "maxBuzz"' +
            ' — a `customComfy` body has two forms.' +
            ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
        // The pre-existing per-field diagnostics are intact alongside it: the arm
        // error map returns `undefined` for every other code, so zod's own
        // messages still arrive at their own paths.
        expect(issues.filter((i) => i.code !== 'unrecognized_keys').map((i) => i.path)).toEqual([
          ['body', 'recipe'],
          ['body', 'params'],
        ]);
      });

      it('an unrecognized key on an INLINE body names the inline arm and points back at mode:"recipe"', async () => {
        const issues = await rejectionIssues(
          inlineBody({ graph: { '1': { class_type: 'X', inputs: {} } } })
        );
        // 🔴 THE MIRROR OF THE RECIPE ROW, and the reason both are pinned whole:
        // the arm label AND the blurb ORDER invert here (own arm first, other
        // second). A `toContain` sweep is byte-for-byte identical between this
        // case and the recipe case above, so it cannot tell them apart at all.
        expect(soleUnrecognizedKeysMessage(issues)).toBe(
          'Unrecognized key on a `customComfy` inline body: "graph"' +
            ' — a `customComfy` body has two forms.' +
            ` ${INLINE_ARM}. ${RECIPE_ARM}.`
        );
      });

      it('an unknown `mode` value names the value it got and enumerates both arms', async () => {
        const issues = await rejectionIssues({
          kind: 'customComfy',
          mode: 'graph',
          workflow: { '1': { class_type: 'X', inputs: {} } },
          resources: [],
          maxBuzz: 60,
        });
        // 🔴 NAMING THE VALUE IS THE ENTIRE IMPROVEMENT over zod's bare
        // `Invalid input` here, so it is the one thing that must not be asserted
        // by a substring the static blurbs also spell — and `"graph"` is exactly
        // such a word. Pinned whole.
        expect(issues).toHaveLength(1);
        expect(issues[0].code).toBe('invalid_union');
        expect(issues[0].path).toEqual(['body', 'mode']);
        expect(issues[0].message).toBe(
          'Invalid `customComfy` mode: "graph" — expected "recipe" or "inline".' +
            ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
      });

      // 🔴 A SECOND PROBE VALUE THAT THE BLURBS DO NOT SPELL. The row above uses
      // `'graph'` because that is the real dogfood guess, but `'graph'` also
      // appears in the inline blurb — so on its own it cannot separate "the value
      // was echoed" from "the blurb happened to contain it". `'reciep'` appears
      // nowhere in either blurb, which makes the echo the ONLY thing that can put
      // it in the message.
      it('an unknown `mode` value the blurbs never spell is still echoed verbatim', async () => {
        const issues = await rejectionIssues({
          kind: 'customComfy',
          mode: 'reciep',
          recipe: 'starter-comfy-txt2img',
          params: { prompt: 'a cat' },
        });
        expect(issues).toHaveLength(1);
        expect(issues[0].message).toBe(
          'Invalid `customComfy` mode: "reciep" — expected "recipe" or "inline".' +
            ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
      });

      // A NON-STRING `mode` takes the other branch of the `typeof raw === 'string'`
      // ternary (`JSON.stringify(raw ?? null)`), which no other row exercises —
      // so an inverted or dropped branch there is otherwise invisible.
      it('a NON-STRING `mode` is echoed through the JSON branch, not quoted as a string', async () => {
        const issues = await rejectionIssues({
          kind: 'customComfy',
          mode: 7,
          recipe: 'starter-comfy-txt2img',
          params: { prompt: 'a cat' },
        });
        expect(issues[0].message).toBe(
          'Invalid `customComfy` mode: 7 — expected "recipe" or "inline".' +
            ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
      });

      it('a long NON-STRING `mode` is described, not echoed', async () => {
        const node = { note: 'x'.repeat(1_000) };
        const mode = new Array(1_000).fill(node);
        const stringify = JSON.stringify;
        // Every character JSON.stringify writes during the call, whatever it is called on.
        let stringified = 0;
        const spy = vi
          .spyOn(JSON, 'stringify')
          .mockImplementation((...args: Parameters<typeof stringify>) => {
            const out = stringify(...args);
            stringified += out?.length ?? 0;
            return out;
          });
        let issues;
        try {
          issues = await rejectionIssues({
            kind: 'customComfy',
            mode,
            recipe: 'starter-comfy-txt2img',
            params: { prompt: 'a cat' },
          });
        } finally {
          spy.mockRestore();
        }
        // The mode's JSON is ~1 MB; nothing near that is written.
        expect(stringified).toBeLessThan(100_000);
        expect(issues[0].message).toBe(
          'Invalid `customComfy` mode: a value over 200 characters — expected "recipe" or "inline".' +
            ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
        // More entries than fit in 200 characters is described too, even ones left out of the JSON.
        const padded = Object.fromEntries(
          Array.from({ length: 150 }, (_, i) => [`k${i}`, undefined])
        );
        const described = await rejectionIssues({
          kind: 'customComfy',
          mode: padded,
          recipe: 'starter-comfy-txt2img',
          params: { prompt: 'a cat' },
        });
        expect(described[0].message).toBe(
          'Invalid `customComfy` mode: a value over 200 characters — expected "recipe" or "inline".' +
            ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
        // At the limit it is still echoed.
        const atLimit = ['x'.repeat(200 - '[""]'.length)];
        const echoed = await rejectionIssues({
          kind: 'customComfy',
          mode: atLimit,
          recipe: 'starter-comfy-txt2img',
          params: { prompt: 'a cat' },
        });
        expect(echoed[0].message).toBe(
          `Invalid \`customComfy\` mode: ${JSON.stringify(
            atLimit
          )} — expected "recipe" or "inline".` + ` ${RECIPE_ARM}. ${INLINE_ARM}.`
        );
      });

      // 🔴 INVARIANT GUARD, NOT REGRESSION COVERAGE — green before this change and
      // after. A genuinely bad value on a DECLARED inline field is raised by that
      // field's own schema, not by the object, so the arm error map must not
      // swallow it: the precise path and zod's own bound message have to survive.
      //
      // 🔴 CORRECTION, MEASURED: this does NOT cover the map's
      // `if (iss.code !== 'unrecognized_keys') return undefined;` early return, and
      // an earlier version of this comment claimed it did. Deleting that line
      // leaves this test green — a per-FIELD issue is raised by the FIELD's schema
      // and never reaches the object's error map, so there is nothing here for the
      // map to swallow in the first place. The one issue an object schema raises
      // itself besides `unrecognized_keys` is `invalid_type` on a non-object, which
      // the outer `kind` discriminator rejects before any arm sees it — so that
      // line is unreachable from the router entirely. It is pinned where it IS
      // reachable, on a direct arm parse, in `workflow.schema.inline-comfy.test.ts`.
      it('INVARIANT: a bad value on a declared inline field keeps its precise per-field message', async () => {
        const text = await rejectionText(inlineBody({ maxBuzz: 9999 }));
        expect(text).toContain('maxBuzz');
        expect(text).toContain('Too big');
        expect(text).toContain('250');
        // Not replaced by the arm blurb — this issue is the field's, not the arm's.
        expect(text).not.toContain('accepts only');
      });

      // 🔴 THE DISCLOSURE GUARD. A message that enumerates the valid surface is one
      // edit away from enumerating the invalid one. Every emitted message is
      // checked against the full never-app-settable list, on whole-word
      // boundaries so a substring cannot make this pass by accident.
      it('🔴 no server-only `CustomComfyInput` field name appears in any emitted message', async () => {
        const texts = [
          await rejectionText({
            kind: 'customComfy',
            recipe: 'starter-comfy-txt2img',
            graph: {},
            params: {},
          }),
          await rejectionText(inlineBody({ graph: {} })),
          await rejectionText({
            kind: 'customComfy',
            mode: 'graph',
            workflow: {},
            resources: [],
            maxBuzz: 1,
          }),
          await rejectionText({ kind: 'customComfy', graph: {}, maxBuzz: 60 }),
        ];
        expect(texts).toHaveLength(4);
        for (const text of texts) {
          for (const field of NEVER_APP_SETTABLE) {
            expect(new RegExp(`\\b${field}\\b`).test(text), `"${field}" leaked into: ${text}`).toBe(
              false
            );
          }
        }
      });

      // 🔴 POSITIVE CONTROL for the guard above. Without it, a `rejectionText`
      // helper that silently returned '' — or a regex that can never match —
      // would make the disclosure guard pass while testing nothing.
      it('POSITIVE CONTROL: the leak detector DOES fire on a string containing a forbidden name', () => {
        const planted = 'accepts only: kind, mode, workflow, sessionOwnerApiToken, maxBuzz';
        const hits = NEVER_APP_SETTABLE.filter((f) => new RegExp(`\\b${f}\\b`).test(planted));
        expect(hits).toEqual(['sessionOwnerApiToken']);
      });

      // 🔴 THE ACCEPT SIDE. A message change that also relaxed the gate would look
      // identical in every assertion above. This is the live proof that a VALID
      // recipe body with NO `mode` — the shape every deployed app and every
      // published `@civitai/app-sdk` body sends — still parses AND still submits.
      it('REGRESSION: a valid recipe body with NO `mode` still parses and reaches the recipe path', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyCcResources();
        happySubmit();
        await caller().submitWorkflow({ blockToken: 'tok', body: ccBody() });
        expect(mockResolveCanGenerateForVersions).toHaveBeenCalled();
        expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 90);
        expect(mockSubmitWorkflow).toHaveBeenCalled();
      });

      it('REGRESSION: a valid INLINE body still parses and reaches the inline path', async () => {
        mockVerifyBlockToken.mockResolvedValue(ccPageClaims());
        happyInline();
        await caller().submitWorkflow({ blockToken: 'tok', body: inlineBody({ maxBuzz: 90 }) });
        expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 90);
        expect(mockSubmitWorkflow).toHaveBeenCalled();
      });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks STEP-TYPE bridge (`kind: 'step'`) — RFC #3515 migration step 1.
//
// 🔴 THE POINT OF THIS SUITE IS THE MONEY PATH. A step submit opens a NEW spend
// surface, and the requirement is that it is covered by the SAME guardrails as
// every other kind — above all the per-app aggregate `reserveAppSpend` cap
// (daily Buzz + velocity). If it were not, the cap would silently not apply to
// this whole class of generation and the
// `civitai_app_block_spend_cap_rejections_total` counter would never fire for
// it either, so the gap would also be invisible in monitoring.
//
// The `reserveAppSpend` assertions below are mutation-proven: deleting the
// reserve call from the router makes them fail on their OWN assertion (see the
// mutation table in the PR body).
// ─────────────────────────────────────────────────────────────────────────────
describe("step-type registry bridge (kind: 'step')", () => {
  const STEP_ID = 'convert-image';
  const STEP_PRICE = 1; // CONVERT_IMAGE_PRICE_BUZZ — the declared prepaidFixed price.

  // A PAGE token (ctx.entityType==='none') — registry steps are page-only in v1.
  function stepClaims(over: Record<string, unknown> = {}) {
    return validClaims({
      ctx: { entityType: 'none', slotId: 'page' },
      appBlockId: 'apb_test',
      buzzBudget: 50,
      ...over,
    });
  }

  function stepBody(over: Record<string, unknown> = {}) {
    return {
      kind: 'step' as const,
      step: STEP_ID,
      params: {
        image: 'https://image.civitai.com/source.png',
        output: { format: 'webp', quality: 90 },
      },
      ...over,
    };
  }

  function happyStepSubmit(cost = 1) {
    mockSubmitWorkflow.mockResolvedValue({
      id: 'wf_step_1',
      status: 'processing',
      steps: [{ $type: 'convertImage', output: {} }],
      cost: { total: cost },
    });
  }

  // 🔴 A step submit makes TWO orchestrator calls: the `whatif:true` PRICE QUOTE
  // that backs the per-call `buzzBudget` gate, then the real submit. The quote is
  // free and side-effect-free; the REAL submit is the one that spends. Assertions
  // about "did we spend" must therefore look at the real calls only —
  // `mockSubmitWorkflow` alone can no longer tell the two apart, and a test that
  // ignored the difference would silently stop proving anything about spend.
  // (This mirrors the txt2img path, which has run whatIf → budget gate → cap
  // reservations → real submit since before this PR.)
  const isWhatIfCall = (c: unknown[]) =>
    (c[0] as { query?: { whatif?: boolean } } | undefined)?.query?.whatif === true;
  const realSubmitCalls = () => mockSubmitWorkflow.mock.calls.filter((c) => !isWhatIfCall(c));
  const whatIfSubmitCalls = () => mockSubmitWorkflow.mock.calls.filter((c) => isWhatIfCall(c));

  /**
   * Drive the two orchestrator calls INDEPENDENTLY: what the quote says, and
   * what the real submit ends up costing.
   *
   * 🔴 Needed because they are no longer the same number. A price DIVERGENCE now
   * means "the quote under-read what was billed" — with `mockResolvedValue`
   * returning one cost for both, a divergence test would reserve the high number
   * from the quote and then find no overage at all, i.e. pass while proving
   * nothing.
   */
  function stepSubmitQuoting(quotedCost: number | null, realizedCost: number) {
    mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
      if (opts?.query?.whatif === true) {
        return {
          id: 'wf_quote',
          status: 'unassigned',
          steps: [],
          ...(quotedCost === null ? {} : { cost: { total: quotedCost } }),
        };
      }
      return {
        id: 'wf_step_1',
        status: 'processing',
        steps: [{ $type: 'convertImage', output: {} }],
        cost: { total: realizedCost },
      };
    });
  }

  const caller = () => blocksRouter.createCaller(fakeCtx() as never);

  describe('estimateWorkflow', () => {
    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 THE ESTIMATE NOW QUOTES THE ORCHESTRATOR.
    //
    // The first test here used to be "returns the registry DISPLAY estimate with
    // NO orchestrator round-trip", asserting `mockSubmitWorkflow` was never
    // called. That was the bug, pinned: `kind: 'step'` was the ONLY branch of
    // `estimateWorkflow` that did not whatif, so a block was shown a number the
    // platform had merely asserted while the submit billed whatever the
    // orchestrator said. Measured on `chat-completion`: declared 1, charged 4,
    // twice, with a published listing quoting the 1 to users.
    // ─────────────────────────────────────────────────────────────────────────
    it('returns the ORCHESTRATOR QUOTE, not the declared constant', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(4, 4);
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toMatchObject({
        workflowId: 'wf_estimate',
        status: 'pending',
        cost: { total: 4 },
      });
      // 🔴 THE CONTROL. `STEP_PRICE` is 1, so a quote of 4 is a value the
      // declared constant CANNOT produce — the assertion cannot be satisfied by
      // the old code path.
      expect(result.snapshot.cost.total).not.toBe(STEP_PRICE);
    });

    it('quotes with whatif ONLY — an estimate never makes a real submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(4, 4);
      await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
      expect(mockSubmitWorkflow.mock.calls[0][0]).toMatchObject({ query: { whatif: true } });
      expect(realSubmitCalls()).toHaveLength(0);
    });

    // 🔴 NO QUOTE IS A FAILED, CODED ESTIMATE — never the declared price shown as
    // one. Each cause gets its own code; only `unavailable` says "try again".
    const OWN_ID = 'AMXT0PQ4Z8K2N6W1R5V9C3J7H0B4D8F2';
    const FOREIGN_ID = 'ZQ7L2M9X4C1V8B5N0K3J6H2G9F4D1S7A';
    const REJECTION_REASON = 'The output quality must be between 1 and 100.';
    const REJECTED_NO_REASON =
      'the orchestrator rejected the request; check the step inputs and references ' +
      '(retrying the same body will not help)';
    function stepQuoteError(status: number, message: string) {
      const err = new TRPCError({
        code: status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST',
        message,
      });
      annotateOrchestratorSubmitFailure(err, { attempt: 1, status });
      return err;
    }
    function quoteThrowing(make: () => unknown) {
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
        if (opts?.query?.whatif === true) throw make();
        return { id: 'wf_step_1', status: 'processing', steps: [], cost: { total: 1 } };
      });
    }
    const STEP_QUOTE_FAILURES = [
      {
        name: 'a 400 with a safe reason',
        arrange: () => quoteThrowing(() => stepQuoteError(400, REJECTION_REASON)),
        errorCode: 'step_quote_rejected',
        cause: `the orchestrator rejected the request: ${REJECTION_REASON}`,
        submitThrows: { code: 'BAD_REQUEST', message: REJECTION_REASON },
      },
      {
        name: 'a 400 whose reason is withheld',
        arrange: () => quoteThrowing(() => stepQuoteError(400, 'Could not read s3://datasets/a')),
        errorCode: 'step_quote_rejected',
        cause: REJECTED_NO_REASON,
        submitThrows: { code: 'BAD_REQUEST', message: 'Could not read s3://datasets/a' },
      },
      {
        name: 'a 503',
        arrange: () => quoteThrowing(() => stepQuoteError(503, 'upstream down')),
        errorCode: 'step_quote_unavailable',
        cause: 'none could be obtained; try again',
        submitThrows: { code: 'INTERNAL_SERVER_ERROR', message: 'upstream down' },
      },
      {
        name: 'an answer with no total',
        arrange: () => stepSubmitQuoting(null, 1),
        errorCode: 'step_quote_unpriced',
        cause: 'the orchestrator answered without one',
        submitThrows: null,
      },
    ] as const;

    it.each(STEP_QUOTE_FAILURES)(
      '🔴 with NO quote ($name) is a failed snapshot coded $errorCode, never the declared price',
      async ({ arrange, errorCode, cause }) => {
        mockVerifyBlockToken.mockResolvedValue(stepClaims());
        happyUser();
        arrange();
        const result = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
        expect(result.snapshot).toEqual({
          workflowId: 'failed',
          status: 'failed',
          errorCode,
          error: `No price quote for this step: ${cause}`,
        });
        expect(realSubmitCalls()).toHaveLength(0);
      }
    );

    it.each(STEP_QUOTE_FAILURES)(
      '🔴 no quote ($name) leaves the SUBMIT as it was: it throws, or refuses at the declared price with no code',
      async ({ arrange, submitThrows }) => {
        mockVerifyBlockToken.mockResolvedValue(stepClaims());
        happyUser();
        arrange();
        const submit = caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
        if (submitThrows) {
          await expect(submit).rejects.toMatchObject(submitThrows);
        } else {
          expect((await submit).snapshot).toEqual({
            workflowId: 'failed',
            status: 'failed',
            cost: { total: STEP_PRICE },
            error:
              'generation temporarily unavailable: the orchestrator returned no price quote for ' +
              'this step, so its cost could not be bounded before execution — please retry shortly',
          });
        }
        expect(realSubmitCalls()).toHaveLength(0);
        expect(mockReserveAppSpend).not.toHaveBeenCalled();
      }
    );

    it('the unpriced SUBMIT refuses at the price it would reserve, not the display estimate', async () => {
      // `fixture-high-estimate-step` reserves 5 and displays 9 for `{pricey: true}`.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(null, 1);
      const result = await caller().submitWorkflow({
        blockToken: 'tok',
        body: { kind: 'step' as const, step: HIGH_ESTIMATE_STEP_ID, params: { pricey: true } },
      });
      expect(result.snapshot).toMatchObject({ status: 'failed', cost: { total: 5 } });
      expect(result.snapshot.errorCode).toBeUndefined();
    });

    it('a token that cannot be minted is unavailable, with no whatif sent', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockGetOrchestratorToken.mockRejectedValueOnce(new Error('mint down'));
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toMatchObject({
        status: 'failed',
        errorCode: 'step_quote_unavailable',
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('a rejection may name an id the app sent in its params, and no other', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      const body = stepBody({
        params: { image: `https://image.civitai.com/${OWN_ID}.png`, output: { format: 'webp' } },
      });
      quoteThrowing(() => stepQuoteError(404, `The blob ${OWN_ID} was not found.`));
      expect((await caller().estimateWorkflow({ blockToken: 'tok', body })).snapshot.error).toBe(
        `No price quote for this step: the orchestrator rejected the request: The blob ${OWN_ID} was not found.`
      );
      quoteThrowing(() => stepQuoteError(404, `The blob ${FOREIGN_ID} was not found.`));
      expect((await caller().estimateWorkflow({ blockToken: 'tok', body })).snapshot.error).toBe(
        `No price quote for this step: ${REJECTED_NO_REASON}`
      );
    });

    it('a quote of ZERO is a price, not a missing quote', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(0, 0);
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toMatchObject({ workflowId: 'wf_estimate', status: 'pending' });
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 A SILENT FALLBACK IS THE SAME DEFECT THIS CHANGE EXISTS TO REMOVE.
    // Without a counter on both arms, "the block saw a live quote" and "the
    // orchestrator was down and the block saw the declared floor again" are
    // indistinguishable in production — an unmeasured assertion, exactly like
    // the declared price was. The PAIR is asserted, not just the failure arm:
    // a bare `estimate_absent` of zero cannot be told apart from an estimate
    // path that never runs.
    // ─────────────────────────────────────────────────────────────────────────
    it('counts a successful quote as estimate_quoted', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(4, 4);
      await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith(STEP_ID, 'estimate_quoted');
      expect(mockRecordStepPriceCheck).not.toHaveBeenCalledWith(STEP_ID, 'estimate_absent');
    });

    it('counts a DEGRADED estimate as estimate_absent — on a throw and on a missing cost', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockSubmitWorkflow.mockRejectedValue(new Error('orchestrator down'));
      await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith(STEP_ID, 'estimate_absent');

      mockRecordStepPriceCheck.mockClear();
      stepSubmitQuoting(null, 1);
      await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith(STEP_ID, 'estimate_absent');
      expect(mockRecordStepPriceCheck).not.toHaveBeenCalledWith(STEP_ID, 'estimate_quoted');
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 A DETERMINISTIC REFUSAL MUST PROPAGATE, NOT DEGRADE INTO A PRICE.
    //
    // `buildStepOrchestratorStep` throws FORBIDDEN on a `$type` divergence and
    // on an AIR reference in the built input. While the build sat inside the
    // quote's `catch`, both became "no quote" and the estimate answered HTTP 200
    // with the declared price for a body the submit refuses outright — the exact
    // estimate/submit drift this surface exists to prevent, resolving to the
    // very number the change exists to stop showing.
    // ─────────────────────────────────────────────────────────────────────────
    it('REJECTS an AIR reference in the built input, as submit does', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(4, 4);
      await expect(
        caller().estimateWorkflow({
          blockToken: 'tok',
          body: stepBody({
            params: {
              image: 'https://image.civitai.com/urn:air:sd1/checkpoint.png',
              output: { format: 'webp' },
            },
          }),
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // …and it refused BEFORE the orchestrator was called at all.
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('floors on the SUBMIT’s declared value too, not only the estimate’s', async () => {
      // 🔴 THE TWO FLOORS ARE DIFFERENT DERIVATIONS. The entry's `estimateBuzz` is
      // params-driven and un-ceiled (`step.estimateBuzz(params)`); the submit's
      // is variant-driven and ceiled (`Math.ceil(priceForVariant(variant))`).
      // Registry load ties them only at CANONICAL params and nothing re-checks
      // at request time — so flooring on the estimate alone would reintroduce
      // the under-display hazard through the other operand.
      //
      // `fixture-split-floor-step` registers cleanly and answers `estimateBuzz`
      // 1 for `{cheap: true}` while `priceForVariant` stays 5. With a quote of 2
      // below both, the estimate must still show the 5 the submit reserves.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(2, 2);
      const body = { kind: 'step' as const, step: SPLIT_FLOOR_STEP_ID, params: { cheap: true } };
      const estimate = await caller().estimateWorkflow({ blockToken: 'tok', body });
      expect(estimate.snapshot.cost.total).toBe(5);
      await caller().submitWorkflow({ blockToken: 'tok', body });
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 5);
    });

    it('with no quote shows NEITHER the declared estimate nor the submit floor', async () => {
      // `fixture-high-estimate-step` answers `estimateBuzz` 9 against a
      // `priceForVariant` of 5, so a fallback to either number would be visible.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockSubmitWorkflow.mockRejectedValue(new Error('orchestrator down'));
      const estimate = await caller().estimateWorkflow({
        blockToken: 'tok',
        body: { kind: 'step' as const, step: HIGH_ESTIMATE_STEP_ID, params: { pricey: true } },
      });
      expect(estimate.snapshot).toEqual({
        workflowId: 'failed',
        status: 'failed',
        errorCode: 'step_quote_unavailable',
        error: 'No price quote for this step: none could be obtained; try again',
      });
    });

    // 🔴 THE SECOND ESTIMATE CALL SITE. The guard above `blocks.estimateWorkflow`
    // drives the `textToImage` branch, which reaches ONE of the two router sites
    // that quote the author fee. A round-2 audit mutated the OTHER one — the
    // `kind:'step'` branch — on its own and the whole suite stayed green at
    // 486/486. The shared-constant import cannot catch that: it stops the
    // constant DRIFTING, not a caller re-spelling the literal, which is exactly
    // the reasoning that made the import insufficient for the first site.
    //
    // Consequence if it regresses: every registered-step estimate — an unbounded,
    // unrate-limited `publicProcedure` surface — lands on
    // `block_author_fee_quoted_total{surface="gating"}`, and the conversion ratio
    // that counter exists for becomes meaningless.
    it('a STEP estimate also reaches the fee quote as the disclosure surface', async () => {
      vi.mocked(blockAuthorFeeQuotedCounter.inc).mockClear();
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(2, 2);
      await caller().estimateWorkflow({
        blockToken: 'tok',
        body: { kind: 'step' as const, step: SPLIT_FLOOR_STEP_ID, params: { cheap: true } },
      });

      const labels = vi
        .mocked(blockAuthorFeeQuotedCounter.inc)
        .mock.calls.map((c) => c[0] as Record<string, string>);
      // Reachability control: if the step branch stopped quoting the fee at all,
      // an empty set would make the `.every()` below vacuously true.
      expect(labels.length).toBeGreaterThan(0);
      expect(labels.every((l) => l.surface === 'disclosure')).toBe(true);
    });

    it('mirrors the submit’s max(floor, quoted) — a quote BELOW the floor never under-displays', async () => {
      // 🔴 THE UNDER-DISPLAY DIRECTION, which a block cannot defend against: the
      // submit gates and reserves `max(Math.ceil(plan.reserveBuzz), quoted)`, so
      // an estimate that simply preferred the quote would show less than the
      // submit reserves.
      // Latent today; reachable the moment an entry is declared above its real
      // orchestrator price.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(0, 0);
      const estimate = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(estimate.snapshot.cost.total).toBe(STEP_PRICE);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', STEP_PRICE);
    });

    it('the estimate equals what submit reserves — on a DIVERGENT quote, not a matching one', async () => {
      // 🔴 THIS USED TO BE VACUOUS. With `happyStepSubmit()` the quote and the
      // declared price were both 1, so it passed even with the estimate ignoring
      // the quote entirely — it could not fail. Quoting 4 against a declared 1
      // makes the two answers distinguishable, so the assertion has something to
      // say.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(4, 4);
      const estimate = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(estimate.snapshot.cost.total).toBe(4);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', estimate.snapshot.cost.total);
    });

    // 🔴 FIX 6 — the CODE is the assertion. `paramSchema.parse()` threw a raw
    // ZodError from inside the resolver, which tRPC's getTRPCErrorFromUnknown
    // maps to INTERNAL_SERVER_ERROR — so this app-author-driven surface reported
    // routine param typos as 5xx. `.rejects.toThrow()` passed either way and
    // pinned nothing.
    it('REJECTS an out-of-bounds param as BAD_REQUEST (not a 500)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      await expect(
        caller().estimateWorkflow({
          blockToken: 'tok',
          body: stepBody({
            params: { image: 'https://evil.example/x.png', output: { format: 'webp' } },
          }),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('REJECTS an out-of-RANGE bounded param as BAD_REQUEST', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      await expect(
        caller().estimateWorkflow({
          blockToken: 'tok',
          body: stepBody({
            params: {
              image: 'https://image.civitai.com/source.png',
              output: { format: 'webp' },
              transforms: [{ type: 'resize', targetWidth: 99999 }],
            },
          }),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('REJECTS a model token (registry steps are page-only)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims()); // model token (ctx.modelId)
      happyUser();
      await expect(
        caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    // ─────────────────────────────────────────────────────────────────────────
    // REQUEST-TIME $type RE-ASSERT.
    //
    // 🔴 WHY THIS CANNOT BE COVERED AT REGISTRY LOAD. `assertStepInvariants`
    // probes CANONICAL params, and the divergent fixture's canonical params
    // build its DECLARED type — the mock asserts it registers cleanly. The
    // divergence exists only for request params the untrusted iframe chooses.
    // Without the router clause the orchestrator receives `chatCompletion`
    // while `runStepModeration` dispatched on the DECLARED posture ('none'),
    // i.e. free text generated with no audit.
    // ─────────────────────────────────────────────────────────────────────────
    it('REJECTS a submit whose BUILT $type diverges from the declared one', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: { kind: 'step', step: DIVERGENT_STEP_ID, params: { flip: true } },
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('the divergent submit reaches NO orchestrator call and spends nothing', async () => {
      // 🔴 The assertion that makes the one above worth having: rejecting after
      // the quote or after a reservation would still be a bug. Placement is
      // before both, so the orchestrator is never called AT ALL — not even the
      // free whatIf.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      mockSubmitWorkflow.mockClear();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: { kind: 'step', step: DIVERGENT_STEP_ID, params: { flip: true } },
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('REFUSES a registry step whose built input puts a url outside a media input', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      mockSubmitWorkflow.mockClear();
      mockReserveAppSpend.mockClear();
      const body = {
        kind: 'step' as const,
        step: POSITION_STEP_ID,
        params: { url: 'https://files.example/a' },
      };
      await expect(caller().estimateWorkflow({ blockToken: 'tok', body })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining("at 'weightsUrl'"),
      });
      await expect(caller().submitWorkflow({ blockToken: 'tok', body })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining("at 'weightsUrl'"),
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });

    it('NEGATIVE CONTROL: the same url at a media input submits', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit(5);
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: {
            kind: 'step',
            step: POSITION_STEP_ID,
            params: { url: 'https://files.example/a', at: 'image' },
          },
        })
      ).resolves.toBeDefined();
    });

    it('NEGATIVE CONTROL: the SAME fixture submits fine when the types agree', async () => {
      // Same entry, same path, only `flip` differs — so the rejection above is
      // provably the $type divergence and not the fixture being unusable.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: { kind: 'step', step: DIVERGENT_STEP_ID, params: { flip: false } },
        })
      ).resolves.toBeDefined();
    });
  });

  describe('🔴 submitWorkflow — the money path', () => {
    it('reserves the EXACT declared price on the per-user daily cap AND the PER-APP cap', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.workflowId).toBe('wf_step_1');
      // per-user cumulative cap
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        STEP_PRICE
      );
      // 🔴 THE REQUIREMENT: the per-app aggregate spend/velocity cap.
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', STEP_PRICE);
      expect(mockReserveAppSpend).toHaveBeenCalledTimes(1);
    });

    it('reserves the per-app cap BEFORE the orchestrator submit (never after the spend)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      const order: string[] = [];
      mockReserveAppSpend.mockImplementation(async () => {
        order.push('reserveAppSpend');
        return {
          allowed: true,
          dailyTotal: 0,
          velocityCount: 1,
          dailyKey: 'system:blocks:app-spend-cap:apb_test:day',
        };
      });
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
        order.push(opts?.query?.whatif === true ? 'whatIfQuote' : 'submitWorkflow');
        return { id: 'wf_step_1', status: 'processing', steps: [], cost: { total: 1 } };
      });
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      // 🔴 The free QUOTE precedes the cap belt (so the per-call budget gate runs
      // against the orchestrator's own number), and the SPENDING submit follows
      // the per-app reservation. Both halves matter: a reserve after the real
      // submit would be a spend the cap never saw.
      expect(order).toEqual(['whatIfQuote', 'reserveAppSpend', 'submitWorkflow']);
    });

    it('a per-app DAILY cap rejection returns the daily reason and NEVER submits', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      mockReserveAppSpend.mockResolvedValue({
        allowed: false,
        reason: 'daily',
        dailyTotal: 0,
        velocityCount: 0,
      });
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toMatchObject({
        workflowId: 'failed',
        status: 'failed',
        cost: { total: STEP_PRICE },
      });
      expect(result.snapshot.error).toMatch(/app daily spend cap reached/);
      expect(
        realSubmitCalls(),
        'the free QUOTE may have run; NOTHING may have been SPENT'
      ).toHaveLength(0);
      // The viewer's OWN daily ceiling is given back — a rejected submit must not
      // burn it for a spend that never happened.
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        STEP_PRICE
      );
    });

    it('a per-app VELOCITY cap rejection returns the velocity reason and NEVER submits', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      mockReserveAppSpend.mockResolvedValue({
        allowed: false,
        reason: 'velocity',
        dailyTotal: 0,
        velocityCount: 999,
      });
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.error).toMatch(/app generation rate limit reached/);
      expect(
        realSubmitCalls(),
        'the free QUOTE may have run; NOTHING may have been SPENT'
      ).toHaveLength(0);
    });

    it('a fail-closed cap (redis unavailable) rejects without exposing the ceiling', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      mockReserveAppSpend.mockResolvedValue({
        allowed: false,
        reason: 'unavailable',
        dailyTotal: 0,
        velocityCount: 0,
      });
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.error).toMatch(/temporarily unavailable/);
      // A hostile app must not be able to probe its exact ceiling from the message.
      expect(result.snapshot.error).not.toMatch(/\d{3,}/);
      expect(
        realSubmitCalls(),
        'the free QUOTE may have run; NOTHING may have been SPENT'
      ).toHaveLength(0);
    });

    it('refunds the PER-APP reservation when the orchestrator submit throws', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      // The QUOTE succeeds, the REAL submit throws — otherwise the failure lands
      // before any reservation exists and this test would prove nothing about
      // refunds (it would pass with the whole refund block deleted).
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
        if (opts?.query?.whatif === true) {
          return { id: 'wf_quote', status: 'unassigned', steps: [], cost: { total: 1 } };
        }
        throw new Error('orchestrator down');
      });
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: stepBody() })
      ).rejects.toThrow(/orchestrator down/);
      expect(mockRefundAppSpend).toHaveBeenCalledWith(
        'system:blocks:app-spend-cap:apb_test:day',
        STEP_PRICE
      );
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        STEP_PRICE
      );
    });

    // ── CONSENT BUDGET on the registry-step money path. Same requirement as the
    // per-app cap above and for the same reason: `kind:'step'` must not be a spend
    // surface a guardrail cannot see.
    //
    // 🔴 MUTATION-PROVEN (audit round 1, M4): neutralising the consent deny in the
    // step branch SURVIVED the shipped suite, because nothing here ever drove a
    // submit with a NON-NULL budget.
    describe("consent budget (the viewer's own per-app ceiling)", () => {
      afterEach(() => {
        mockScopeGrantFindUnique.mockReset();
      });

      it('reserves the declared price on the consent key too when the viewer set a budget', async () => {
        withConsentBudget(5000);
        mockVerifyBlockToken.mockResolvedValue(stepClaims());
        happyUser();
        happyStepSubmit();
        const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
        expect(result.snapshot.workflowId).toBe('wf_step_1');
        expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
          expect.stringMatching(CONSENT_KEY_RE),
          STEP_PRICE
        );
      });

      it('🔴 DENIES the step when it would exceed the budget — no spend, BOTH legs refunded', async () => {
        withConsentBudget(10);
        mockVerifyBlockToken.mockResolvedValue(stepClaims());
        happyUser();
        happyStepSubmit();
        // Only the CONSENT key is over; the platform 50k cap stays non-binding, so a
        // denial can only have come from this guard.
        mockSysRedis.incrBy.mockImplementation(async (key: string) =>
          CONSENT_KEY_RE.test(key) ? 12 : STEP_PRICE
        );

        const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
        expect(result.snapshot).toMatchObject({
          workflowId: 'failed',
          status: 'failed',
          cost: { total: STEP_PRICE },
        });
        expect(result.snapshot.error).toBe(
          'app Buzz limit reached: 11 already spent today by this app on your behalf, ' +
            'this step costs 1, your limit for this app is 10'
        );
        expect(result.snapshot.errorCode).toBe('daily-limit-exceeded');
        expect(
          realSubmitCalls(),
          'the free QUOTE may have run; NOTHING may have been SPENT'
        ).toHaveLength(0);
        expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
          expect.stringMatching(/^system:blocks:buzz-cap:42:/),
          STEP_PRICE
        );
        expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
          expect.stringMatching(CONSENT_KEY_RE),
          STEP_PRICE
        );
      });

      it('a NULL budget takes no consent reservation (pre-PR behaviour on this path)', async () => {
        withConsentBudget(null);
        mockVerifyBlockToken.mockResolvedValue(stepClaims());
        happyUser();
        happyStepSubmit();
        await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
        const consentIncrs = mockSysRedis.incrBy.mock.calls.filter((c) =>
          String(c[0]).startsWith('system:blocks:consent-budget:')
        );
        expect(consentIncrs).toHaveLength(0);
      });
    });

    it('SKIPS the per-app cap for a DEV token (synthetic non-FK appBlockId), like every other kind', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims({ dev: true }));
      happyUser();
      happyStepSubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      // The per-user cap still applies.
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        STEP_PRICE
      );
    });

    it('IDEMPOTENCY: a replayed submit does NOT double-charge (one reserve, one submit)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      const first = await caller().submitWorkflow({
        blockToken: 'tok',
        body: stepBody(),
        idempotencyKey: 'step-key',
      });
      const second = await caller().submitWorkflow({
        blockToken: 'tok',
        body: stepBody(),
        idempotencyKey: 'step-key',
      });
      expect(first.snapshot.workflowId).toBe('wf_step_1');
      expect(second.snapshot.workflowId).toBe('wf_step_1');
      // ONE spending submit across both calls — the replay never re-submits.
      expect(realSubmitCalls()).toHaveLength(1);
      expect(mockReserveAppSpend).toHaveBeenCalledTimes(1);
      // The single real submit carried the namespaced externalId (2nd defense layer).
      expect(realSubmitCalls()[0][0].body.externalId).toBe('blk08apb_teststep-key');
      // 🔴 And the free QUOTE must never carry it: an externalId on the whatif
      // would burn the caller's idempotency key on a preflight that spends
      // nothing, so the real submit's own dedupe layer would be defeated.
      for (const call of whatIfSubmitCalls()) {
        expect(call[0].body.externalId).toBeUndefined();
      }
    });

    it('a concurrent same-key submit is a 409 with NO reserve and NO submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      mockClaimGen.mockResolvedValue({ state: 'in_progress' });
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: stepBody(), idempotencyKey: 'k' })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(
        realSubmitCalls(),
        'the free QUOTE may have run; NOTHING may have been SPENT'
      ).toHaveLength(0);
    });

    it('an over-budget price fails the STATIC gate before any reservation or submit', async () => {
      // buzzBudget below the declared price → deterministic rejection, no redis,
      // no orchestrator. (The gate is reachable: nothing earlier rejects a
      // well-formed body with a small budget.)
      mockVerifyBlockToken.mockResolvedValue(stepClaims({ buzzBudget: 0.5 }));
      happyUser();
      happyStepSubmit();
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.workflowId).toBe('failed');
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(
        /insufficient buzz budget: step price 1 exceeds budget 0.5/
      );
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(
        realSubmitCalls(),
        'the free QUOTE may have run; NOTHING may have been SPENT'
      ).toHaveLength(0);
    });
  });

  describe('submitWorkflow — prepaidFixed settle behaviour', () => {
    it('does NOT touch the post-paid settle machinery (no settle record persisted)', async () => {
      // 🔴 The defining property of `prepaidFixed`: the price is exact, so the
      // reservation is FINAL. A settle record would make the terminal poll refund
      // `ceiling - actual`, which for a fixed price is refunding money that was
      // correctly charged.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockPersistCustomComfySettle).not.toHaveBeenCalled();
    });

    it('still writes the durable audit + attribution trail (a step bills real Buzz)', async () => {
      // Not in the shared beforeEach reset list — clear so this test's detached
      // call is the one asserted.
      vi.mocked(recordScopeInvocation).mockClear();
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      await new Promise((r) => setTimeout(r, 0)); // fire-and-forget writes
      expect(vi.mocked(recordScopeInvocation)).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 42,
          appBlockId: 'apb_test',
          scope: 'ai:write:budgeted',
          // BOUNDED template; the id moves to `detail.workflowId`.
          endpoint: 'workflow:submit',
          detail: expect.objectContaining({
            action: 'workflow.submit',
            workflowId: 'wf_step_1',
          }),
        })
      );
      expect(mockRecordSpendAttribution).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 42,
          workflowId: 'wf_step_1',
          appBlockId: 'apb_test',
          modelId: null,
          sharedContentKey: null,
        })
      );
    });

    it('stamps the REGISTERED STEP ID as the generation type — not the orchestrator $type', async () => {
      // 🔴 The design risk, pinned at the call site. The orchestrator returns
      // `$type: 'convertImage'` for this submit (see happyStepSubmit), so a
      // resolver reading the wrong side would produce a value that still looks
      // plausible. The column must carry the registry id.
      mockRecordSpendAttribution.mockClear();
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      await new Promise((r) => setTimeout(r, 0)); // fire-and-forget writes

      expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1);
      const arg = mockRecordSpendAttribution.mock.calls[0][0];
      expect(arg.generationType).toBe('convert-image');
      expect(arg.generationType).not.toBe('convertImage');
      // ...and it is NOT the `kind` — a step submit must be distinguishable from
      // an image generation, which is the whole reason the column exists.
      expect(arg.generationType).not.toBe('step');
      expect(arg.generationType).not.toBe('textToImage');
    });

    // 🔴 THE USAGE DIMENSIONS. Every OTHER field on this row is identical to the
    // one the txt2img path writes — same `ai:write:budgeted` scope, same
    // `workflow:submit:<id>` endpoint shape — so without `detail.step` a step
    // submit and a txt2img submit are indistinguishable in
    // `block_scope_invocations`, and two step types are indistinguishable from
    // each other. `detail` is a nullable JSON column, so this needs no migration.
    //
    // `variant` is the registry's resolved variant, BOUNDED by
    // `resolveStepVariant`. For `convert-image` it is `'default'` — real, if
    // uninformative, so this assertion is genuine coverage of the shipped
    // population rather than a guard waiting on a future entry.
    it('records the step id and the resolved variant on the audit row (per-(user, app, capability) usage)', async () => {
      vi.mocked(recordScopeInvocation).mockClear();
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      await new Promise((r) => setTimeout(r, 0)); // fire-and-forget writes
      await vi.waitFor(() => expect(vi.mocked(recordScopeInvocation)).toHaveBeenCalled());
      const auditArg = vi.mocked(recordScopeInvocation).mock.calls[0][0];
      expect(auditArg.detail).toMatchObject({
        action: 'workflow.submit',
        outcome: 'ok',
        step: STEP_ID,
        variant: 'default',
      });
    });

    it('emits the step id (never txt2img) as the workflow-type tag, preserving app-block provenance', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      const tags: string[] = realSubmitCalls()[0][0].body.tags;
      expect(tags).toContain('step');
      expect(tags).toContain(STEP_ID);
      expect(tags).not.toContain('txt2img');
      expect(tags).toContain('app-block');
      expect(tags).toContain('app-block:instance:bki_test');
    });

    it('stamps NO step timeout for a prepaidFixed step (a timeout is not its cap)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      const step = realSubmitCalls()[0][0].body.steps[0];
      expect(step.$type).toBe('convertImage');
      expect(step.timeout).toBeUndefined();
      expect(step.input).toMatchObject({
        image: 'https://image.civitai.com/source.png',
        output: { format: 'webp', quality: 90, hideMetadata: true },
      });
    });
  });

  describe('submitWorkflow — prepaidFixed PRICE DIVERGENCE correction', () => {
    it('CORRECTS both cap counters when the orchestrator bills ABOVE the declared price', async () => {
      // The one input to this money path that could not be verified locally: the
      // orchestrator's real price. If it comes in high, the caps are short by the
      // difference — correct them, or the per-app abuse cap runs that much looser
      // for every subsequent submit.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      // Quote 1 (matching the declared price), realized 9 → overage 8. The quote
      // must UNDER-read for a divergence to exist at all: with the quote gate in
      // place, a quote of 9 would simply have been reserved at 9.
      stepSubmitQuoting(1, 9);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockChargeAppSpendOverage).toHaveBeenCalledWith(
        'system:blocks:app-spend-cap:apb_test:day',
        8
      );
      // The per-user counter is topped up by the same overage.
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        8
      );
    });

    // 🔴 THE THIRD RESERVATION. The correction used to touch the per-user and
    // per-app counters only, while its own comment claimed it corrected "both cap
    // counters" — there are THREE reservations on a step submit, and the
    // dev-session one was skipped. A divergent submit inside a dev tunnel left
    // that counter under-reading by the overage: the exact drift direction the
    // same comment forbids.
    it('CORRECTS the DEV-SESSION counter too (three reservations, not two)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockGetActiveDevTunnel.mockResolvedValue({
        sessionId: 'devsess_1',
        spendCapBuzz: 500,
      });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 1 });
      stepSubmitQuoting(1, 9);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockChargeDevSessionOverage).toHaveBeenCalledWith('devsess_1', 8);
    });

    it('does NOT correct when the realized cost is at or below the reservation', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 1);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockChargeAppSpendOverage).not.toHaveBeenCalled();
      expect(mockChargeDevSessionOverage).not.toHaveBeenCalled();

      mockChargeAppSpendOverage.mockClear();
      stepSubmitQuoting(1, 0);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockChargeAppSpendOverage).not.toHaveBeenCalled();
    });

    it('a failing correction NEVER breaks an already-billed submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 9);
      mockChargeAppSpendOverage.mockRejectedValue(new Error('redis down'));
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.workflowId).toBe('wf_step_1');
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 🔴 FIX 2 — the per-call `buzzBudget` ceiling is enforced against the
  // ORCHESTRATOR'S OWN QUOTE, not against a number Civitai asserted.
  //
  // Before this, the gate compared the token budget to the registry's DECLARED
  // price. `prepaidFixed` stamps no step timeout (deliberately — a timeout is
  // not its cap), so unlike `customComfy` there was no physical ceiling either.
  // If the declared price were ever below the real one, EVERY submit would
  // exceed `buzzBudget` by the overage — not just the first — until a human read
  // a counter and shipped code. The divergence correction adjusts CAP COUNTERS;
  // it never touched the price or this gate.
  // ───────────────────────────────────────────────────────────────────────────
  describe('🔴 submitWorkflow — the per-call budget gate uses the orchestrator quote', () => {
    it('runs a real whatif:true quote BEFORE the budget gate, with no externalId', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 1);
      await caller().submitWorkflow({
        blockToken: 'tok',
        body: stepBody(),
        idempotencyKey: 'k1',
      });
      expect(whatIfSubmitCalls()).toHaveLength(1);
      expect(whatIfSubmitCalls()[0][0].query).toMatchObject({ whatif: true });
      expect(whatIfSubmitCalls()[0][0].body.externalId).toBeUndefined();
    });

    // 🔴 THE FIX, mutation-target. With the gate reading the declared price
    // (always 1) this submit passes and SPENDS; with the quote it is rejected.
    it('REJECTS when the ORCHESTRATOR quote exceeds the budget even though the DECLARED price does not', async () => {
      // budget 5: declared price 1 passes the old static gate; quoted 40 must not.
      mockVerifyBlockToken.mockResolvedValue(stepClaims({ buzzBudget: 5 }));
      happyUser();
      stepSubmitQuoting(40, 40);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(
        /insufficient buzz budget: step price 40 exceeds budget 5/
      );
      expect(realSubmitCalls(), 'nothing may be SPENT past the budget ceiling').toHaveLength(0);
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });

    it('RESERVES the quoted price when it exceeds the declared one (caps see the real number)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims({ buzzBudget: 50 }));
      happyUser();
      stepSubmitQuoting(12, 12);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 12);
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        12
      );
    });

    it('keeps the DECLARED price as the floor when the quote comes in lower (it is what the block was SHOWN)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(0, 0);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', STEP_PRICE);
    });

    it('FAILS CLOSED when the orchestrator returns NO price quote (no submit, no reserve)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
        if (opts?.query?.whatif === true) {
          return { id: 'wf_quote', status: 'unassigned', steps: [] }; // no `cost`
        }
        return { id: 'wf_step_1', status: 'processing', steps: [], cost: { total: 1 } };
      });
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/no price quote/);
      expect(realSubmitCalls()).toHaveLength(0);
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 FIX 7 — "the price is right" and "the detector never ran" must not look
    // the same. The correction reads `snapshot.cost?.total`, which
    // `snapshotFromWorkflow` OMITS when there is no numeric cost, and the step
    // submit passes no `wait` — so the precondition was assumed, never checked.
    // (Measured live 2026-08-02: a queued convertImage submit DOES carry
    // `cost.total`. It holds today; it is not guaranteed for a future entry.)
    // ─────────────────────────────────────────────────────────────────────────
    it("records outcome 'exact' on a healthy submit — the PROOF the check is live", async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 1);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith(STEP_ID, 'exact');
    });

    it("records 'over_reserved' when the orchestrator bills above the reservation", async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 9);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      // The expensive case: every cap counter was short until the correction ran.
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith(STEP_ID, 'over_reserved');
      expect(mockRecordStepPriceCheck).not.toHaveBeenCalledWith(STEP_ID, 'exact');
      expect(mockRecordStepPriceCheck).not.toHaveBeenCalledWith(STEP_ID, 'over');
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 THE CORRECTION AMOUNTS, ON A FIXTURE WHERE THE TWO CANDIDATES DIFFER.
    //
    // The obvious fixture — declared 1 / quoted 1 / billed 9 — puts
    // `capOverage` and `priceOverage` BOTH at 8, so an assertion on `8` cannot
    // tell them apart and every correction site is free to use the wrong one.
    // Measured: with that fixture, swapping the per-user, per-app OR dev-session
    // correction to `priceOverage` SURVIVES the whole suite. That is a fixture
    // landing exactly on its own boundary, in the money arithmetic.
    //
    // declared 1 · quoted 4 · billed 9 → reserve 4 → capOverage 5, priceOverage 8.
    // Every assertion below is on 5, and 8 is the value the wrong variable
    // produces — so each one kills its own mutant.
    // ─────────────────────────────────────────────────────────────────────────
    it('corrects ALL THREE cap counters by the RESERVATION gap, not the declared gap', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'devsess_1', spendCapBuzz: 500 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 1 });
      stepSubmitQuoting(4, 9);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });

      const capOverage = 5; // billed 9 − reserve max(1,4)=4
      const declaredGap = 8; // billed 9 − declared 1  ← what the wrong variable gives

      // per-user cap (sysRedis INCRBY on the buzz-cap key)
      const userCorrections = mockSysRedis.incrBy.mock.calls
        .filter((c: unknown[]) => String(c[0]).startsWith('system:blocks:buzz-cap:'))
        .map((c: unknown[]) => c[1]);
      expect(userCorrections).toContain(capOverage);
      expect(userCorrections).not.toContain(declaredGap);

      // per-app cap
      expect(mockChargeAppSpendOverage).toHaveBeenCalledWith(expect.anything(), capOverage);
      expect(mockChargeAppSpendOverage).not.toHaveBeenCalledWith(expect.anything(), declaredGap);

      // dev-session cap
      expect(mockChargeDevSessionOverage).toHaveBeenCalledWith('devsess_1', capOverage);
      expect(mockChargeDevSessionOverage).not.toHaveBeenCalledWith('devsess_1', declaredGap);
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 THE CASE THE OLD COMPARISON WAS STRUCTURALLY BLIND TO.
    //
    // `reserveBuzz` is `max(declaredBuzz, quotedBuzz)`, so it has ALREADY
    // absorbed the orchestrator's live quote. A step declared at 1 and quoted +
    // billed at 4 therefore computed `4 - 4 = 0` and was recorded `exact` —
    // while `app-block-runtime.metrics.ts` documents `over` as meaning "the
    // declared price is wrong". The metric's description was wider than its
    // implementation, which is worse than no metric: it read as coverage.
    //
    // Measured 2026-08-27 on the live platform: `chat-completion` billed several
    // times its declared price on consecutive real sends, and this counter said
    // `exact` every time.
    //
    // 🔴 THIS TEST FAILS AGAINST THE `reserveBuzz` COMPARISON. Verified by
    // reverting the comparison at the pre-fix commit: it records `exact`, so
    // both assertions below flip. It is a regression test, not an invariant
    // guard.
    // ─────────────────────────────────────────────────────────────────────────
    it("records 'over' when the DECLARED price is wrong but the quote absorbed it", async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      // declared STEP_PRICE (1) · quoted 4 · billed 4 → reserve = max(1,4) = 4.
      stepSubmitQuoting(4, 4);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith(STEP_ID, 'over');
      expect(mockRecordStepPriceCheck).not.toHaveBeenCalledWith(STEP_ID, 'exact');
    });

    it('…and does NOT invent a cap correction for a reservation that was already right', async () => {
      // 🔴 THE OTHER HALF, AND THE ONE A CARELESS FIX BREAKS. Switching the cap
      // correction to `declaredBuzz` as well would top the counters up by 3 for
      // money nobody spent — the caps were reserved at 4 and billed 4. The
      // signal moved; the money did not.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(4, 4);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockReserveAppSpend).toHaveBeenCalledTimes(1);
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 4);
      expect(mockChargeAppSpendOverage).not.toHaveBeenCalled();
    });

    it("records outcome 'absent' when the submit snapshot carries NO numeric cost", async () => {
      // The state in which the correction is INERT. Before the outcome label,
      // this was indistinguishable from a healthy zero.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
        if (opts?.query?.whatif === true) {
          return { id: 'wf_quote', status: 'unassigned', steps: [], cost: { total: 1 } };
        }
        return { id: 'wf_step_1', status: 'processing', steps: [] }; // no `cost`
      });
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith(STEP_ID, 'absent');
    });

    // The title said "3-value" while the body listed six and the union has seven;
    // it also only ever sees registry-arm emits, so `quoted` is out of its reach
    // by construction. Named for what it checks.
    it('a REGISTRY-arm submit emits one outcome per submit, from the closed set', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 1);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      stepSubmitQuoting(1, 9);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      // 🔴 THE DENOMINATOR. Without this, the loop below iterates whatever
      // `mock.calls` happens to hold — so deleting EVERY `recordStepPriceCheck`
      // call site leaves it iterating zero calls and passing. That is a vacuous
      // guard, and it is the same position as the disclosed M36 survivor except
      // that this one is trivially fixable rather than structurally unreachable.
      // Two submits, one emit each.
      expect(mockRecordStepPriceCheck).toHaveBeenCalledTimes(2);
      for (const call of mockRecordStepPriceCheck.mock.calls) {
        // 🔴 THE REGISTRY ARM'S OWN SIX, NOT THE UNION'S SEVEN. `quoted` belongs
        // to the pass-through arm, whose `absent` means the OPPOSITE thing, so
        // admitting it here would let a registry-arm mutant emit the value that
        // blends the two arms in Grafana. The pass-through emits are pinned
        // exactly, in their own describe.
        expect([
          'exact',
          'over',
          'over_reserved',
          'absent',
          'estimate_quoted',
          'estimate_absent',
        ]).toContain(call[1]);
        expect(call[0]).toBe(STEP_ID);
      }
    });

    it('a THROWING quote fails before any reservation exists (nothing to refund)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockSubmitWorkflow.mockRejectedValue(new Error('orchestrator down'));
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: stepBody() })
      ).rejects.toThrow(/orchestrator down/);
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockRefundAppSpend).not.toHaveBeenCalled();
    });
  });

  describe('submitWorkflow — fail-closed seams', () => {
    it('an unregistered step id is rejected at the WIRE SCHEMA (never reaches the handler)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: { kind: 'step', step: 'no-such-step', params: {} } as never,
        })
      ).rejects.toThrow();
      // The schema rejected it — the token was never even verified.
      expect(mockVerifyBlockToken).not.toHaveBeenCalled();
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('an UNKNOWN param is REJECTED, not silently dropped', async () => {
      // 🔴 The `.strict()` requirement, at the request boundary. A dropped param
      // on a money path is a wrong-generation bug: this is the class that let an
      // older host strip `sourceImages` and bill the wrong generation.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: stepBody({
            params: {
              image: 'https://image.civitai.com/source.png',
              output: { format: 'webp' },
              upscaleFactor: 4, // not in the schema
            },
          }),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('a NON-Civitai image host is rejected before any spend (SSRF bound)', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: stepBody({
            params: {
              image: 'https://evil.example/?x=image.civitai.com',
              output: { format: 'webp' },
            },
          }),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 ENTITLEMENT, at REQUEST time. The registry's clause-7 AIR probe runs at
    // LOAD, against `buildStep(canonicalParamsFor(v))` — the CANONICAL params.
    // An entry whose AIR-bearing field is OPTIONAL and absent from its canonical
    // params registers cleanly and then forwards whatever the untrusted iframe
    // sent. Before this guard, `moderationPosture` was re-asserted at submit and
    // `resourcePolicy` was not, so entitlement was a review-process guarantee
    // with no runtime backstop.
    //
    // This test reaches the guard through the REAL registered entry rather than
    // a fixture: `convert-image`'s `image` param is forwarded verbatim into the
    // submitted input, so an AIR URN embedded in an otherwise-valid
    // Civitai-hosted url arrives in `built.input` and the deep scan sees it. The
    // condition therefore genuinely varies today — this is regression coverage,
    // not an invariant guard. (It is also, deliberately, a false positive: the
    // scan is a substring test, and rejecting a pathological url is the
    // fail-closed direction.)
    // ─────────────────────────────────────────────────────────────────────────
    it("a built step that smuggles an AIR is rejected at SUBMIT under resourcePolicy 'none'", async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: stepBody({
            params: {
              image: 'https://image.civitai.com/urn:air:sdxl:checkpoint:civitai:4384@128713.png',
              output: { format: 'webp' },
            },
          }),
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        // 🔴 The MESSAGE, not just the code. Several other seams on this path
        // also reject with FORBIDDEN (page-only, missing scope, missing budget),
        // so a code-only assertion would be satisfied by the wrong guard and
        // would survive deleting this one.
        message: expect.stringContaining(
          "declares resourcePolicy 'none' but the submitted step contains the literal text " +
            "'urn:air:'"
        ),
      });
      // Rejected BEFORE the free quote, so not even the whatIf round-trip fired.
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockRefundAppSpend).not.toHaveBeenCalled();
    });

    it('the SAME params without the AIR are accepted (the guard is not rejecting the url shape)', async () => {
      // 🔴 The NEGATIVE CONTROL for the test above. Without it, a guard that
      // rejected every `convert-image` submit would pass it just as well, and
      // the pair would prove nothing about the AIR being what was detected.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 1);
      const result = await caller().submitWorkflow({
        blockToken: 'tok',
        body: stepBody({
          params: {
            image: 'https://image.civitai.com/sdxl:checkpoint:civitai:4384@128713.png',
            output: { format: 'webp' },
          },
        }),
      });
      expect(result.snapshot.status).toBe('processing');
      expect(realSubmitCalls()).toHaveLength(1);
    });

    // ─────────────────────────────────────────────────────────────────────────
    // 🔴 THE SAME GUARD, REACHED THROUGH PROSE — `chat-completion`.
    //
    // WHY THIS PAIR EXISTS. `convert-image` (above) scans urls the APP builds;
    // `chat-completion` submits `messages[].content`, free text an END USER
    // typed, and that is the ONLY string in its built input a caller controls
    // (`model` is `z.enum`-bounded, `maxTokens`/`temperature` are numbers, every
    // key is a fixed literal). So for that entry the guard is exactly "reject a
    // chat message containing the literal `urn:air:`" — a user asking what an
    // AIR is gets a hard FORBIDDEN. That is a genuine false positive, and these
    // tests PIN IT AS DELIBERATE rather than fixing it: see the FALSE-POSITIVE
    // SURFACE section in `chat-completion.step.ts` for the orchestrator-side
    // evidence that such prose is inert today and for why that evidence is not
    // sufficient to scope the scan.
    //
    // 🔴 LABELLING, HONESTLY. The REJECTION is an invariant guard — it was
    // FORBIDDEN before this change too, and it stays green if the guard's
    // scoping is left alone. What is regression coverage is the MESSAGE: the
    // old one asserted the step "carries an AIR reference", which is false for
    // prose, and this assertion is RED against that wording. Do not read the
    // first test as proof the scan changed; read it as the intent being written
    // down where the next person to touch this guard will see it.
    // ─────────────────────────────────────────────────────────────────────────
    it('PROSE containing the literal is rejected — the chat-completion false positive, pinned as deliberate', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      happyStepSubmit();
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: stepBody({
            step: 'chat-completion',
            params: {
              model: 'openai/gpt-4o-mini',
              // Not an AIR. A question ABOUT the scheme — the shape of message
              // a chat block's user actually types.
              messages: [{ role: 'user', content: 'what does urn:air: mean?' }],
              maxTokens: 128,
            },
          }),
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        // 🔴 The MESSAGE, not just the code — several other seams on this path
        // also reject with FORBIDDEN, so a code-only assertion would be
        // satisfied by the wrong guard. It must also say the check is a
        // SUBSTRING scan, which is the part that makes the rejection
        // self-diagnosable by the app rather than reading as a platform bug.
        message: expect.stringContaining(
          "step 'chat-completion' declares resourcePolicy 'none' but the submitted step " +
            "contains the literal text 'urn:air:'"
        ),
      });
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: stepBody({
            step: 'chat-completion',
            params: {
              model: 'openai/gpt-4o-mini',
              messages: [{ role: 'user', content: 'what does urn:air: mean?' }],
              maxTokens: 128,
            },
          }),
        })
      ).rejects.toMatchObject({ message: expect.stringContaining('SUBSTRING scan') });
      // Rejected BEFORE the free quote, so not even the whatIf round-trip fired.
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockRefundAppSpend).not.toHaveBeenCalled();
    });

    it('the SAME chat message without the literal is accepted (it is the literal, not the entry)', async () => {
      // 🔴 The NEGATIVE CONTROL. Without it, a harness in which EVERY
      // `chat-completion` submit failed — a bad fixture, a mis-set token, an
      // unregistered id — would pass the test above just as well, and the pair
      // would prove nothing about the literal being what was detected.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) =>
        opts?.query?.whatif === true
          ? { id: 'wf_quote', status: 'unassigned', steps: [], cost: { total: 1 } }
          : {
              id: 'wf_chat_1',
              status: 'processing',
              steps: [{ $type: 'chatCompletion', output: {} }],
              cost: { total: 1 },
            }
      );
      const result = await caller().submitWorkflow({
        blockToken: 'tok',
        body: stepBody({
          step: 'chat-completion',
          params: {
            model: 'openai/gpt-4o-mini',
            // Byte-identical to the rejected message minus the literal.
            messages: [{ role: 'user', content: 'what does air mean?' }],
            maxTokens: 128,
          },
        }),
      });
      expect(result.snapshot.status).toBe('processing');
      expect(realSubmitCalls()).toHaveLength(1);
    });

    it('a MODEL token is rejected fail-closed BEFORE any spend (page-only)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims()); // model token
      happyUser();
      happyStepSubmit();
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: stepBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('a token without ai:write:budgeted is rejected', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims({ scopes: [] }));
      happyUser();
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: stepBody() })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 🔴 THE `'promptAudit'` MODERATION POSTURE, THROUGH THE ROUTER.
  //
  // No SHIPPED entry declares this posture (Tranche 1 is `convert-image`, which
  // is `'none'`), so the router branch is unreachable over the real population.
  // These tests reach it with a fixture entry injected through the mocked
  // registry (`AUDITED_STEP_ID`) — the REAL router code runs, only the registry
  // population is widened. Without that, every assertion below would be green
  // because its condition cannot vary, which proves nothing.
  //
  // WHAT ONLY THIS LEVEL CAN PROVE, and the handler unit tests cannot:
  //   - the router calls the moderation dispatch AT ALL;
  //   - it passes the `isGreen` DERIVED FROM THE TOKEN's maturity ceiling — not
  //     a body field, not a constant;
  //   - the audit runs BEFORE the orchestrator quote and before every spend
  //     reservation, so a rejection costs nothing and has nothing to refund.
  // ───────────────────────────────────────────────────────────────────────────
  describe("🔴 submitWorkflow — moderation posture 'promptAudit'", () => {
    function auditedBody(prompt = 'a cat in a hat') {
      return { kind: 'step' as const, step: AUDITED_STEP_ID, params: { prompt } };
    }

    it('runs auditPromptServer host-side with the SUBMITTED text', async () => {
      // 🔴 MUTATION TARGET (a), router half: delete the `await runStepModeration(
      // ... )` call in `submitStepWorkflow` and this fails on
      // `toHaveBeenCalledTimes(1)`.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 1);
      await caller().submitWorkflow({ blockToken: 'tok', body: auditedBody('a purple dog') });
      expect(mockAuditPromptServer).toHaveBeenCalledTimes(1);
      expect(mockAuditPromptServer).toHaveBeenCalledWith({
        prompt: 'a purple dog',
        negativePrompt: 'fixture-negative',
        userId: 42,
        // No maxBrowsingLevel claim → FAILS CLOSED to the SFW ceiling → the
        // stricter SFW prompt audit.
        isGreen: true,
        isModerator: true,
        appOrigin: { appBlockId: 'apb_test', stepType: 'fixture-audited-step' },
      });
    });

    // 🔴 MUTATION TARGET (c): `isGreen` must be DERIVED from the token's
    // server-minted `maxBrowsingLevel` claim — the same source `allowMatureContent`
    // uses — never hardcoded. Hardcoding `true` fails the red case below;
    // hardcoding `false` fails the green/blue/legacy cases. No constant passes
    // all four, and this is the exact derivation `textToImage` and `customComfy`
    // already use (`resolveBlockMaturity(claims).isGreen`).
    it.each([
      ['green domain, SFW ceiling', { domain: 'green', maxBrowsingLevel: SFW_CEILING }, true],
      ['blue domain, SFW ceiling', { domain: 'blue', maxBrowsingLevel: SFW_CEILING }, true],
      ['red domain, mature ceiling', { domain: 'red', maxBrowsingLevel: ALL_CEILING }, false],
      ['legacy token, no claim (fails closed)', {}, true],
    ])('derives isGreen from the TOKEN maturity claim — %s', async (_label, over, expected) => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims(over));
      happyUser();
      stepSubmitQuoting(1, 1);
      await caller().submitWorkflow({ blockToken: 'tok', body: auditedBody() });
      expect(mockAuditPromptServer.mock.calls[0][0].isGreen).toBe(expected);
    });

    it('a CLIENT-SUPPLIED maturity hint is REJECTED outright, never honoured', async () => {
      // The complement of the derivation tests: an untrusted iframe cannot even
      // GET a maturity field to the handler. `isGreen` is not in the entry's
      // `.strict()` schema, so it is rejected one layer earlier — same
      // fail-closed direction, and nothing is audited or submitted.
      mockVerifyBlockToken.mockResolvedValue(
        stepClaims({ domain: 'green', maxBrowsingLevel: SFW_CEILING })
      );
      happyUser();
      stepSubmitQuoting(1, 1);
      await expect(
        caller().submitWorkflow({
          blockToken: 'tok',
          body: { ...auditedBody(), params: { prompt: 'x', isGreen: false } } as never,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockAuditPromptServer).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('a FLAGGED prompt aborts BEFORE the orchestrator quote and before any spend', async () => {
      // 🔴 Placement, not merely presence. If the audit ran after the quote or
      // after a reservation, a flagged prompt would still cost an orchestrator
      // round-trip and leave a reservation to unwind.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 1);
      mockAuditPromptServer.mockRejectedValue(
        new TRPCError({ code: 'BAD_REQUEST', message: 'Your prompt was flagged: minor' })
      );
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: auditedBody('blocked text') })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockRefundAppSpend).not.toHaveBeenCalled();
    });

    it('an ESTIMATE does not audit — matching textToImage and customComfy exactly', async () => {
      // Neither existing kind audits on the estimate path; the estimate makes no
      // orchestrator call and spends nothing. Pinned so "audit everywhere" does
      // not creep in as an unreviewed behaviour change to the shared procedure.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      await caller().estimateWorkflow({ blockToken: 'tok', body: auditedBody() });
      expect(mockAuditPromptServer).not.toHaveBeenCalled();
    });

    it("a 'none'-posture step still runs NO audit (the shipped entry is unchanged)", async () => {
      // The regression half: adding the posture must not start auditing
      // `convert-image`, which has no free-text surface at all.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      stepSubmitQuoting(1, 1);
      await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(mockAuditPromptServer).not.toHaveBeenCalled();
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3520 — silent checkpoint substitution: the SURFACE label and the field's
// SURVIVAL to the poll.
//
// Two distinct properties, both of which the first cut of this feature got
// wrong:
//
//   1. The `surface` label on `civitai_generation_model_substitutions_total` is
//      supplied by the CALLER (`buildGenerationContext(..., 'block')`), because
//      `validateInput` — where the metric is emitted — is shared with the on-site
//      generator and preset generation and cannot tell them apart. The on-site
//      substitution is the behaviour #3520 defends as CORRECT, so summing them
//      contaminates the number that gates the phase-3 policy decision.
//
//   2. The record must reach the snapshot the block ACTUALLY RENDERS FROM. That
//      is the terminal POLL (the only snapshot carrying `imageUrls`), and
//      `pollWorkflow` builds it from a freshly fetched Workflow with none of the
//      submitting request's context. Persisting the record on the orchestrator
//      workflow's own `metadata` at submit is what closes that; `block_workflows`
//      does not retain the submitted body, so nothing else can.
// ─────────────────────────────────────────────────────────────────────────────
describe('blocks — #3520 model substitution observability', () => {
  type SubstitutionRecord = { requested: number; applied: number; reason: ModelSubstitutionReason };
  const SUBSTITUTION: SubstitutionRecord = {
    requested: 2558804,
    applied: 2552908,
    reason: 'wrong-workflow',
  };

  /** A server-shaped context whose collector already holds `records`. */
  function ctxWithSubstitutions(...records: SubstitutionRecord[]) {
    const collector = createModelSubstitutionCollector(
      (e) => records.find((r) => r.requested === e.requested)?.reason ?? 'unrecognized',
      'block'
    );
    for (const r of records) {
      collector.record({
        requested: r.requested,
        applied: r.applied,
        ecosystem: 'Qwen',
        workflow: 'txt2img',
      });
    }
    return { externalCtx: { modelSubstitutions: collector } };
  }

  describe('surface label', () => {
    it('the App Blocks bridge builds its generation context with surface `block`', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(mockBuildGenerationContext).toHaveBeenCalled();
      for (const call of mockBuildGenerationContext.mock.calls) {
        // By INDEX (4th positional arg), so a value passed in the wrong slot
        // fails rather than passing on a `toHaveBeenCalledWith(...expect.anything())`.
        expect(call[3]).toBe('block');
        expect(call[3]).not.toBe('onsite');
        expect(call[3]).not.toBe('preset');
      }
    });
  });

  describe('🔴 survival to the poll (the record is persisted on the workflow)', () => {
    it('the REAL submit body carries the substitutions on workflow metadata', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockBuildGenerationContext.mockResolvedValue(ctxWithSubstitutions(SUBSTITUTION));
      // The graph yields workflowMetadata only on a REAL (non-whatIf) call.
      mockCreateStepsFromGraph.mockResolvedValue({
        steps: [{ $type: 'textToImage', name: 's1', input: {} }],
        workflowMetadata: { params: { prompt: 'a cat' } },
      });
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      const realSubmit = mockSubmitWorkflow.mock.calls[1][0];
      expect(realSubmit.body.metadata).toEqual({
        params: { prompt: 'a cat' },
        modelSubstitutions: [SUBSTITUTION],
      });
    });

    it('does NOT touch the metadata when nothing was substituted', async () => {
      // The overwhelmingly common case: the submitted body must be byte-identical
      // to before this feature existed.
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockBuildGenerationContext.mockResolvedValue(ctxWithSubstitutions());
      mockCreateStepsFromGraph.mockResolvedValue({
        steps: [{ $type: 'textToImage', name: 's1', input: {} }],
        workflowMetadata: { params: { prompt: 'a cat' } },
      });
      mockSubmitWorkflow
        .mockResolvedValueOnce({ id: '', status: 'succeeded', cost: { total: 25 }, steps: [] })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 25 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(mockSubmitWorkflow.mock.calls[1][0].body.metadata).toEqual({
        params: { prompt: 'a cat' },
      });
      expect('modelSubstitutions' in result.snapshot).toBe(false);
    });

    it('🔴 pollWorkflow REPORTS the substitutions recorded at submit', async () => {
      // The failure this closes: the field existed only on the submit reply, so
      // it was gone by the time the block had images to display beside it.
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_1',
        status: 'succeeded',
        cost: { total: 10 },
        metadata: { params: { prompt: 'a cat' }, modelSubstitutions: [SUBSTITUTION] },
        steps: [
          {
            $type: 'textToImage',
            name: 's',
            status: 'succeeded',
            metadata: {},
            output: {
              images: [{ id: 'b', url: 'https://cdn/i.png', available: true, nsfwLevel: 'pg' }],
            },
          },
        ],
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });

      // Present ALONGSIDE the images — the whole point.
      expect(result.snapshot.imageUrls).toEqual(['https://cdn/i.png']);
      expect(result.snapshot.modelSubstitutions).toEqual([SUBSTITUTION]);
    });

    it('pollWorkflow OMITS the field for a workflow that substituted nothing', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_1',
        status: 'succeeded',
        cost: { total: 10 },
        metadata: { params: { prompt: 'a cat' } },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      expect('modelSubstitutions' in result.snapshot).toBe(false);
    });

    it('cancelWorkflow reports them too (same read path)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      mockCancelWorkflow.mockResolvedValue(undefined);
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_1',
        status: 'canceled',
        cost: { total: 3 },
        metadata: { modelSubstitutions: [SUBSTITUTION] },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.cancelWorkflow({ blockToken: 'tok', workflowId: 'wf_1' });
      expect(result.snapshot.modelSubstitutions).toEqual([SUBSTITUTION]);
    });
  });

  describe('🔴 the in-generate cost preflight no longer discards its substitutions', () => {
    it('the insufficient-budget reply reports what the quote was actually priced for', async () => {
      // This exit returns a COST and no workflow — the one reply in the flow that
      // would otherwise quote a price with no way to learn which model it was for.
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 5 }));
      happyVersionLookup();
      happyUser();
      mockBuildGenerationContext.mockResolvedValue(ctxWithSubstitutions(SUBSTITUTION));
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 25 },
        steps: [],
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.cost).toEqual({ total: 25, authorFee: 0 });
      expect((result.snapshot as { modelSubstitutions?: unknown }).modelSubstitutions).toEqual([
        SUBSTITUTION,
      ]);
      // Only the preflight ran — no real submit.
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    });

    it('the insufficient-budget reply is unchanged when nothing was substituted', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 5 }));
      happyVersionLookup();
      happyUser();
      mockBuildGenerationContext.mockResolvedValue(ctxWithSubstitutions());
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 25 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect('modelSubstitutions' in result.snapshot).toBe(false);
    });
  });

  // ── The OTHER three exits that quote a cost without submitting.
  //
  // The insufficient-budget reply above is not the only one: the per-user daily
  // Buzz cap, the per-app aggregate spend/velocity cap and the dev-tunnel session
  // cap all return `cost: { total: cost }` from the SAME whatIf, with
  // `workflowId: 'failed'` — i.e. no id the caller could poll to find out later
  // which model that quote was priced for. A distinct substitution record per
  // exit so a mutation on one exit cannot be killed by a neighbour's assertion.
  describe('🔴 every cost-quoting exit that does not submit carries the record', () => {
    const SUB_DAILY_CAP: SubstitutionRecord = {
      requested: 101,
      applied: 102,
      reason: 'wrong-workflow',
    };
    const SUB_APP_CAP: SubstitutionRecord = {
      requested: 201,
      applied: 202,
      reason: 'unrecognized',
    };
    const SUB_DEV_CAP: SubstitutionRecord = { requested: 301, applied: 302, reason: 'gated' };

    /**
     * Per-call budget high enough to clear the FIRST gate, so the request runs on
     * past the insufficient-budget exit and reaches the cap under test. Only the
     * whatIf submit is stubbed — none of these exits reaches the real submit.
     *
     * The three cap drivers are RE-NEUTRALIZED here, not just in `beforeEach`:
     * the last test drives all three exits inside one `it`, and a cap left armed
     * from the previous leg would short-circuit the next one at the WRONG exit
     * (a green test for the wrong reason).
     */
    function reachesTheCaps(...records: SubstitutionRecord[]) {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000 }));
      happyVersionLookup();
      happyUser();
      mockBuildGenerationContext.mockResolvedValue(ctxWithSubstitutions(...records));
      mockSysRedis.incrBy.mockResolvedValue(0);
      mockReserveAppSpend.mockResolvedValue({
        allowed: true,
        dailyTotal: 0,
        velocityCount: 1,
        dailyKey: 'system:blocks:app-spend-cap:apb_test:day',
      });
      mockGetActiveDevTunnel.mockResolvedValue(null);
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 0 });
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 25 },
        steps: [],
      });
    }

    it('the DAILY Buzz cap reply reports what the quote was priced for', async () => {
      reachesTheCaps(SUB_DAILY_CAP);
      mockSysRedis.incrBy.mockResolvedValue(50015); // reservation trips the 50,000 cap

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.error).toMatch(/daily Buzz cap reached/);
      expect(result.snapshot.cost).toEqual({ total: 25, authorFee: 0 });
      expect(result.snapshot.modelSubstitutions).toEqual([SUB_DAILY_CAP]);
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1); // whatIf only, no submit
    });

    it('the PER-APP spend/velocity cap reply reports what the quote was priced for', async () => {
      reachesTheCaps(SUB_APP_CAP);
      mockReserveAppSpend.mockResolvedValue({
        allowed: false,
        reason: 'daily',
        dailyTotal: 999,
        velocityCount: 0,
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.error).toMatch(/app daily spend cap reached/);
      expect(result.snapshot.cost).toEqual({ total: 25, authorFee: 0 });
      expect(result.snapshot.modelSubstitutions).toEqual([SUB_APP_CAP]);
      // The ceiling itself is still not leaked — the message stays number-free.
      expect(result.snapshot.error).not.toMatch(/\d/);
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    });

    it('the DEV-TUNNEL session cap reply reports what the quote was priced for', async () => {
      reachesTheCaps(SUB_DEV_CAP);
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: false, total: 5000 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.error).toMatch(/dev tunnel session Buzz cap reached/);
      expect(result.snapshot.cost).toEqual({ total: 25, authorFee: 0 });
      expect(result.snapshot.modelSubstitutions).toEqual([SUB_DEV_CAP]);
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    });

    // 🔴 The no-behaviour-change half: with nothing substituted every one of the
    // three replies must be byte-identical to what it returned before this PR.
    it('all three are UNCHANGED when nothing was substituted', async () => {
      const caller = () => blocksRouter.createCaller(fakeCtx() as never);

      reachesTheCaps();
      mockSysRedis.incrBy.mockResolvedValue(50015);
      const daily = await caller().submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(daily.snapshot.error).toMatch(/daily Buzz cap reached/);
      expect('modelSubstitutions' in daily.snapshot).toBe(false);

      reachesTheCaps();
      mockReserveAppSpend.mockResolvedValue({
        allowed: false,
        reason: 'daily',
        dailyTotal: 999,
        velocityCount: 0,
      });
      const app = await caller().submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(app.snapshot.error).toMatch(/app daily spend cap reached/);
      expect('modelSubstitutions' in app.snapshot).toBe(false);

      reachesTheCaps();
      mockGetActiveDevTunnel.mockResolvedValue({ sessionId: 'bki_dev', spendCapBuzz: 5000 });
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: false, total: 5000 });
      const dev = await caller().submitWorkflow({ blockToken: 'tok', body: validBody() });
      expect(dev.snapshot.error).toMatch(/dev tunnel session Buzz cap reached/);
      expect('modelSubstitutions' in dev.snapshot).toBe(false);
    });
  });

  /**
   * 🔴 THE FOURTH CAP-BREACH ARM — private run. [INV] on the wording, [REG] on nothing:
   * this surface did not exist before this PR, so none of these rows can be watched to
   * fail at `f7f5eb4996`. They are INVARIANT pins, not regression coverage, and are
   * labelled as such deliberately.
   *
   * Why they are worth having anyway: the `else` arm they displace describes the WRONG
   * CEILING in a message that a moderator reads while blocked. It says "already spent
   * today across your installed apps … daily cap is 50000" for a reservation that is
   * actually per-(viewer, app) on a rolling ~25h key with a cap three orders of
   * magnitude smaller. A viewer who trips it and reads that sentence has been told to
   * look at a counter that is nowhere near its limit.
   *
   * The ternary is the mutable thing here — three arms selected by two booleans — so
   * each row pins one arm AND asserts it is not any of the others, which is what makes
   * an arm-swap mutant visible rather than merely possible.
   */
  describe('🔴 the PRIVATE-RUN Buzz cap reply names the right window and scope [INV]', () => {
    function reachesTheCapAsPrivateRun(extra: Record<string, unknown> = {}, quoted = 25) {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({
          buzzBudget: 1000,
          privateRun: true,
          privateRunAudience: 'moderator',
          ...extra,
        })
      );
      happyVersionLookup();
      happyUser();
      // Every OTHER cap driver neutralised, so the only reachable exit is the
      // cumulative one. Without this the test could pass off the per-app cap's
      // message and never evaluate the ternary at all.
      mockReserveAppSpend.mockResolvedValue({
        allowed: true,
        dailyTotal: 0,
        velocityCount: 1,
        dailyKey: 'system:blocks:app-spend-cap:apb_test:day',
      });
      mockGetActiveDevTunnel.mockResolvedValue(null);
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: true, total: 0 });
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: quoted },
        steps: [],
      });
    }

    // The per-call cap (5000) is above this aggregate (2500), so one call can fit its
    // budget and still breach the cap from an untouched counter. `incrBy` answers with
    // real arithmetic here, so the total is the call's own cost and nothing else.
    function freshCounters() {
      const totals = new Map<string, number>();
      mockSysRedis.incrBy.mockImplementation(async (key: string, n: number) => {
        const next = (totals.get(String(key)) ?? 0) + n;
        totals.set(String(key), next);
        return next;
      });
    }

    it('🔴 ONE call inside a 5000 per-call budget but above the cap is refused by the cap [INV]', async () => {
      reachesTheCapAsPrivateRun({ buzzBudget: 5000 }, 2501);
      freshCounters();

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toBe(
        "private-run Buzz cap reached: 0 already spent on this app's private run, " +
          'this generation costs 2501, cap is 2500 per app'
      );
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1); // whatIf only, no submit
      expect(mockSysRedis.decrBy).toHaveBeenCalledTimes(1); // the reservation was refunded
    });

    it.each([[2499], [2500]])(
      '…and the same call at %i, at or under the cap, runs [INV]',
      async (price) => {
        reachesTheCapAsPrivateRun({ buzzBudget: 5000 }, price);
        freshCounters();
        mockSubmitWorkflow.mockResolvedValue({
          id: 'wf_1',
          status: 'succeeded',
          cost: { total: price },
          steps: [],
        });

        const caller = blocksRouter.createCaller(fakeCtx() as never);
        const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

        expect(result.snapshot.error).toBeUndefined();
        expect(result.snapshot.status).not.toBe('failed');
      }
    );

    it('quotes the per-app private-run cap, NOT the daily one', async () => {
      reachesTheCapAsPrivateRun();
      // 2515 > PRIVATE_RUN_BUZZ_CAP (2500) but FAR below the 50,000 daily cap — so a
      // reply mentioning the daily cap here is not merely worded badly, it is a reply
      // from a branch that read the wrong ceiling. This value is the discriminator.
      mockSysRedis.incrBy.mockResolvedValue(2515);

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.error).toMatch(/private-run Buzz cap reached/);
      expect(result.snapshot.error).toMatch(/cap is 2500 per app/);
      // 🔴 THE ARM-EXCLUSION HALF. Pinning the right substring does not exclude the
      // wrong branch having run; these do.
      expect(result.snapshot.error).not.toMatch(/daily/);
      expect(result.snapshot.error).not.toMatch(/installed apps/);
      expect(result.snapshot.error).not.toMatch(/review session/);
      expect(result.snapshot.error).not.toMatch(/50000/);
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1); // whatIf only, no submit
    });

    it('🔴 POSITIVE CONTROL: the SAME 2515 total on a PLAIN token is UNDER the cap', async () => {
      // This is what proves the row above is reading the private-run ceiling rather
      // than any ceiling at all. Same driver, same number, no private-run claim: the
      // 50,000 daily cap is not reached, so the request runs to completion. If this
      // ever starts returning a cap-breach, the discriminator above has gone blunt.
      reachesTheCapAsPrivateRun({ privateRun: undefined, privateRunAudience: undefined });
      mockSysRedis.incrBy.mockResolvedValue(2515);
      mockSubmitWorkflow.mockResolvedValue({
        id: 'wf_1',
        status: 'succeeded',
        cost: { total: 25 },
        steps: [],
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.error).toBeUndefined();
      expect(result.snapshot.status).not.toBe('failed');
    });

    it('🔴 NEGATIVE CONTROL: a plain token DOES still get the daily arm when IT breaches', async () => {
      // The mirror of the row above, and the thing that keeps the arm-exclusion
      // assertions honest: the `else` branch is still reachable and still says what it
      // always said, so the new arm narrowed the ternary rather than swallowing it.
      reachesTheCapAsPrivateRun({ privateRun: undefined, privateRunAudience: undefined });
      mockSysRedis.incrBy.mockResolvedValue(50015);

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.error).toMatch(/daily Buzz cap reached/);
      expect(result.snapshot.error).not.toMatch(/private-run/);
    });

    it('the breached total is reported NET of this generation, like every other arm', async () => {
      // `total - Math.ceil(cost)` — the number a viewer can reconcile against what they
      // have already spent, not the post-reservation figure. Pinned because the three
      // arms each recompute it and a copy-paste that dropped the subtraction in one of
      // them would read as plausible.
      reachesTheCapAsPrivateRun();
      mockSysRedis.incrBy.mockResolvedValue(2515);

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(result.snapshot.error).toMatch(/2490 already spent/); // 2515 - 25
      expect(result.snapshot.error).toMatch(/on this app's private run/);
    });
  });

  describe('estimateWorkflow', () => {
    it('reports the substitutions on the estimate reply (nothing is persisted there)', async () => {
      // A whatIf creates no persisted workflow, so the reply is the ONLY place
      // this can appear on the estimate path.
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 100 }));
      happyVersionLookup();
      happyUser();
      mockBuildGenerationContext.mockResolvedValue(ctxWithSubstitutions(SUBSTITUTION));
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 25 },
        steps: [],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.modelSubstitutions).toEqual([SUBSTITUTION]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 🔴 THE `kind:'step'` PATH — the record is ABSENT on the WRITE half, and the
  // absence is MEANINGFUL because the READ half is proven not blind.
  //
  // The step-type registry bridge (`kind:'step'`, #3538) landed alongside this
  // feature and neither PR's suite covers the interaction. `submitStepWorkflow`
  // resolves no checkpoint through the generation graph, so it never builds a
  // generation context, calls `snapshotFromWorkflow(submitted)` with NO `extra`,
  // and writes no `modelSubstitutions` key into the submitted `body.metadata`.
  // That is correct today — a registry step carries no model binding, so nothing
  // can be substituted — and it is what the wire contract in
  // `workflow.schema.ts` now says, scoped to `kind:'textToImage'`.
  //
  // 🔴 WHY THE NEGATIVE CONTROL IS THE POINT. "The field is absent" passes just
  // as happily if the READ path were structurally blind to a registered step's
  // workflow — the exact opposite of what needs pinning, and the state a future
  // step that DID substitute would be shipped into. The planted-metadata test
  // below proves `snapshotFromWorkflow` recovers the record from a workflow
  // whose only step is a registered `$type`, so the absence on a real submit is
  // a statement about the WRITE half alone. If someone teaches a step to resolve
  // a checkpoint, the read half is already there; the write half is what they
  // have to add, and these two tests together say exactly that.
  // ───────────────────────────────────────────────────────────────────────────
  describe("🔴 kind:'step' — absent on the WRITE half, readable on the READ half", () => {
    // Registry steps are PAGE-only in v1 (`assertStepRequestAllowed`).
    const stepClaims = () =>
      validClaims({ ctx: { entityType: 'none', slotId: 'page' }, appBlockId: 'apb_test' });
    const stepBody = () => ({
      kind: 'step' as const,
      step: 'convert-image',
      params: {
        image: 'https://image.civitai.com/source.png',
        output: { format: 'webp', quality: 90 },
      },
    });
    /** A completed `convertImage` step — SINGULAR `blob`, per the registry entry. */
    const convertImageStep = (url: string) => ({
      $type: 'convertImage',
      name: 'block-step',
      status: 'succeeded',
      output: {
        blob: { id: 'b1', url, available: true, width: 797, height: 1024, nsfwLevel: 'pg' },
      },
    });
    const textToImageStep = (url: string) => ({
      $type: 'textToImage',
      name: 's1',
      status: 'succeeded',
      metadata: {},
      output: { images: [{ id: 'i1', url, available: true, nsfwLevel: 'pg' }] },
    });
    const isWhatIf = (c: unknown[]) =>
      (c[0] as { query?: { whatif?: boolean } } | undefined)?.query?.whatif === true;

    it('🔴 a step SUBMIT builds no generation context and plumbs no record', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      // PLANTED: even with a context that would report a substitution, nothing
      // may appear — so a green result here is about the step path not asking,
      // not about "nothing happened to be substituted".
      mockBuildGenerationContext.mockResolvedValue(ctxWithSubstitutions(SUBSTITUTION));
      mockSubmitWorkflow.mockResolvedValue({
        id: 'wf_step_1',
        status: 'processing',
        steps: [convertImageStep('https://cdn/out.webp')],
        cost: { total: 1 },
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.submitWorkflow({ blockToken: 'tok', body: stepBody() });

      // The structural reason the field is absent — no context is built at all.
      expect(mockBuildGenerationContext).not.toHaveBeenCalled();
      expect(result.snapshot.workflowId).toBe('wf_step_1');
      expect('modelSubstitutions' in result.snapshot).toBe(false);
      // …and nothing was persisted for a later poll to recover either. (`metadata`
      // is asserted on the REAL submit, not the free whatIf quote.)
      const realSubmit = mockSubmitWorkflow.mock.calls.filter((c) => !isWhatIf(c));
      expect(realSubmit).toHaveLength(1);
      expect(
        (realSubmit[0][0] as { body: { metadata?: Record<string, unknown> } }).body.metadata
      ).toBeUndefined();
    });

    it('the subsequent POLL of that step workflow carries no record either', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_step_1',
        status: 'succeeded',
        cost: { total: 1 },
        metadata: {},
        steps: [convertImageStep('https://cdn/out.webp')],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_step_1' });

      // The step's own output IS surfaced — so this poll is a live one, not a
      // snapshot the reader failed to parse.
      expect(result.snapshot.imageUrls).toEqual(['https://cdn/out.webp']);
      expect('modelSubstitutions' in result.snapshot).toBe(false);
    });

    it('🔴 NEGATIVE CONTROL — a step workflow WITH the key planted DOES surface it', async () => {
      // Without this, the two assertions above are equally consistent with a
      // reader that is blind on a registered `$type`.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      mockGetWorkflow.mockResolvedValue({
        tags: [BLOCK_APP_TAG],
        id: 'wf_step_1',
        status: 'succeeded',
        cost: { total: 1 },
        metadata: { modelSubstitutions: [SUBSTITUTION] },
        steps: [convertImageStep('https://cdn/out.webp')],
      });
      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_step_1' });

      expect(result.snapshot.imageUrls).toEqual(['https://cdn/out.webp']);
      expect(result.snapshot.modelSubstitutions).toEqual([SUBSTITUTION]);
    });

    // A MIXED workflow — one txt2img step (which CAN substitute) and one
    // registered step (which cannot) — is the shape a future multi-step block
    // produces, and is covered by neither #3535's nor #3538's suite. Both orders,
    // because the registered-step branch and the native `$type` branch are
    // different arms of the same loop in `snapshotFromWorkflow` and an early
    // `continue` in either would drop the other's output.
    it.each([
      ['textToImage first', ['t2i', 'step']],
      ['registered step first', ['step', 't2i']],
    ] as const)(
      'a MIXED workflow (%s) surfaces both outputs in steps order AND the record',
      async (_label, order) => {
        mockVerifyBlockToken.mockResolvedValue(stepClaims());
        mockGetWorkflow.mockResolvedValue({
          tags: [BLOCK_APP_TAG],
          id: 'wf_mixed',
          status: 'succeeded',
          cost: { total: 26 },
          metadata: { params: { prompt: 'a cat' }, modelSubstitutions: [SUBSTITUTION] },
          steps: order.map((k) =>
            k === 't2i'
              ? textToImageStep('https://cdn/t2i.png')
              : convertImageStep('https://cdn/conv.webp')
          ),
        });
        const caller = blocksRouter.createCaller(fakeCtx() as never);
        const result = await caller.pollWorkflow({ blockToken: 'tok', workflowId: 'wf_mixed' });

        expect(result.snapshot.imageUrls).toEqual(
          order.map((k) => (k === 't2i' ? 'https://cdn/t2i.png' : 'https://cdn/conv.webp'))
        );
        expect(result.snapshot.modelSubstitutions).toEqual([SUBSTITUTION]);
      }
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks PASS-THROUGH bridge (`kind:'step'` with a bare `$type`).
//
// Two properties dominate:
//
//   1. The denylist runs on the SUBMITTED `$type`, on BOTH orchestrator-reaching
//      paths, and BEFORE anything that costs something. Every refusal is
//      asserted by the `PlatformInternalStepTypeError` CAUSE, never by the
//      FORBIDDEN code, so a test cannot stay green on a neighbouring gate's
//      rejection after the denylist is deleted.
//   2. `input` reaches the orchestrator UNMODIFIED — pinned byte-for-byte AND by
//      object identity across the quote and the submit.
// ─────────────────────────────────────────────────────────────────────────────
describe("pass-through bridge (kind: 'step' with a bare $type)", () => {
  /**
   * A `$type` the LIVE orchestrator has and `stepRegistry` does not.
   *
   * 🔴 A REAL ONE, measured against
   * `https://orchestration.civitai.com/openapi/v2-consumers.json`
   * (`WorkflowStepTemplate.discriminator.mapping`, 50 entries on 2026-09-17), not
   * a plausible-looking invention — `textToImageV2` reads like a step type and
   * is NOT in that mapping, so a suite built on it would be green against a
   * `$type` no submit could ever carry.
   */
  const PT_TYPE = 'imageBackgroundRemoval';
  /** An arbitrary string: the arm accepts any `$type`, not only a known one. */
  const PT_UNKNOWN_TYPE = 'notAStepTypeAtAll';
  const PT_BLOB_URL = 'https://blobs.example/pt-router.webp';
  /** Two members of `PLATFORM_INTERNAL_STEP_TYPES`, named by the acceptance criteria. */
  const DENIED_TYPES = ['xGuardModeration', 'modelPickleScan'] as const;
  const MAX_BUZZ = 20;

  function ptClaims(over: Record<string, unknown> = {}) {
    return validClaims({
      ctx: { entityType: 'none', slotId: 'page' },
      appBlockId: 'apb_test',
      buzzBudget: 50,
      ...over,
    });
  }

  /** A non-trivial nested input — the object criterion 3 follows end-to-end. */
  function ptInput() {
    return {
      prompt: 'a cat',
      nested: { list: [1, 2, { deep: 'value', nullish: null }], flag: false },
      params: { seed: 1234, quantity: 2 },
    };
  }

  function ptBody(over: Record<string, unknown> = {}) {
    return { kind: 'step' as const, $type: PT_TYPE, input: ptInput(), maxBuzz: MAX_BUZZ, ...over };
  }

  const isWhatIf = (c: unknown[]) =>
    (c[0] as { query?: { whatif?: boolean } } | undefined)?.query?.whatif === true;
  const ptRealSubmits = () => mockSubmitWorkflow.mock.calls.filter((c) => !isWhatIf(c));
  const ptWhatIfs = () => mockSubmitWorkflow.mock.calls.filter((c) => isWhatIf(c));

  /** Drive the quote and the realized cost independently. */
  function ptQuoting(quotedCost: number | null, realizedCost: number) {
    mockSubmitWorkflow.mockImplementation(
      async (opts: {
        query?: { whatif?: boolean };
        body: { steps: Array<{ $type: string; name: string }> };
      }) => {
        if (opts?.query?.whatif === true) {
          return {
            id: 'wf_quote',
            status: 'unassigned',
            steps: [],
            ...(quotedCost === null ? {} : { cost: { total: quotedCost } }),
          };
        }
        return {
          id: 'wf_pt_1',
          status: 'processing',
          // 🔴 THE REPLY ECHOES THE SUBMITTED STEP, BECAUSE THE REAL ORCHESTRATOR
          // DOES — `WorkflowStep.name` and `$type` are required response fields.
          // Read off `opts`, NOT restated as constants: a hardcoded `name` feeds
          // the read side the right value independently of what the router
          // stamped, which is the fixture-constant collision that makes a
          // stamp↔read seam look joined when it is not.
          steps: [
            {
              $type: opts.body.steps[0].$type,
              name: opts.body.steps[0].name,
              output: {
                blobs: [{ url: PT_BLOB_URL, available: true, nsfwLevel: 'pg' }],
                note: 'kept',
              },
            },
          ],
          cost: { total: realizedCost },
        };
      }
    );
  }

  const caller = () => blocksRouter.createCaller(fakeCtx() as never);

  describe('inline media is refused before any quote or charge', () => {
    // A phone photo inlined as a data URI: over the byte cap AND inline media.
    const photo = `data:image/jpeg;base64,${'/9j/4AAQSkZJRgABAQ'.repeat(20_000)}`;
    const expected =
      'input.ImageUrl carries inline media (data URI/base64); ' +
      'pass a hosted url instead — upload the image, video or audio with useMediaUpload ' +
      "(an image also works with useImageUpload({ purpose: 'generationSource' }) or useImagePicker) and pass the returned url";

    it.each(['estimateWorkflow', 'submitWorkflow'] as const)(
      '%s reports the inline-media message, not the byte cap',
      async (procedure) => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(5, 5);
        const body = ptBody({ input: { ImageUrl: photo } });

        const err = await caller()
          [procedure]({ blockToken: 'tok', body })
          .then(
            () => null,
            (e: unknown) => e as { code: string; message: string }
          );

        expect(err?.code).toBe('BAD_REQUEST');
        expect(err?.message).toContain(expected);
        expect(err?.message).not.toContain('byte limit');
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      }
    );

    it("refuses it in a kind:'workflow' step on the estimate", async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      const body = {
        kind: 'workflow' as const,
        steps: [
          { name: 'gen', $type: PT_TYPE, input: { prompt: 'a cat' } },
          { $type: PT_TYPE, input: { images: ['https://image.civitai.com/a.jpeg', photo] } },
        ],
      };

      await expect(caller().estimateWorkflow({ blockToken: 'tok', body })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('steps[1].input.images[1] carries'),
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });
  });

  describe('🔴 criterion 1 — an UNREGISTERED $type parses and submits', () => {
    it('submits a $type that is not in stepRegistry', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);

      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });

      expect(result.snapshot.workflowId).toBe('wf_pt_1');
      expect(ptRealSubmits()).toHaveLength(1);
      expect(ptRealSubmits()[0][0].body.steps[0].$type).toBe(PT_TYPE);
      // The CONTROL: this id is genuinely outside the registry, so the registry
      // arm could not have served it.
      expect(REGISTERED_STEP_IDS).not.toContain(PT_TYPE);

      // 🔴 THE STAMP↔READ SEAM, JOINED THROUGH ONE REAL PATH. The submit stamps
      // `name`; the orchestrator echoes it; both extractors gate on it. Stamping
      // any other name silently makes EVERY pass-through output disappear on a
      // submit the user was charged for, and nothing else in either suite can
      // see that.
      expect(ptRealSubmits()[0][0].body.steps[0].name).toBe(BLOCK_STEP_NAME);
      expect(result.snapshot.imageUrls).toEqual([PT_BLOB_URL]);
      // The emptied `blobs` array is kept and its members lifted — see
      // `splitPassThroughStepOutput`.
      expect(result.snapshot.stepOutputs).toEqual([
        { $type: PT_TYPE, output: { blobs: [], note: 'kept' } },
      ]);
    });

    it('submits an ARBITRARY string $type — the arm is not a second allowlist', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().submitWorkflow({
        blockToken: 'tok',
        body: ptBody({ $type: PT_UNKNOWN_TYPE }),
      });
      expect(ptRealSubmits()[0][0].body.steps[0].$type).toBe(PT_UNKNOWN_TYPE);
    });

    // 🔴 THE ARM DISCRIMINATOR IS THE VALUE OF `step`, NOT THE PRESENCE OF THE
    // KEY — and this is the ROUTING half of that, which the schema test cannot
    // reach. An SDK spreading an optional variable sends `step: undefined` as an
    // own key; `undefined` survives superjson; a `'step' in body` test would
    // hand that body to the REGISTRY handler, which would answer BAD_REQUEST
    // ('unknown step type') for a body the wire schema accepted.
    it('routes an EXPLICIT `step: undefined` to the pass-through handler', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      const result = await caller().submitWorkflow({
        blockToken: 'tok',
        body: ptBody({ step: undefined }),
      });
      expect(result.snapshot.workflowId).toBe('wf_pt_1');
      expect(ptRealSubmits()[0][0].body.steps[0].$type).toBe(PT_TYPE);
    });

    it('estimates the same $type without a real submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(result.snapshot).toMatchObject({ workflowId: 'wf_estimate', status: 'pending' });
      expect(ptRealSubmits()).toHaveLength(0);
      expect(ptWhatIfs()).toHaveLength(1);
      // An estimate binds nothing: no reservation on any of the four counters.
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(
        mockSysRedis.incrBy.mock.calls.filter((c) => String(c[0]).startsWith('system:blocks:'))
      ).toHaveLength(0);
    });
  });

  // The orchestrator TOKEN mint is inside the estimate's degrade and outside the
  // submit's — an estimate binds nothing and must answer, a submit that cannot
  // mint must fail before it reserves anything.
  describe('an unmintable orchestrator token', () => {
    it('estimate DEGRADES to the declared ceiling', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      mockGetOrchestratorToken.mockRejectedValue(new Error('no token'));
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(result.snapshot.cost.total).toBe(MAX_BUZZ);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('submit THROWS, before any reservation', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      mockGetOrchestratorToken.mockRejectedValue(new Error('no token'));
      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ptBody() })).rejects.toThrow(
        /no token/
      );
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });
  });

  describe('🔴 criterion 2 — the DENYLIST is the control, and it is the one that fires', () => {
    it.each(DENIED_TYPES)('submit REFUSES %s with PlatformInternalStepTypeError', async (t) => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);

      const err = await caller()
        .submitWorkflow({ blockToken: 'tok', body: ptBody({ $type: t }) })
        .then(
          () => null,
          (e: unknown) => e
        );

      // 🔴 THE CAUSE, NOT THE CODE. `FORBIDDEN` is thrown by half a dozen gates
      // on this path; only the denylist throws THIS class. An assertion on the
      // code alone stays green with the denylist call deleted, because
      // `assertStepRequestAllowed` would still be there to refuse something
      // else on a different body.
      expect(err).toBeInstanceOf(TRPCError);
      expect((err as TRPCError).code).toBe('FORBIDDEN');
      expect((err as TRPCError).cause).toBeInstanceOf(PlatformInternalStepTypeError);
      expect(((err as TRPCError).cause as PlatformInternalStepTypeError).stepType).toBe(t);
    });

    it.each(DENIED_TYPES)('estimate REFUSES %s with the same error', async (t) => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      const err = await caller()
        .estimateWorkflow({ blockToken: 'tok', body: ptBody({ $type: t }) })
        .then(
          () => null,
          (e: unknown) => e
        );
      expect((err as TRPCError).cause).toBeInstanceOf(PlatformInternalStepTypeError);
      // 🔴 THE ORDERING, ON THIS PATH TOO. An estimate makes a REAL `whatif:true`
      // submit, so a denylist that fired after the quote would have handed the
      // platform-internal `$type` to the orchestrator and then refused — which is
      // the whole thing this call site exists to stop, and is invisible to a
      // cause-only assertion.
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockGetOrchestratorToken).not.toHaveBeenCalled();
    });

    // 🔴 BEFORE ANYTHING THAT COSTS SOMETHING. A denylist that fires after the
    // quote has already handed a platform-internal `$type` to the orchestrator;
    // one that fires after a reservation has money to refund.
    it('refuses BEFORE the orchestrator is touched and before any reservation', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller()
        .submitWorkflow({ blockToken: 'tok', body: ptBody({ $type: 'xGuardModeration' }) })
        .catch(() => undefined);

      expect(mockSubmitWorkflow, 'not even the free whatif quote').not.toHaveBeenCalled();
      expect(mockGetOrchestratorToken).not.toHaveBeenCalled();
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      const capIncrs = mockSysRedis.incrBy.mock.calls.filter((c) =>
        String(c[0]).startsWith('system:blocks:buzz-cap:')
      );
      expect(capIncrs).toHaveLength(0);
    });

    // The set is the authority; naming two types in the criteria does not exempt
    // the rest.
    it('refuses EVERY member of PLATFORM_INTERNAL_STEP_TYPES', async () => {
      for (const t of PLATFORM_INTERNAL_STEP_TYPES) {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(5, 5);
        const err = await caller()
          .submitWorkflow({ blockToken: 'tok', body: ptBody({ $type: t }) })
          .then(
            () => null,
            (e: unknown) => e
          );
        expect((err as TRPCError | null)?.cause, `\`${t}\` must be refused`).toBeInstanceOf(
          PlatformInternalStepTypeError
        );
      }
    });

    // 🔴 The output-destination rule a multi-step workflow's steps get holds on this arm too.
    it.each([
      ['a destination key', { sourceUrl: 'https://a', destinationUrl: 'https://b' }],
      ['a nested, re-cased destination key', { opts: [{ DestinationURL: 'https://b' }] }],
    ])('refuses %s on submit and on estimate, before any orchestrator call', async (_l, input) => {
      for (const call of ['submitWorkflow', 'estimateWorkflow'] as const) {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(5, 5);
        mockSubmitWorkflow.mockClear();
        const err = await caller()
          [call]({ blockToken: 'tok', body: ptBody({ $type: 'transcode', input }) })
          .then(
            () => null,
            (e: unknown) => e
          );
        expect(err, call).toMatchObject({
          code: 'BAD_REQUEST',
          message: 'a step input may not name an output destination or make its output public',
        });
        expect(mockSubmitWorkflow, call).not.toHaveBeenCalled();
      }
    });

    it('refuses a chat step asking for image output, before any orchestrator call', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      mockSubmitWorkflow.mockClear();
      const body = ptBody({
        $type: 'chatCompletion',
        input: { messages: [], modalities: ['image'] },
      });
      const err = await caller()
        .submitWorkflow({ blockToken: 'tok', body })
        .then(
          () => null,
          (e: unknown) => e
        );
      expect(err).toMatchObject({
        code: 'BAD_REQUEST',
        message: 'a chat step may not generate images',
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    // 🔴 A RAW comfy GRAPH IS REFUSED, under `$type: 'comfy'` or `'customComfy'`.
    // `workflow.service` delivers a comfy step's `output.blobs` as media and this arm
    // runs no prompt audit. Platform-built comfy steps (`kind: 'textToImage'`,
    // `kind: 'customComfy'`) do not pass this guard.
    it.each(['comfy', 'Comfy', 'customComfy', 'CustomComfy'])(
      'refuses a raw `%s` step on submit AND estimate, before the orchestrator or any reservation',
      async (t) => {
        // `as never`: `ptBody` is a loosely typed fixture; the cast keeps these two
        // call sites from adding test-file type errors (typecheck-tests ratchet).
        const calls: Array<[string, () => Promise<unknown>]> = [
          [
            'submitWorkflow',
            () =>
              caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ $type: t }) as never }),
          ],
          [
            'estimateWorkflow',
            () =>
              caller().estimateWorkflow({ blockToken: 'tok', body: ptBody({ $type: t }) as never }),
          ],
        ];
        for (const [run, call] of calls) {
          mockVerifyBlockToken.mockResolvedValue(ptClaims());
          happyUser();
          ptQuoting(5, 5);
          const err = await call().then(
            () => null,
            (e: unknown) => e
          );
          expect(err, run).toBeInstanceOf(TRPCError);
          expect((err as TRPCError).code, run).toBe('FORBIDDEN');
          expect((err as TRPCError).cause, run).toBeInstanceOf(PlatformInternalStepTypeError);
          expect(((err as TRPCError).cause as PlatformInternalStepTypeError).stepType, run).toBe(t);
          expect(mockSubmitWorkflow, `${run}: not even the whatif quote`).not.toHaveBeenCalled();
          expect(mockGetOrchestratorToken, run).not.toHaveBeenCalled();
          expect(mockReserveAppSpend, run).not.toHaveBeenCalled();
          expect(
            mockSysRedis.incrBy.mock.calls.filter((c) =>
              String(c[0]).startsWith('system:blocks:buzz-cap:')
            ),
            run
          ).toHaveLength(0);
        }
      }
    );
  });

  describe('🔴 criterion 3 — `input` reaches the orchestrator UNMODIFIED', () => {
    it('hands the orchestrator the app‘s own input object, byte-identical', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      const input = ptInput();
      // 🔴 CLONED BEFORE THE CALL. zod shares NESTED references, so a builder
      // that mutated `body.input.nested.flag` would move this variable too and
      // the comparison would still pass.
      const expected = structuredClone(input);

      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ input }) });

      const submittedInput = ptRealSubmits()[0][0].body.steps[0].input;
      // Byte-equality over a non-trivial nested object: a coerced number, a
      // dropped null, a re-ordered key or an added server field all move this.
      expect(JSON.stringify(submittedInput)).toBe(JSON.stringify(expected));
      // 🔴 THE QUOTE PRICED THE SAME WORK — the whole step, not just the input,
      // so `$type`, `name` and `timeout` are covered too. This is the property;
      // it survives a refactor that builds the step twice identically.
      expect(JSON.stringify(ptWhatIfs()[0][0].body.steps[0])).toBe(
        JSON.stringify(ptRealSubmits()[0][0].body.steps[0])
      );
      // And the structural pin beside it: ONE object, so the two cannot drift at
      // all. Labelled as what it is — an allocation pin, not a safety property.
      // ⚠️ Neither catches a `{ ...body.input }` spread: `z.record` has already
      // rebuilt the top level, so that mutant is a second copy of what zod did
      // and is observationally identical. Measured; it survives the suite.
      expect(ptWhatIfs()[0][0].body.steps[0]).toBe(ptRealSubmits()[0][0].body.steps[0]);
    });

    it('adds NO server-owned key to the submitted step input', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ input: { a: 1 } }) });
      expect(Object.keys(ptRealSubmits()[0][0].body.steps[0].input)).toEqual(['a']);
    });
  });

  describe('🔴 criterion 4 — the spend belt', () => {
    it('reserves max(maxBuzz, quote) when the QUOTE is higher', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(31, 31);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      // 31 > maxBuzz 20 — a value neither operand can produce alone.
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 31);
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        31
      );
    });

    it('reserves maxBuzz when the DECLARED ceiling is higher', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(3, 3);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', MAX_BUZZ);
    });

    it('reserves maxBuzz when the step is UNQUOTABLE — it does not refuse it', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(null, 4);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(result.snapshot.workflowId).toBe('wf_pt_1');
      expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', MAX_BUZZ);
    });

    // 🔴 `stepTimeoutSeconds = maxBuzz`, and the timeout is what the orchestrator
    // physically enforces. It must track the DECLARED number, never the
    // reservation — an app that declares 20 has consented to 20 seconds of
    // runtime, not to whatever the quote came back as.
    it('stamps NO step timeout once the orchestrator has quoted the job', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(31, 31);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(ptRealSubmits()[0][0].body.steps[0].timeout).toBeUndefined();
      expect(ptWhatIfs()[0][0].body.steps[0].timeout).toBeUndefined();
    });

    // The control for the one above: with no quote the timeout is the only bound
    // on spend, so it is still derived from maxBuzz — never from the reservation.
    it('stamps the maxBuzz timeout when the orchestrator gives no quote', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(null, 31);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      // 20 s → HH:MM:SS. 31 would render `00:00:31`, so this cannot pass on the
      // reservation.
      expect(ptRealSubmits()[0][0].body.steps[0].timeout).toBe('00:00:20');
    });

    it('scales the unquoted timeout with maxBuzz (two points, not one)', async () => {
      // 125 is above the default per-call budget, so raise it — otherwise the
      // static gate refuses before a step is ever built and the assertion below
      // reads `undefined`, which is how this case first failed.
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: 200 }));
      happyUser();
      ptQuoting(null, 1);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ maxBuzz: 125 }) });
      expect(ptRealSubmits()[0][0].body.steps[0].timeout).toBe('00:02:05');
    });

    // A training run outlasts any `maxBuzz` read as seconds, so the stamped
    // timeout above would cancel it partway. With no quote it is refused instead,
    // before anything is reserved or submitted.
    describe('an UNQUOTED training step is refused, not timed out', () => {
      const TRAINING_TYPES = ['training', 'imageResourceTraining'] as const;
      const REFUSAL = {
        workflowId: 'failed',
        status: 'failed',
        error: 'Training needs a price quote and the orchestrator answered without one.',
        errorCode: 'training-quote-unpriced',
      };
      const blockCapIncrs = () =>
        mockSysRedis.incrBy.mock.calls.filter((c) =>
          String(c[0]).startsWith('system:blocks:buzz-cap:')
        );

      it.each(TRAINING_TYPES)(
        'submit of an unquoted `%s` is refused; nothing reserved or submitted',
        async ($type) => {
          mockVerifyBlockToken.mockResolvedValue(ptClaims());
          happyUser();
          ptQuoting(null, 4);
          const result = await caller().submitWorkflow({
            blockToken: 'tok',
            body: ptBody({ $type }),
            idempotencyKey: 'idem-train-1',
          });
          expect(result.snapshot).toEqual(REFUSAL);
          expect(ptWhatIfs(), 'the quote is what decided this').toHaveLength(1);
          expect(ptRealSubmits()).toHaveLength(0);
          expect(mockReserveAppSpend).not.toHaveBeenCalled();
          expect(blockCapIncrs()).toHaveLength(0);
          expect(mockPersistCustomComfySettle).not.toHaveBeenCalled();
          // The claim is taken (so a replay can win) and then released.
          expect(mockClaimGen).toHaveBeenCalledTimes(1);
          expect(mockReleaseGen).toHaveBeenCalledTimes(1);
          expect(mockFinalizeGen).not.toHaveBeenCalled();
          // The refusal is still counted, as the ratio the counter exists for.
          expect(mockRecordStepPriceCheck).toHaveBeenCalledWith('__passthrough__', 'absent');
        }
      );

      it('a refused key can be retried and goes through once a quote exists', async () => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(null, 4);
        const body = ptBody({ $type: 'training' });
        const first = await caller().submitWorkflow({
          blockToken: 'tok',
          body,
          idempotencyKey: 'idem-train-retry',
        });
        expect(first.snapshot).toEqual(REFUSAL);
        ptQuoting(31, 31);
        const second = await caller().submitWorkflow({
          blockToken: 'tok',
          body,
          idempotencyKey: 'idem-train-retry',
        });
        expect(second.snapshot.workflowId).toBe('wf_pt_1');
        expect(ptRealSubmits()).toHaveLength(1);
      });

      // A same-key retry of a run that already went through must get its REPLAY,
      // not a "try again" — which would invite a second paid training run.
      it('a same-key retry of a COMMITTED training submit replays it, even unquoted', async () => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(31, 31);
        const body = ptBody({ $type: 'training' });
        const first = await caller().submitWorkflow({
          blockToken: 'tok',
          body,
          idempotencyKey: 'idem-train-replay',
        });
        expect(first.snapshot.workflowId).toBe('wf_pt_1');
        ptQuoting(null, 4);
        const retry = await caller().submitWorkflow({
          blockToken: 'tok',
          body,
          idempotencyKey: 'idem-train-replay',
        });
        expect(retry.snapshot).toEqual(first.snapshot);
        expect(ptRealSubmits(), 'no second training run').toHaveLength(1);
      });

      it('a QUOTED training submit is unchanged: submitted, reserves the quote, no timeout', async () => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(31, 31);
        const result = await caller().submitWorkflow({
          blockToken: 'tok',
          body: ptBody({ $type: 'training' }),
        });
        expect(result.snapshot.workflowId).toBe('wf_pt_1');
        expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', 31);
        // Positive control for the zero-count filter used by the refusal cases.
        expect(blockCapIncrs().length).toBeGreaterThan(0);
        expect(ptRealSubmits()[0][0].body.steps[0].timeout).toBeUndefined();
      });

      // [INVARIANT GUARD] the refusal is keyed on the training set, not on "no
      // quote". `trainingData` is a near-miss name outside that set.
      it.each([PT_TYPE, 'trainingData'])(
        'an unquoted NON-training `%s` still submits with the stamped maxBuzz timeout',
        async ($type) => {
          mockVerifyBlockToken.mockResolvedValue(ptClaims());
          happyUser();
          ptQuoting(null, 31);
          const result = await caller().submitWorkflow({
            blockToken: 'tok',
            body: ptBody({ $type }),
          });
          expect(result.snapshot.workflowId).toBe('wf_pt_1');
          expect(ptRealSubmits()[0][0].body.steps[0].timeout).toBe('00:00:20');
          expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', MAX_BUZZ);
        }
      );

      it.each(TRAINING_TYPES)(
        'estimate of an unquoted `%s` is a failed snapshot with no cost',
        async ($type) => {
          mockVerifyBlockToken.mockResolvedValue(ptClaims());
          happyUser();
          ptQuoting(null, 4);
          const result = await caller().estimateWorkflow({
            blockToken: 'tok',
            body: ptBody({ $type }),
          });
          expect(result.snapshot).toEqual(REFUSAL);
          expect(result.snapshot).not.toHaveProperty('cost');
          expect(ptRealSubmits()).toHaveLength(0);
          expect(mockRecordStepPriceCheck).toHaveBeenCalledWith(
            '__passthrough__',
            'estimate_absent'
          );
        }
      );

      it('estimate of a training step is refused when the token cannot be minted either', async () => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(31, 31);
        mockGetOrchestratorToken.mockRejectedValue(new Error('no token'));
        const result = await caller().estimateWorkflow({
          blockToken: 'tok',
          body: ptBody({ $type: 'training' }),
        });
        expect(result.snapshot).toEqual({
          ...REFUSAL,
          error: 'Training needs a price quote and none could be obtained; try again.',
          errorCode: 'training-quote-unavailable',
        });
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      });

      describe('a quote that FAILS tells the block why', () => {
        const GENERIC = 'Training needs a price quote and none could be obtained; try again.';
        const REJECTED_NO_REASON =
          'Training needs a price quote and the orchestrator rejected the request; check the ' +
          'step inputs and references (retrying the same body will not help).';
        /** A 32-character key the block itself submitted, and one it did not. */
        const OWN_KEY = 'AMXT0PQ4Z8K2N6W1R5V9C3J7H0B4D8F2';
        const FOREIGN_KEY = 'ZQ7L2M9X4C1V8B5N0K3J6H2G9F4D1S7A';

        /** What `submitWorkflow` throws for a status-bearing orchestrator reply. */
        function orchestratorError(code: TRPCError['code'], message: string, status: number) {
          const err = new TRPCError({ code, message });
          annotateOrchestratorSubmitFailure(err, { attempt: 1, status });
          return err;
        }

        const VALIDATION = () =>
          orchestratorError(
            'BAD_REQUEST',
            'Training requires at least 5 images, but 2 were provided.',
            400
          );
        // A 4xx `submitWorkflow` has no case for reaches the caller as BAD_REQUEST.
        const NOT_FOUND = () =>
          orchestratorError('BAD_REQUEST', `The blob ${OWN_KEY} was not found.`, 404);
        const NETWORK = () =>
          new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: 'Generation services are temporarily unavailable. Please try again.',
            cause: new TypeError('fetch failed'),
          });
        const UNSAFE = () =>
          orchestratorError(
            'BAD_REQUEST',
            'GET http://upstream.example.internal:8080/v2/blobs/x failed at Fetcher.get (/srv/app/fetch.js:10:5)',
            400
          );
        const FOREIGN_ID = () =>
          orchestratorError('BAD_REQUEST', `The blob ${FOREIGN_KEY} was not found.`, 404);

        const CASES: Array<[string, () => unknown, { error: string; errorCode: string }]> = [
          [
            'a validation rejection',
            VALIDATION,
            {
              error:
                'Training could not be priced: Training requires at least 5 images, but 2 were provided.',
              errorCode: 'training-quote-rejected',
            },
          ],
          [
            'a not-found rejection naming the block‘s own key',
            NOT_FOUND,
            {
              error: `Training could not be priced: The blob ${OWN_KEY} was not found.`,
              errorCode: 'training-quote-rejected',
            },
          ],
          [
            'a network failure',
            NETWORK,
            { error: GENERIC, errorCode: 'training-quote-unavailable' },
          ],
          [
            'a rejection whose message carries a URL and a stack frame',
            UNSAFE,
            { error: REJECTED_NO_REASON, errorCode: 'training-quote-rejected' },
          ],
          [
            'a rejection naming an id the block did not send',
            FOREIGN_ID,
            { error: REJECTED_NO_REASON, errorCode: 'training-quote-rejected' },
          ],
          [
            'an unrecognised throw',
            () => new Error('Cannot read properties of undefined'),
            { error: GENERIC, errorCode: 'training-quote-unavailable' },
          ],
        ];

        function quoteThrows(make: () => unknown) {
          mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
            if (opts?.query?.whatif === true) throw make();
            return { id: 'wf_pt_1', status: 'processing', steps: [], cost: { total: 4 } };
          });
        }
        const trainingBody = () =>
          ptBody({
            $type: 'training',
            input: { trainingData: { type: 'blobs', items: [{ air: OWN_KEY, caption: 'a cat' }] } },
          });

        it.each(CASES)('estimate — %s', async (_name, make, expected) => {
          mockVerifyBlockToken.mockResolvedValue(ptClaims());
          happyUser();
          quoteThrows(make);
          const result = await caller().estimateWorkflow({
            blockToken: 'tok',
            body: trainingBody(),
          });
          expect(result.snapshot).toEqual({ workflowId: 'failed', status: 'failed', ...expected });
        });

        it.each(CASES)(
          'submit — %s: refused, nothing reserved or submitted',
          async (_name, make, expected) => {
            mockVerifyBlockToken.mockResolvedValue(ptClaims());
            happyUser();
            quoteThrows(make);
            const result = await caller().submitWorkflow({
              blockToken: 'tok',
              body: trainingBody(),
              idempotencyKey: 'idem-train-quote-failed',
            });
            expect(result.snapshot).toEqual({
              workflowId: 'failed',
              status: 'failed',
              ...expected,
            });
            expect(ptWhatIfs()).toHaveLength(1);
            expect(ptRealSubmits()).toHaveLength(0);
            expect(mockReserveAppSpend).not.toHaveBeenCalled();
            expect(blockCapIncrs()).toHaveLength(0);
            expect(mockPersistCustomComfySettle).not.toHaveBeenCalled();
            expect(mockReleaseGen).toHaveBeenCalledTimes(1);
            expect(mockFinalizeGen).not.toHaveBeenCalled();
          }
        );

        it.each([
          ['a URL and a stack frame', UNSAFE, ['upstream.example', '8080', 'Fetcher', '/srv/app']],
          ['a foreign id', FOREIGN_ID, [FOREIGN_KEY]],
          ['a network failure', NETWORK, ['fetch failed', 'Generation services']],
        ])('nothing of %s reaches the block', async (_name, make, forbidden) => {
          mockVerifyBlockToken.mockResolvedValue(ptClaims());
          happyUser();
          quoteThrows(make);
          const result = await caller().estimateWorkflow({
            blockToken: 'tok',
            body: trainingBody(),
          });
          const wire = JSON.stringify(result);
          for (const text of forbidden) expect(wire).not.toContain(text);
        });

        // The level follows THIS classification, not the generic tRPC client-fault
        // table: only an outcome caused by the request or the viewer is a warning. Our
        // own token refused (401), an upstream timeout (408) and a blob refresh that
        // failed in transit are ours, so they are errors.
        const BLOB_REFRESH_MESSAGE =
          'Failed to refresh image URL for blob: BLOB1. Please try uploading the image again.';

        it('a blob the orchestrator says is gone is a rejection with a host-written reason', async () => {
          mockVerifyBlockToken.mockResolvedValue(ptClaims());
          happyUser();
          quoteThrows(() => {
            const err = new TRPCError({ code: 'BAD_REQUEST', message: BLOB_REFRESH_MESSAGE });
            annotateOrchestratorMissingBlob(err);
            return err;
          });
          const result = await caller().estimateWorkflow({
            blockToken: 'tok',
            body: trainingBody(),
          });
          expect(result.snapshot).toEqual({
            workflowId: 'failed',
            status: 'failed',
            error:
              'Training could not be priced: An image in the training data is no longer available. Upload it again.',
            errorCode: 'training-quote-rejected',
          });
        });

        // [INVARIANT GUARD] a failed quote changes nothing for a non-training step.
        it('a NON-training step whose quote throws still submits at maxBuzz, uncoded', async () => {
          mockVerifyBlockToken.mockResolvedValue(ptClaims());
          happyUser();
          quoteThrows(VALIDATION);
          const result = await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
          expect(result.snapshot.workflowId).toBe('wf_pt_1');
          expect(result.snapshot).not.toHaveProperty('errorCode');
          expect(mockReserveAppSpend).toHaveBeenCalledWith('apb_test', MAX_BUZZ);
          expect(ptRealSubmits()[0][0].body.steps[0].timeout).toBe('00:00:20');
        });
      });

      it('estimate of a QUOTED training step still answers max(maxBuzz, quote)', async () => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(31, 31);
        const result = await caller().estimateWorkflow({
          blockToken: 'tok',
          body: ptBody({ $type: 'training' }),
        });
        expect(result.snapshot).toEqual({
          workflowId: 'wf_estimate',
          status: 'pending',
          cost: { total: 31, quoted: 31 },
        });
      });

      // [INVARIANT GUARD] non-training estimates keep degrading to the ceiling.
      it('estimate of an unquoted NON-training `trainingData` still answers maxBuzz', async () => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(null, 4);
        const result = await caller().estimateWorkflow({
          blockToken: 'tok',
          body: ptBody({ $type: 'trainingData' }),
        });
        expect(result.snapshot).toEqual({
          workflowId: 'wf_estimate',
          status: 'pending',
          cost: { total: MAX_BUZZ, quoted: null },
        });
      });
    });

    it('persists a settle record at the RESERVED ceiling, with constant labels', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(31, 31);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(mockPersistCustomComfySettle).toHaveBeenCalledWith(
        expect.objectContaining({
          workflowId: 'wf_pt_1',
          ceiling: 31,
          // 🔴 CONSTANT, never the `$type` — the metric these label is
          // cardinality-bounded and the `$type` set is open by construction.
          engine: 'passthrough',
          recipe: '__passthrough__',
        })
      );
    });

    it('gates on the per-call budget using the RESERVATION, and spends nothing when over', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: 30 }));
      happyUser();
      ptQuoting(31, 31);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(result.snapshot).toMatchObject({
        workflowId: 'failed',
        status: 'failed',
        cost: { total: 31 },
      });
      expect(ptRealSubmits(), 'the free QUOTE may run; NOTHING may be SPENT').toHaveLength(0);
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });

    it('reserves on the PER-APP aggregate cap and refunds it when the submit throws', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
        if (opts?.query?.whatif === true) {
          return { id: 'wf_quote', status: 'unassigned', steps: [], cost: { total: 5 } };
        }
        throw new Error('orchestrator down');
      });
      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ptBody() })).rejects.toThrow(
        /orchestrator down/
      );
      expect(mockRefundAppSpend).toHaveBeenCalledWith(
        'system:blocks:app-spend-cap:apb_test:day',
        MAX_BUZZ
      );
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        MAX_BUZZ
      );
    });

    // 🔴 THE SETTLE SEAM, JOINED ON THE REDIS KEY — not two samples of one side.
    //
    // `custom-comfy-settle.service.test.ts` proves the `max(0, ceiling - actual)`
    // clamp in isolation and the tests above prove what this arm RESERVES.
    // Neither says the two are joined, and a first version of this block did not
    // either: it fed a hand-read mock argument to the real settle over a
    // `get` that answered for ANY key, so `persistCustomComfySettle({ workflowId:
    // <wrong id> })` or a changed key prefix survived.
    //
    // Both halves run for real against ONE key-addressed store, so the write key
    // and the read key must agree, the record round-trips through JSON, and `del`
    // returns a truthful value — which is also the only way the double-refund
    // guard (`if (removed !== 1) return`) is reachable at all.
    describe('settle-to-actual, through the real persist AND the real settle', () => {
      function withRedisStore() {
        const store = new Map<string, string>();
        mockSysRedis.set.mockImplementation(async (k: unknown, v: unknown) => {
          store.set(String(k), String(v));
          return 'OK';
        });
        mockSysRedis.get.mockImplementation(async (k: unknown) => store.get(String(k)) ?? null);
        mockSysRedis.del.mockImplementation(async (k: unknown) =>
          store.delete(String(k)) ? 1 : 0
        );
        return store;
      }

      async function realSettleModule() {
        return vi.importActual<typeof CustomComfySettleModule>(
          '~/server/services/blocks/custom-comfy-settle.service'
        );
      }

      /** Submit for real, then replay the persisted record through the real persist. */
      async function submitAndPersist(quoted: number, realized: number) {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(quoted, realized);
        const store = withRedisStore();
        await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
        const record = mockPersistCustomComfySettle.mock.calls[0][0] as Parameters<
          typeof CustomComfySettleModule.persistCustomComfySettle
        >[0];
        const { persistCustomComfySettle: realPersist } = await realSettleModule();
        await realPersist(record);
        expect(store.size, 'the real persist must have written a record').toBe(1);
        return { record, store };
      }

      it('an over-run refunds NOTHING — the counters stay at what the router reserved', async () => {
        const { record } = await submitAndPersist(31, 31);
        expect(record.ceiling).toBe(31);
        // 🔴 JOINED ON THE KEY: the record names the SAME cap key the submit
        // INCR'd. A record carrying a stale or wrong key would refund the wrong
        // counter and this is the only assertion that can see it.
        const reservedKey = mockSysRedis.incrBy.mock.calls
          .map((c) => String(c[0]))
          .find((k) => k.startsWith('system:blocks:buzz-cap:'));
        // Both sides `undefined` would satisfy the equality below, so pin the
        // shape first.
        expect(reservedKey).toMatch(/^system:blocks:buzz-cap:42:/);
        expect(record.buzzCapKey).toBe(reservedKey);
        // Read off what `reserveAppSpend` RETURNED rather than restated.
        // ⚠️ Honest about what that buys: the mock's `dailyKey` is itself a
        // constant, so this has the same discriminating power as the literal it
        // replaced — a recompute would land on today's real UTC date and the
        // literal already killed it. It is here so the assertion names its
        // source, not because it is stronger.
        const returnedKey = (
          await (mockReserveAppSpend.mock.results[0].value as Promise<{ dailyKey: string }>)
        ).dailyKey;
        expect(record.appSpendKey).toBe(returnedKey);

        mockSysRedis.decrBy.mockClear();
        mockRefundAppSpend.mockClear();
        const { settleCustomComfySpend: realSettle } = await realSettleModule();
        await realSettle({ workflowId: 'wf_pt_1', actualCost: 55 });

        expect(mockSysRedis.decrBy).not.toHaveBeenCalled();
        expect(mockRefundAppSpend).not.toHaveBeenCalled();
      });

      it('a cheaper run refunds the difference on the key the submit reserved', async () => {
        const { record } = await submitAndPersist(31, 31);
        mockSysRedis.decrBy.mockClear();
        const { settleCustomComfySpend: realSettle } = await realSettleModule();
        mockRefundAppSpend.mockClear();
        await realSettle({ workflowId: 'wf_pt_1', actualCost: 6 });
        expect(mockSysRedis.decrBy).toHaveBeenCalledWith(record.buzzCapKey, 25);
        // 🔴 THE PER-APP LEG TOO. A record persisted with `appSpendKey: null`
        // leaves that cap counted at the ceiling forever, and the over-run test
        // above cannot see it (a zero refund is correct there either way).
        expect(mockRefundAppSpend).toHaveBeenCalledWith(record.appSpendKey, 25);
      });

      // A second terminal observation refunds nothing because the record is
      // CONSUMED — `del` removes it, so the second `get` misses.
      //
      // ⚠️ THIS IS NOT THE DOUBLE-REFUND GUARD (`if (removed !== 1) return`).
      // That guard only fires on a CONCURRENT pair where both reads see the
      // record and only one `del` wins, which a sequential key-addressed store
      // cannot produce — measured: deleting the guard leaves this green. The
      // guard has its own test in `custom-comfy-settle.service.test.ts`.
      it('a SECOND terminal observation refunds nothing (the record is consumed)', async () => {
        await submitAndPersist(31, 31);
        const { settleCustomComfySpend: realSettle } = await realSettleModule();
        await realSettle({ workflowId: 'wf_pt_1', actualCost: 6 });
        mockSysRedis.decrBy.mockClear();
        await realSettle({ workflowId: 'wf_pt_1', actualCost: 6 });
        expect(mockSysRedis.decrBy).not.toHaveBeenCalled();
      });

      // 🔴 THE CEILING, AT A QUOTE BELOW THE DECLARED ONE. Every other assertion
      // in this block runs at quote 31 == ceiling, so `ceiling` in the persist
      // call cannot be told from `quotedBuzz` there — including the `25` the
      // cheaper-run test derives from the record itself.
      it('persists the DECLARED ceiling when the quote is LOWER', async () => {
        const { record } = await submitAndPersist(5, 5);
        expect(record.ceiling).toBe(MAX_BUZZ);
      });

      // The write key and the read key are the same derivation — a settle that
      // looked under a different id would find nothing and refund nothing, which
      // is indistinguishable from "already settled" without this.
      it('the record is stored under the SUBMITTED workflow id', async () => {
        const { store } = await submitAndPersist(31, 31);
        expect([...store.keys()][0]).toContain('wf_pt_1');
      });
    });
  });

  // Every pre-approval token (CLI dev token, dev tunnel, private run, review
  // run-for-real) carries the budget `resolveDevBuzzBudget` mints; dev and private-run
  // tokens are exercised here, and this gate is where that number meets a real price. A 3D step is quoted at ~390, so a budget below that
  // means such an app can run in production but can never be developed or reviewed.
  // The budget is minted by the REAL clamp rather than restated, so the test follows
  // the cap; 6301 is a manifest ask above it that is not a multiple of it.
  describe('a pre-approval token can afford a 3D-priced step [REG]', () => {
    const MANIFEST_BUDGET = 6301;
    const mintedBudget = () =>
      resolveDevBuzzBudget(['ai:write:budgeted'], undefined, MANIFEST_BUDGET);
    // The explicit `step: undefined` is what the wire type's pass-through arm requires.
    const stepBody = () => ({ ...ptBody(), step: undefined });
    // Each token reserves on its own counter: a private run on its per-app key.
    const TOKENS = [
      ['dev', { dev: true }, /^system:blocks:buzz-cap:42:/],
      [
        'private-run',
        { privateRun: true, privateRunAudience: 'owner' },
        /^system:blocks:private-run-buzz-cap:42:/,
      ],
    ] as const;

    it.each(TOKENS)('a %s token submits a step quoted at 390', async (_name, over, key) => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: mintedBudget(), ...over }));
      happyUser();
      ptQuoting(390, 390);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.error).toBeUndefined();
      expect(result.snapshot.workflowId).toBe('wf_pt_1');
      expect(ptRealSubmits()).toHaveLength(1);
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(expect.stringMatching(key), 390);
    });

    // The App Assistant preview: the budget its mint now signs from the app's declared
    // `page.buzzBudgetPerGen` (3210 here), against a Meshy-like step quoted at 1560. The
    // flat default (1000) refused exactly this job; the control below pins that.
    it('a dev token minted at a declared 3210 submits a step quoted at 1560', async () => {
      const budget = resolveDevBuzzBudget(['ai:write:budgeted'], undefined, 3210);
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: budget, dev: true }));
      happyUser();
      ptQuoting(1560, 1560);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.error).toBeUndefined();
      expect(result.snapshot.workflowId).toBe('wf_pt_1');
      expect(ptRealSubmits()).toHaveLength(1);
    });

    it('control: at the flat dev default the same 1560 step is refused for budget', async () => {
      const budget = resolveDevBuzzBudget(['ai:write:budgeted']);
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: budget, dev: true }));
      happyUser();
      ptQuoting(1560, 1560);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toMatchObject({
        workflowId: 'failed',
        status: 'failed',
        error: 'insufficient buzz budget: step ceiling 1560 exceeds budget 1000',
      });
      expect(ptRealSubmits()).toHaveLength(0);
    });

    // The estimate of the same job says, before any Spend, whether that submit will be
    // refused for budget: 999 and 3210 sit either side of the 1560 quote.
    it('the estimate flags a 1560 step over a 999 budget, with the budget', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: 999, dev: true }));
      happyUser();
      ptQuoting(1560, 1560);
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toEqual({
        workflowId: 'wf_estimate',
        status: 'pending',
        cost: { total: 1560, quoted: 1560 },
        overBudget: true,
        budget: 999,
      });
    });

    // The flag predicts the refusal: at each side of the boundary the estimate's
    // `overBudget` and the submit's budget refusal must agree. Equal to the budget passes.
    it.each([
      [1559, true],
      [1560, false],
    ])(
      'at budget %j a 1560 step: estimate over-budget and submit refused agree (%j)',
      async (budget, refused) => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: budget, dev: true }));
        happyUser();
        ptQuoting(1560, 1560);
        const estimate = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
        expect(estimate.snapshot.overBudget === true).toBe(refused);
        const submit = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
        expect(
          submit.snapshot.error ===
            `insufficient buzz budget: step ceiling 1560 exceeds budget ${budget}`
        ).toBe(refused);
        expect(ptRealSubmits()).toHaveLength(refused ? 0 : 1);
      }
    );

    it('the estimate does not flag the same step under a 3210 budget', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: 3210, dev: true }));
      happyUser();
      ptQuoting(1560, 1560);
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toEqual({
        workflowId: 'wf_estimate',
        status: 'pending',
        cost: { total: 1560, quoted: 1560 },
      });
    });

    it.each(TOKENS)('a %s token is still refused a step quoted above 5000', async (_name, over) => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: mintedBudget(), ...over }));
      happyUser();
      ptQuoting(5037, 5037);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toMatchObject({
        workflowId: 'failed',
        status: 'failed',
        error: 'insufficient buzz budget: step ceiling 5037 exceeds budget 5000',
      });
      expect(ptRealSubmits()).toHaveLength(0);
    });

    // The per-call cap is above the private-run aggregate, so one step can fit the
    // budget and still be refused by the aggregate from an untouched counter.
    it('a private-run step inside the budget but above the private-run cap is refused by that cap', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        ptClaims({ buzzBudget: mintedBudget(), privateRun: true, privateRunAudience: 'owner' })
      );
      happyUser();
      ptQuoting(2501, 2501);
      mockSysRedis.incrBy.mockImplementation(async (_key: string, n: number) => n);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot).toMatchObject({ workflowId: 'failed', status: 'failed' });
      expect(result.snapshot.error).toContain('this step may cost up to 2501');
      expect(result.snapshot.error).toContain('cap is 2500');
      expect(mockSysRedis.incrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:private-run-buzz-cap:42:/),
        2501
      );
      expect(ptRealSubmits()).toHaveLength(0);
    });
  });

  describe('gates and bookkeeping this arm inherits (not a complete ledger)', () => {
    // ⚠️ THIS GRADES THE OUTER PROCEDURE'S GATE, NOT THE HANDLER'S COPY — and the
    // difference was measured, not assumed: deleting the handler's own
    // `buzzBudget` narrowing leaves this green, because `submitWorkflow` refuses
    // the token first. Kept because the refusal on THIS body shape is worth
    // pinning (without it the static gate would compare `ceiling > undefined`
    // and open), but it must not be read as covering the in-handler belt. That
    // copy is defense-in-depth and is labelled as such at the call site.
    it('REFUSES a token with no buzzBudget, before anything is reserved', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: undefined }));
      happyUser();
      ptQuoting(5, 5);
      // 🔴 THE EXACT OUTER MESSAGE. The handler's own copy throws
      // `'pass-through step: block token missing budget'`, so this string proves
      // WHICH gate fired rather than leaving it to a comment — and proves the
      // in-handler copy was never reached.
      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ptBody() })).rejects.toThrow(
        /^block token missing budget$/
      );
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });

    // The per-app cap DENIAL exit — three things must happen on it (refund the
    // per-user leg, release the idempotency claim, no submit) and each is a
    // separate chance for this copy to diverge from the sibling it was written
    // from.
    it('refunds the per-user leg and spends nothing when the PER-APP cap denies', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      mockReserveAppSpend.mockResolvedValue({ allowed: false, reason: 'velocity' });
      const result = await caller().submitWorkflow({
        blockToken: 'tok',
        body: ptBody(),
        // The claim must be RELEASED on this exit — no money moved, so a genuine
        // retry has to be able to run. Unreachable without a key.
        idempotencyKey: 'pt-denial',
      });
      expect(result.snapshot).toMatchObject({ workflowId: 'failed', status: 'failed' });
      expect(result.snapshot.error).toMatch(/rate limit/);
      expect(ptRealSubmits()).toHaveLength(0);
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        MAX_BUZZ
      );
      expect(mockReleaseGen).toHaveBeenCalledWith('42:apb_test:pt-denial');
    });

    // 🔴 THE DEV-SESSION LEG, WHICH NOTHING IN THIS DESCRIBE DROVE. The
    // `not.toHaveBeenCalled()` assertion it replaces could not fail — the tunnel
    // lookup defaults to null — so the whole fourth reservation could be deleted
    // from this handler and stay green.
    // 🔴 QUOTE 31 AGAINST maxBuzz 20, SO THE RESERVED AMOUNT IS PINNED. At a
    // quote below the declared ceiling the two are the same number and a
    // `body.maxBuzz` mutant in the dev-session reserve cannot be seen.
    it('reserves the CEILING on the DEV-SESSION cap, and refunds every leg when it denies', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(31, 31);
      mockGetActiveDevTunnel.mockResolvedValue({
        sessionId: 'dts_pt',
        spendCapBuzz: 100,
      } as never);
      mockReserveDevSessionBuzz.mockResolvedValue({ allowed: false, total: 95 });

      const result = await caller().submitWorkflow({
        blockToken: 'tok',
        body: ptBody(),
        // This exit has its own `releaseGenIdempotency`, unreachable without a key.
        idempotencyKey: 'pt-dev-denial',
      });

      expect(mockReserveDevSessionBuzz).toHaveBeenCalledWith('dts_pt', 31, 100);
      expect(result.snapshot.error).toMatch(/dev tunnel session Buzz cap reached/);
      expect(ptRealSubmits()).toHaveLength(0);
      expect(mockRefundAppSpend).toHaveBeenCalledWith(
        'system:blocks:app-spend-cap:apb_test:day',
        31
      );
      expect(mockSysRedis.decrBy).toHaveBeenCalledWith(
        expect.stringMatching(/^system:blocks:buzz-cap:42:/),
        31
      );
      expect(mockReleaseGen).toHaveBeenCalledWith('42:apb_test:pt-dev-denial');
    });

    // 🔴 THE OTHER DIRECTION, at a quote BELOW the declared ceiling. The denial
    // test above runs at quote 31 so `ceiling === quotedBuzz` there; without this
    // one at quote 5 the mirror mutant (`ceiling` → `quotedBuzz ?? maxBuzz`)
    // survives, because both readings give 31. `reserveAppSpend` is covered from
    // both sides for the same reason.
    it('reserves on the DEV-SESSION cap on a SUCCESSFUL submit too', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      mockGetActiveDevTunnel.mockResolvedValue({
        sessionId: 'dts_pt',
        spendCapBuzz: 100,
      } as never);
      const result = await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(result.snapshot.workflowId).toBe('wf_pt_1');
      expect(mockReserveDevSessionBuzz).toHaveBeenCalledWith('dts_pt', MAX_BUZZ, 100);
      expect(mockPersistCustomComfySettle).toHaveBeenCalledWith(
        expect.objectContaining({ devSessionId: 'dts_pt' })
      );
    });

    // The dev-session leg must also be REFUNDED on a throw after reserving —
    // nothing in this describe drove that path with a tunnel active, so the
    // reservation's recorded cost was unpinned.
    it('refunds the DEV-SESSION leg at the CEILING when the submit throws', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      mockGetActiveDevTunnel.mockResolvedValue({
        sessionId: 'dts_pt',
        spendCapBuzz: 100,
      } as never);
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
        if (opts?.query?.whatif === true) {
          return { id: 'wf_quote', status: 'unassigned', steps: [], cost: { total: 31 } };
        }
        throw new Error('orchestrator down');
      });
      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ptBody() })).rejects.toThrow(
        /orchestrator down/
      );
      expect(mockRefundDevSessionBuzz).toHaveBeenCalledTimes(1);
      expect(mockRefundDevSessionBuzz).toHaveBeenCalledWith('dts_pt', 31);
    });

    // 🔴 THE MIRROR, AT A QUOTE BELOW THE DECLARED CEILING. At quote 31 the
    // ceiling and the quote are the same number, so the test above alone cannot
    // tell `cost: ceiling` from `cost: quotedBuzz` — the same fixture-constant
    // collision the reserve leg already has both directions for.
    it('refunds the DEV-SESSION leg at maxBuzz when the quote is LOWER', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      mockGetActiveDevTunnel.mockResolvedValue({
        sessionId: 'dts_pt',
        spendCapBuzz: 100,
      } as never);
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) => {
        if (opts?.query?.whatif === true) {
          return { id: 'wf_quote', status: 'unassigned', steps: [], cost: { total: 5 } };
        }
        throw new Error('orchestrator down');
      });
      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ptBody() })).rejects.toThrow(
        /orchestrator down/
      );
      expect(mockRefundDevSessionBuzz).toHaveBeenCalledTimes(1);
      expect(mockRefundDevSessionBuzz).toHaveBeenCalledWith('dts_pt', MAX_BUZZ);
    });

    // 🔴 NO APP-CONTROLLED STRING IN THE ORCHESTRATOR TAG ARRAY. That array
    // carries `app-block:<appId>`, which `assertBlockWorkflowTaggedForApp` and
    // `queryAppWorkflows` treat as the app-scoping boundary; the other arms put
    // a bounded server-side id in the `baseModel` slot and this one must too.
    it('stamps a CONSTANT in the tag slot, never the submitted $type', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ $type: 'imageGen' }) });
      const tags: string[] = ptRealSubmits()[0][0].body.tags;
      expect(tags).toContain('app-block:app_test');
      expect(tags).not.toContain('imageGen');
      expect(tags).toContain('passthrough');
    });

    it('refuses a $type shaped like a tag at the wire, before any submit', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      for (const $type of ['app-block:app_someone_else', 'a:b']) {
        await expect(
          caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ $type }) })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      expect(ptRealSubmits()).toHaveLength(0);
    });

    // civitai-app-starters#541 — `/models/train/from-orchestrator` admits only
    // workflows carrying the training tag, so without it a block-run training
    // can never reach the publish wizard.
    it.each(['training', 'imageResourceTraining'])(
      'adds the training tag to a `%s` submit and its quote, keeping app-block provenance',
      async ($type) => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(5, 5);
        await caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ $type }) });
        for (const call of [ptRealSubmits()[0], ptWhatIfs()[0]]) {
          const tags: string[] = call[0].body.tags;
          expect(tags).toContain(TRAINING_WORKFLOW_TAG);
          expect(tags).toContain('app-block:app_test');
          expect(tags).toContain('passthrough');
        }
      }
    );

    it.each([PT_TYPE, 'trainingData'])(
      'does NOT add the training tag to `%s` (submit or quote)',
      async ($type) => {
        mockVerifyBlockToken.mockResolvedValue(ptClaims());
        happyUser();
        ptQuoting(5, 5);
        await caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ $type }) });
        expect(ptRealSubmits()[0][0].body.tags).not.toContain(TRAINING_WORKFLOW_TAG);
        expect(ptWhatIfs()[0][0].body.tags).not.toContain(TRAINING_WORKFLOW_TAG);
      }
    );

    // The price-check counter is the only thing that can tell "the block saw a
    // live quote" from "the orchestrator stopped pricing and every job silently
    // fell back to its declared ceiling" — which this arm does by design.
    it('the SUBMIT phase emits a PAIR — `quoted` and `absent`, never the estimate labels', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      // 🔴 ONE EMIT, NOT "at least one". Emitting both outcomes on a single
      // quote is the failure that makes the ratio unreadable, and the ratio is
      // the counter's whole purpose.
      expect(mockRecordStepPriceCheck).toHaveBeenCalledTimes(1);
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith('__passthrough__', 'quoted');

      mockRecordStepPriceCheck.mockClear();
      ptQuoting(null, 4);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      // 🔴 `absent`, NOT `estimate_absent`. This is the SUBMIT phase — the one
      // event with money behind it — and the counter defines `estimate_*` as
      // "before any spend exists". Filing it there blends it with estimate
      // traffic and hides the outage.
      expect(mockRecordStepPriceCheck).toHaveBeenCalledTimes(1);
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith('__passthrough__', 'absent');
    });

    it('the ESTIMATE phase emits the estimate-phase labels', async () => {
      mockRecordStepPriceCheck.mockClear();
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().estimateWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(mockRecordStepPriceCheck).toHaveBeenCalledTimes(1);
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith('__passthrough__', 'estimate_quoted');

      // The token-mint failure branch — the one that fires during exactly the
      // outage the counter exists to detect.
      mockRecordStepPriceCheck.mockClear();
      mockGetOrchestratorToken.mockRejectedValue(new Error('no token'));
      await caller().estimateWorkflow({ blockToken: 'tok', body: ptBody() });
      expect(mockRecordStepPriceCheck).toHaveBeenCalledWith('__passthrough__', 'estimate_absent');
    });

    // 🔴 THE AUDIT DIMENSION. The source carries a full argument for why the
    // submitted `$type` must be the `detail` dimension — without it every
    // pass-through submit is indistinguishable from every other in
    // `block_scope_invocations`, on the arm whose whole point is that the type
    // set is open. Nothing else observes that decision.
    it('writes the submitted $type as the activity-row dimension', async () => {
      vi.mocked(recordScopeInvocation).mockClear();
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      await vi.waitFor(() => expect(vi.mocked(recordScopeInvocation)).toHaveBeenCalled());
      expect(vi.mocked(recordScopeInvocation).mock.calls[0][0]).toMatchObject({
        scope: 'ai:write:budgeted',
        endpoint: 'workflow:submit',
        detail: { action: 'workflow.submit', step: PT_TYPE, variant: 'passthrough' },
      });
    });

    it('is PAGE-ONLY — a model-bound token is refused', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ appBlockId: 'apb_test' }));
      happyUser();
      ptQuoting(5, 5);
      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ptBody() })).rejects.toThrow(
        /page-only/
      );
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('requires the ai:write:budgeted scope', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ scopes: [] }));
      happyUser();
      await expect(caller().submitWorkflow({ blockToken: 'tok', body: ptBody() })).rejects.toThrow(
        /ai:write:budgeted/
      );
    });

    it('records a spend-attribution row with no model binding', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      await new Promise((r) => setTimeout(r, 0));
      expect(mockRecordSpendAttribution).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 42,
          workflowId: 'wf_pt_1',
          appBlockId: 'apb_test',
          modelId: null,
          sharedContentKey: null,
        })
      );
    });

    // 🔴 THE GENERATION TYPE. Until this arm passed one, EVERY pass-through
    // generation recorded `generation_type: NULL` — the value was simply not
    // handed to the writer, and NULL is a legitimate value in that column, so
    // nothing surfaced it. An untyped spend event can never be typed
    // retrospectively, and the per-generation-type author fee keys on this.
    // End-to-end rather than a resolver unit test: what proves the wiring is
    // live is reading what the real handler actually passed.
    it('stamps the generation type as `step:<submitted $type>` on the spend attribution', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().submitWorkflow({ blockToken: 'tok', body: ptBody() });
      // `vi.waitFor`, matching every other spend-attribution assertion in this
      // file — a bare `setTimeout(0)` races the fire-and-forget write on a busy box.
      await vi.waitFor(() => expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1));
      const stamped = mockRecordSpendAttribution.mock.calls[0][0].generationType;
      // 🔴 THE ONE LOAD-BEARING LINE, and a literal — never re-derived from the
      // resolver under test. Two companions were written and DELETED: a
      // `.not.toBeNull()` that CANNOT see this defect (the pre-change code omitted
      // the field, so the value was `undefined`, and `expect(undefined)
      // .not.toBeNull()` passes), and a `.not.toBeUndefined()` that is strictly
      // implied by this equality. Neither added coverage; the first actively
      // misdirected, which is worse.
      expect(stamped).toBe('step:imageBackgroundRemoval');
    });

    it('NAMESPACES a $type that collides with a kind key — never bare `training`', async () => {
      // 🔴 THE REASON THE VALUE IS PREFIXED, asserted at the call site the money
      // flows through. `textToImage` is itself a live orchestrator `$type`
      // (measured against `WorkflowStepTemplate.discriminator.mapping`), so a bare
      // `$type` here would be indistinguishable from a genuine
      // `kind:'textToImage'` submit — and priced as one.
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await caller().submitWorkflow({
        blockToken: 'tok',
        body: ptBody({ $type: 'training' }),
      });
      await vi.waitFor(() => expect(mockRecordSpendAttribution).toHaveBeenCalledTimes(1));
      const stamped = mockRecordSpendAttribution.mock.calls[0][0].generationType;
      expect(stamped).toBe('step:training');
      expect(stamped).not.toBe('training');
    });

    // The collision this namespacing was written for is now closed at the door instead:
    // `textToImage` is retired, so the arm refuses it rather than stamping it. The
    // namespacing above is what proves no PAST submit was miscounted as a body-kind one
    // — prod recorded `step:imageBackgroundRemoval` and no `step:textToImage` at all.
    it('refuses a bare textToImage outright — the step type is retired', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      await expect(
        caller().submitWorkflow({ blockToken: 'tok', body: ptBody({ $type: 'textToImage' }) })
      ).rejects.toThrow(/platform-internal and cannot be submitted by an app block/);
      expect(mockRecordSpendAttribution).not.toHaveBeenCalled();
    });

    it('IDEMPOTENCY: a replayed submit does not double-charge', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(5, 5);
      const first = await caller().submitWorkflow({
        blockToken: 'tok',
        body: ptBody(),
        idempotencyKey: 'pt-key',
      });
      const second = await caller().submitWorkflow({
        blockToken: 'tok',
        body: ptBody(),
        idempotencyKey: 'pt-key',
      });
      expect(first.snapshot.workflowId).toBe('wf_pt_1');
      expect(second.snapshot.workflowId).toBe('wf_pt_1');
      expect(ptRealSubmits()).toHaveLength(1);
      expect(mockReserveAppSpend).toHaveBeenCalledTimes(1);
      for (const call of ptWhatIfs()) {
        expect(call[0].body.externalId).toBeUndefined();
      }
    });
  });

  // 🔴 THE REGISTRY ARM IS UNTOUCHED. The two share a discriminant, so a routing
  // mistake sends a registered body down the wrong handler — where `getStep`
  // would not be consulted, the param `.strict()` schema would not run, and the
  // moderation posture would not dispatch.
  describe('🔴 `cost.quoted` — the quote beside the reservation', () => {
    // `total` is the reservation, `max(maxBuzz, quote)`; `quoted` is the quote on its
    // own, so an app can show the price when `maxBuzz` floors the reservation above
    // it. Every maxBuzz/quote pair is distinct, and one maxBuzz is not 250
    // (`INLINE_MAX_BUZZ`), so a mutant returning `body.maxBuzz` or `total` as the
    // quote is red on a value the right answer cannot produce.
    async function estimateCost(body: Record<string, unknown>) {
      const result = await caller().estimateWorkflow({ blockToken: 'tok', body: body as never });
      return result.snapshot.cost;
    }

    it('a quote BELOW maxBuzz: total is the reservation, quoted is the price', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(125, 125);
      expect(await estimateCost(ptBody({ maxBuzz: 250 }))).toEqual({ total: 250, quoted: 125 });

      ptQuoting(95, 95);
      expect(await estimateCost(ptBody({ maxBuzz: 170 }))).toEqual({ total: 170, quoted: 95 });
    });

    it('a quote ABOVE maxBuzz: both are the quote', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(310, 310);
      expect(await estimateCost(ptBody({ maxBuzz: 170 }))).toEqual({ total: 310, quoted: 310 });
    });

    it('an unmintable token: quoted is null — present, not absent — and total is maxBuzz', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(125, 125);
      mockGetOrchestratorToken.mockRejectedValue(new Error('no token'));
      const cost = await estimateCost(ptBody({ maxBuzz: 140 }));
      expect(cost).toEqual({ total: 140, quoted: null });
      expect(cost).toHaveProperty('quoted', null);
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('an unpriced whatif (no cost on the reply): quoted is null, total is maxBuzz', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(null, 4);
      const cost = await estimateCost(ptBody({ maxBuzz: 140 }));
      expect(cost).toEqual({ total: 140, quoted: null });
      expect(cost).toHaveProperty('quoted', null);
      // Positive control: the whatif really ran and came back unpriced.
      expect(ptWhatIfs()).toHaveLength(1);
    });

    it('a BATCH cell carries quoted exactly as the single estimate does', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      mockCheckBlockEstimateCellsRateLimit.mockResolvedValue({ allowed: true });
      ptQuoting(125, 125);
      const body = ptBody({ maxBuzz: 250 });
      const batch = await caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: [body] });
      expect(batch.snapshots[0].cost).toEqual({ total: 250, quoted: 125 });
      expect(batch.aggregate.total).toBe(250);
    });

    it('a SUBMIT snapshot does not carry it', async () => {
      // Invariant guard: `quoted` belongs to the estimate only.
      mockVerifyBlockToken.mockResolvedValue(ptClaims({ buzzBudget: 400 }));
      happyUser();
      ptQuoting(125, 117);
      const result = await caller().submitWorkflow({
        blockToken: 'tok',
        body: ptBody({ maxBuzz: 250 }),
      });
      expect(result.snapshot.workflowId).toBe('wf_pt_1');
      expect(result.snapshot.cost).not.toHaveProperty('quoted');
    });
  });

  describe('the REGISTRY arm still routes to the registry handler', () => {
    it('a registered step id still parses params through the entry schema', async () => {
      mockVerifyBlockToken.mockResolvedValue(ptClaims());
      happyUser();
      ptQuoting(1, 1);
      const err = await caller()
        .submitWorkflow({
          blockToken: 'tok',
          body: { kind: 'step', step: 'convert-image', params: { nonsense: true } },
        })
        .then(
          () => null,
          (e: unknown) => e
        );
      // The per-entry `.strict()` schema refused it — only the registry handler
      // runs that.
      expect((err as TRPCError).code).toBe('BAD_REQUEST');
      expect((err as TRPCError).message).toMatch(/invalid params for step 'convert-image'/);
    });
  });
});

/**
 * THE VIEWER-FACING PRICE DISCLOSURE FOR THE PER-GENERATION AUTHOR FEE.
 *
 * 🔴 WHAT WAS BROKEN, AND WHY A GREEN SUITE DID NOT SAY SO. The submit paths add
 * the author fee to `cost` before every guardrail, so once the fee flag flips a
 * viewer shown `N` is debited `N + fee`. Worse, the app's token carries a
 * per-call Buzz ceiling and the fee is INSIDE that gate, so an app sized near
 * its ceiling is refused outright with `insufficient buzz budget` — which reaches
 * the viewer as "the app is broken" rather than as a price. Nothing failed,
 * because every estimate test asserted the orchestrator's own number and the
 * estimate never asked about the fee at all.
 *
 * So the regression is exactly: the total an ESTIMATE returns must include the
 * fee the SUBMIT will charge. Red at `origin/main` on the two priceable arms.
 *
 * 🔴 THE FLAG DEFAULTS TO `false` FOR THE WHOLE SUITE AND IS DRIVEN TO `true`
 * ONLY HERE. That keeps every other expectation in this file byte-identical and
 * makes these tests the only ones whose subject is the fee.
 *
 * 🔴 THE FEE IS COMPUTED FOR REAL. Only the FLAG and the PAYEE LOOKUP are
 * mocked; `computeBlockAuthorFee` runs against the live platform config, so
 * these assertions pin the wiring rather than a stub's return. The fixture base
 * (200) is chosen so the fee (10) is distinct from the generation totals (12, 4)
 * and from the asserted sums (22, 14) — a fixture whose numbers collide with the
 * constant cannot see a mutant that hardcodes it.
 */
describe('blocks workflow — author-fee price disclosure', () => {
  /** The app owner. NOT the viewer (`user:42`), or the quote skips self-dealing. */
  const APP_OWNER_ID = 777;
  /** `cost.base` on the whatIf. 5% of 200 = 10, which beats the 1 ⚡ flat leg. */
  const FEE_BASE = 200;
  /** What `computeBlockAuthorFee` returns for that base on the default config. */
  const EXPECTED_FEE = 10;
  /**
   * A SECOND base, used by the step arm — and the reason it exists is a measured
   * hole, not symmetry.
   *
   * 🔴 EVERY PRICEABLE ASSERTION IN THIS SUITE USED ONE BASE, SO A MUTANT THAT
   * HARDCODED `feeBuzz = 10` INSIDE `quoteBlockAuthorFee` SURVIVED ALL 441 TESTS.
   * Distinctness among the OTHER fixture numbers buys nothing against a mutant
   * that hardcodes the single value they all assert — the control is to feed a
   * base the constant CANNOT produce and watch the output move. 5% of 640 = 32.
   *
   * ⚠️ THE DISTINCTNESS IS GUARANTEED BY THE TWO ARMS ASSERTING DIFFERENT SUMS,
   * NOT BY AN ASSERTION ABOUT THESE CONSTANTS. An `expect(EXPECTED_FEE_2).not
   * .toBe(EXPECTED_FEE)` used to sit in the step regression test; it compared two
   * literals in this file, so no mutation of any production file could redden it.
   * It was fixture integrity wearing a control's clothes — the shape the note a
   * hundred lines above condemns — and it is gone rather than kept as decoration.
   */
  const FEE_BASE_2 = 640;
  const EXPECTED_FEE_2 = 32;

  function feeLive() {
    mockIsAppBlocksAuthorFeeEnabled.mockResolvedValue(true);
    mockDbRead.oauthClient.findUnique.mockResolvedValue({
      id: 'app_test',
      userId: APP_OWNER_ID,
    });
  }

  describe('txt2img estimate (a PRICEABLE arm)', () => {
    function whatIfCosting(cost: Record<string, unknown> | undefined) {
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        steps: [],
        ...(cost ? { cost } : {}),
      });
    }

    it('🔴 REGRESSION: the returned total INCLUDES the author fee', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      feeLive();
      whatIfCosting({ total: 12, base: FEE_BASE });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });

      // Pre-change this was `{ total: 12 }` — the orchestrator's number alone.
      expect(result.snapshot.cost).toEqual({ total: 12 + EXPECTED_FEE, authorFee: EXPECTED_FEE });
    });

    it('prices the fee off `cost.base`, NEVER off `cost.total`', async () => {
      // 🔴 THE MUTATION THIS EXISTS TO KILL, and it is invisible when the two
      // numbers agree. `total` already carries per-resource licensing fees, the
      // lineage fee and tips, so a fee taken on it is a cut of another creator's
      // money. Here total(12) and base(200) are wildly different, so a site
      // reading `total` would produce 1 (the flat leg wins at 12) instead of 10.
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      feeLive();
      whatIfCosting({ total: 12, base: FEE_BASE });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.cost).toEqual({ total: 22, authorFee: 10 });
    });

    it('adds NOTHING when the price is a CAP (`cost.variable`)', async () => {
      // A cap-priced generation is billed up front and refunded down, so the
      // charge path takes no fee on it — and the disclosure must agree, or the
      // estimate over-quotes a fee that is never charged.
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      feeLive();
      whatIfCosting({ total: 12, base: FEE_BASE, variable: true });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.cost).toEqual({ total: 12, authorFee: 0 });
    });

    it('adds NOTHING when the whatIf carries no `base`', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      feeLive();
      whatIfCosting({ total: 12 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.cost).toEqual({ total: 12, authorFee: 0 });
    });

    it('adds NOTHING when the flag is OFF (the as-merged posture)', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      mockIsAppBlocksAuthorFeeEnabled.mockResolvedValue(false);
      mockDbRead.oauthClient.findUnique.mockResolvedValue({
        id: 'app_test',
        userId: APP_OWNER_ID,
      });
      whatIfCosting({ total: 12, base: FEE_BASE });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.cost).toEqual({ total: 12, authorFee: 0 });
    });

    it('adds NOTHING for a SELF-DEALING author viewing their own app', async () => {
      // 🔴 THIS IS THE DECISION THE PAYEE LOOKUP BUYS. A disclosure-only variant
      // that skipped `resolveBlockAuthorFeePayee` to save a query would quote the
      // app's own author a fee they are never charged — on the surface whose job
      // is to predict the charge, to the population that exercises it most.
      // Viewer `user:42` IS the owner here.
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      mockIsAppBlocksAuthorFeeEnabled.mockResolvedValue(true);
      mockDbRead.oauthClient.findUnique.mockResolvedValue({ id: 'app_test', userId: 42 });
      whatIfCosting({ total: 12, base: FEE_BASE });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(result.snapshot.cost).toEqual({ total: 12, authorFee: 0 });
    });

    it('still reserves NOTHING — a disclosing quote moves no money', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      feeLive();
      whatIfCosting({ total: 12, base: FEE_BASE });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(
        mockSysRedis.incrBy.mock.calls.filter((c) => String(c[0]).startsWith('system:blocks:'))
      ).toHaveLength(0);
    });
  });

  describe('registry-step estimate (the OTHER priceable arm)', () => {
    const STEP_ID = 'convert-image';

    function stepClaims() {
      return validClaims({
        ctx: { entityType: 'none', slotId: 'page' },
        appBlockId: 'apb_test',
        buzzBudget: 500,
      });
    }
    function stepBody() {
      return {
        kind: 'step' as const,
        step: STEP_ID,
        params: {
          image: 'https://image.civitai.com/source.png',
          output: { format: 'webp', quality: 90 },
        },
      };
    }
    /** whatIf quote carrying a base; the real submit is never reached here. */
    function stepQuoting(cost: Record<string, unknown>) {
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) =>
        opts?.query?.whatif === true
          ? { id: 'wf_quote', status: 'unassigned', steps: [], cost }
          : { id: 'wf_step_1', status: 'processing', steps: [], cost: { total: 4 } }
      );
    }

    it('🔴 REGRESSION: the shown total INCLUDES the author fee', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      feeLive();
      stepQuoting({ total: 4, base: FEE_BASE_2 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      // max(declared floor 1, quoted 4) = 4, plus the fee. Pre-change: 4.
      // 🔴 A DIFFERENT BASE FROM THE TXT2IMG ARM ON PURPOSE — see FEE_BASE_2.
      // A `feeBuzz` hardcoded to either arm's expected value is red on the other.
      expect(result.snapshot.cost).toEqual({
        total: 4 + EXPECTED_FEE_2,
        authorFee: EXPECTED_FEE_2,
        quoted: 4,
      });
    });

    it('🔴 still reserves NOTHING — a disclosing quote moves no money', async () => {
      // 🔴 THE BEHAVIOURAL BACKSTOP ON THE ARM THAT MOST NEEDED ONE, AND IT WAS
      // THE ONE ARM WITHOUT IT. Its txt2img twin has had this since the first
      // revision; this arm did not — and this arm is exactly where the source-text
      // role guard was twice measured blind, both times to a reservation grown
      // right here.
      //
      // 🔴 IT IS WIDER THAN THE SOURCE-TEXT GUARD BY CONSTRUCTION, WHICH IS THE
      // POINT OF HAVING BOTH. The redis filter is a PREFIX, so it catches every
      // `system:blocks:` reservation — per-call budget, consent budget, per-app
      // cap, dev session, review-run-for-real — including primitives no marker
      // list names. A structural guard can only forbid the spellings it knows; a
      // behavioural one forbids the effect. The list is derived now, but a list
      // and an effect fail differently and neither subsumes the other.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      feeLive();
      stepQuoting({ total: 4, base: FEE_BASE_2 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: stepBody() });

      // Positive control: the fee really was priced on this run, so the zeroes
      // below are a claim about a LIVE fee path and not about a quote that
      // silently did nothing.
      expect(result.snapshot.cost).toEqual({
        total: 4 + EXPECTED_FEE_2,
        authorFee: EXPECTED_FEE_2,
        quoted: 4,
      });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
      expect(
        mockSysRedis.incrBy.mock.calls.filter((c) => String(c[0]).startsWith('system:blocks:'))
      ).toHaveLength(0);
    });

    it('the fee is ADDED OUTSIDE the max(floor, quoted), never folded into it', async () => {
      // 🔴 A fee folded inside the `max` would be SWALLOWED whenever the floor
      // wins. Quoting 0 makes the floor (1) win, so a correct implementation
      // shows 1 + 10 and the folded mutant shows max(1, 0 + 10) = 10.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      feeLive();
      stepQuoting({ total: 0, base: FEE_BASE });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.cost).toEqual({
        total: 1 + EXPECTED_FEE,
        authorFee: EXPECTED_FEE,
        quoted: 0,
      });
    });

    it('🔴 `cost.quoted` is the UN-FLOORED generation quote, without the fee', async () => {
      // `total` is the reservation: max(floor 1, quote) + fee. `quoted` is the quote
      // alone. Below the floor the two disagree even net of the fee (33 - 32 = 1, not
      // the 0 quoted), which is the gap the field exists to close; above it they agree.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      feeLive();
      const caller = blocksRouter.createCaller(fakeCtx() as never);

      stepQuoting({ total: 0, base: FEE_BASE_2 });
      const below = await caller.estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(below.snapshot.cost).toEqual({ total: 33, authorFee: 32, quoted: 0 });

      stepQuoting({ total: 9, base: FEE_BASE_2 });
      const above = await caller.estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(above.snapshot.cost).toEqual({ total: 41, authorFee: 32, quoted: 9 });
    });

    it('prices NO fee when the orchestrator quote fails: the estimate carries no cost', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      feeLive();
      mockSubmitWorkflow.mockRejectedValue(new Error('orchestrator down'));

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({ blockToken: 'tok', body: stepBody() });
      expect(result.snapshot.status).toBe('failed');
      expect(result.snapshot.cost).toBeUndefined();
    });
  });

  /**
   * Two bases no other test here uses (5% of 740 = 37, 5% of 2260 = 113), so an
   * `authorFee` hardcoded to any one literal is red on at least one arm.
   */
  describe('the fee is ITEMISED beside the total — `cost.authorFee`', () => {
    const STEP_ID = 'convert-image';
    function stepClaims(over: Record<string, unknown> = {}) {
      return validClaims({
        ctx: { entityType: 'none', slotId: 'page' },
        appBlockId: 'apb_test',
        buzzBudget: 500,
        ...over,
      });
    }
    function stepBody() {
      return {
        kind: 'step' as const,
        step: STEP_ID,
        params: {
          image: 'https://image.civitai.com/source.png',
          output: { format: 'webp', quality: 90 },
        },
      };
    }
    function stepQuoting(cost: Record<string, unknown>) {
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) =>
        opts?.query?.whatif === true
          ? { id: 'wf_quote', status: 'unassigned', steps: [], cost }
          : { id: 'wf_step_1', status: 'processing', steps: [], cost: { total: 4 } }
      );
    }
    function txt2imgQuoting(cost: Record<string, unknown>) {
      mockSubmitWorkflow.mockResolvedValue({ id: '', status: 'succeeded', steps: [], cost });
    }

    it('🔴 txt2img ESTIMATE: literal total, literal fee, and total − fee = the pre-fee cost', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      feeLive();
      txt2imgQuoting({ total: 12, base: 740 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });

      expect(snapshot.cost).toEqual({ total: 49, authorFee: 37 });
      expect(snapshot.cost!.total - snapshot.cost!.authorFee!).toBe(12);
    });

    it('🔴 registry-step ESTIMATE: the same, on the other base', async () => {
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      feeLive();
      stepQuoting({ total: 4, base: 2260 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.estimateWorkflow({ blockToken: 'tok', body: stepBody() });

      expect(snapshot.cost).toEqual({ total: 117, authorFee: 113, quoted: 4 });
      expect(snapshot.cost!.total - snapshot.cost!.authorFee!).toBe(4);
    });

    it('🔴 `authorFee` is `0` — present, not omitted — when a fee was quoted and none applies', async () => {
      // `0` = no fee on this request; absent = this total is not itemised.
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      happyUser();
      mockIsAppBlocksAuthorFeeEnabled.mockResolvedValue(false);
      txt2imgQuoting({ total: 12, base: 740 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(snapshot.cost).toEqual({ total: 12, authorFee: 0 });
      expect(Object.keys(snapshot.cost!).sort()).toEqual(['authorFee', 'total']);
    });

    it('🔴 txt2img SUBMIT refused on budget: the quoted price is itemised too', async () => {
      // 25 + 37 = 62 against a budget of 50.
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 50 }));
      happyVersionLookup();
      happyUser();
      feeLive();
      mockSubmitWorkflow.mockResolvedValueOnce({
        id: '',
        status: 'succeeded',
        cost: { total: 25, base: 740 },
        steps: [],
      });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(snapshot.status).toBe('failed');
      expect(snapshot.cost).toEqual({ total: 62, authorFee: 37 });
      expect(snapshot.cost!.total - snapshot.cost!.authorFee!).toBe(25);
      expect(snapshot.error).toBe('insufficient buzz budget: estimate 62 exceeds budget 50');
      // Only the whatIf ran — nothing was submitted.
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(1);
    });

    it('🔴 registry-step SUBMIT refused on budget: itemised on the other base', async () => {
      // max(declared floor 1, quoted 4) = 4, + 113 = 117 against a budget of 100.
      mockVerifyBlockToken.mockResolvedValue(stepClaims({ buzzBudget: 100 }));
      happyUser();
      feeLive();
      stepQuoting({ total: 4, base: 2260 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.submitWorkflow({ blockToken: 'tok', body: stepBody() });

      expect(snapshot.status).toBe('failed');
      expect(snapshot.cost).toEqual({ total: 117, authorFee: 113 });
      expect(snapshot.cost!.total - snapshot.cost!.authorFee!).toBe(4);
      expect(snapshot.error).toBe('insufficient buzz budget: step price 117 exceeds budget 100');
    });

    // ── A SUBMITTED workflow's snapshot is NOT itemised. ─────────────────────
    // Invariant guards (the field never existed on these replies): the success
    // reply's total is the orchestrator's realized generation cost and the fee
    // is a separate charge, so an `authorFee` here would describe a number that
    // is not inside `total`. The fee is LIVE in both submit tests and the
    // reservation is asserted to carry it, so the absence is a claim about a
    // priced run, not about a quote that did nothing.

    it('🔴 txt2img SUBMIT success: `cost` is exactly `{ total }`, though a fee was reserved', async () => {
      // whatIf 25 + fee 37 (5% of 740) = 62 reserved; realized cost 29.
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 500 }));
      happyVersionLookup();
      happyUser();
      feeLive();
      mockSubmitWorkflow
        .mockResolvedValueOnce({
          id: '',
          status: 'succeeded',
          cost: { total: 25, base: 740 },
          steps: [],
        })
        .mockResolvedValueOnce({
          id: 'wf_real',
          status: 'unassigned',
          cost: { total: 29 },
          steps: [],
        });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.submitWorkflow({ blockToken: 'tok', body: validBody() });

      expect(snapshot.workflowId).toBe('wf_real');
      expect(
        mockReserveAppSpend.mock.calls.map((c) => c[1]),
        'positive control: the fee was priced into the reservation'
      ).toEqual([62]);
      expect(
        Object.keys(snapshot.cost!),
        'a submit success snapshot must not carry cost.authorFee'
      ).toEqual(['total']);
      expect(snapshot.cost).toStrictEqual({ total: 29 });
    });

    it('🔴 registry-step SUBMIT success: `cost` is exactly `{ total }`, though a fee was reserved', async () => {
      // max(declared floor 1, quoted 4) = 4, + 113 (5% of 2260) = 117 reserved.
      mockVerifyBlockToken.mockResolvedValue(stepClaims({ buzzBudget: 500 }));
      happyUser();
      feeLive();
      stepQuoting({ total: 4, base: 2260 });

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.submitWorkflow({ blockToken: 'tok', body: stepBody() });

      expect(snapshot.workflowId).toBe('wf_step_1');
      expect(
        mockReserveAppSpend,
        'positive control: the fee was priced into the reservation'
      ).toHaveBeenCalledWith('apb_test', 117);
      expect(
        Object.keys(snapshot.cost!),
        'a step submit success snapshot must not carry cost.authorFee'
      ).toEqual(['total']);
      expect(snapshot.cost).toStrictEqual({ total: 4 });
    });

    it('🔴 registry-step SUBMIT "no price quote" refusal: `cost` is exactly `{ total }` (no fee was quoted)', async () => {
      // The whatIf returns no `cost`, so the submit refuses BEFORE the fee is
      // quoted: its total is the declared generation price (1) and carries no
      // fee. Not itemised — and NOT `authorFee: 0`, which would claim a fee
      // lookup that never happened.
      mockVerifyBlockToken.mockResolvedValue(stepClaims({ buzzBudget: 500 }));
      happyUser();
      feeLive();
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) =>
        opts?.query?.whatif === true
          ? { id: 'wf_quote', status: 'unassigned', steps: [] }
          : { id: 'wf_step_1', status: 'processing', steps: [], cost: { total: 4 } }
      );

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.submitWorkflow({ blockToken: 'tok', body: stepBody() });

      expect(snapshot).toStrictEqual({
        workflowId: 'failed',
        status: 'failed',
        cost: { total: 1 },
        error:
          'generation temporarily unavailable: the orchestrator returned no price quote for ' +
          'this step, so its cost could not be bounded before execution — please retry shortly',
      });
      expect(mockReserveAppSpend).not.toHaveBeenCalled();
    });

    it('a kind that prices NO fee leaves the field ABSENT (not `0`)', async () => {
      // Invariant guard (green before the field existed): customComfy never
      // quotes a fee, so its total is not itemised.
      mockVerifyBlockToken.mockResolvedValue(stepClaims());
      happyUser();
      feeLive();

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const { snapshot } = await caller.estimateWorkflow({
        blockToken: 'tok',
        body: {
          kind: 'customComfy' as const,
          recipe: 'seamless-pano-360',
          params: { prompt: 'a sunset over mountains', engine: 'zimage-turbo' },
        },
      });
      expect(Object.keys(snapshot.cost!)).toEqual(['total']);
    });
  });

  describe('the two NON-priceable arms are UNCHANGED', () => {
    // 🔴 THESE ARE POST-PAID AND LEDGERED AS NO-FEE PATHS. Neither has a
    // pre-submit `cost.base`, so neither RESERVES a fee and neither CHARGES one —
    // and a disclosure that quoted one anyway would show a price no submit takes,
    // which is the same defect as under-display with the sign flipped. The flag
    // and the payee are live in both tests, so a fee appearing here is a real
    // failure and not an untested default.

    it('customComfy estimate returns the recipe display estimate, fee-free', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({
          ctx: { entityType: 'none', slotId: 'page' },
          appBlockId: 'apb_test',
          buzzBudget: 500,
        })
      );
      happyUser();
      feeLive();

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({
        blockToken: 'tok',
        body: {
          kind: 'customComfy' as const,
          recipe: 'seamless-pano-360',
          params: { prompt: 'a sunset over mountains', engine: 'zimage-turbo' },
        },
      });
      // zimage-turbo display estimate, unchanged — NOT 20 + 10.
      expect(result.snapshot.cost).toEqual({ total: 20 });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('pass-through estimate is fee-free', async () => {
      mockVerifyBlockToken.mockResolvedValue(
        validClaims({
          ctx: { entityType: 'none', slotId: 'page' },
          appBlockId: 'apb_test',
          buzzBudget: 50,
        })
      );
      happyUser();
      feeLive();
      mockSubmitWorkflow.mockImplementation(async (opts: { query?: { whatif?: boolean } }) =>
        opts?.query?.whatif === true
          ? { id: 'wf_quote', status: 'unassigned', steps: [], cost: { total: 5, base: FEE_BASE } }
          : { id: 'wf_pt_1', status: 'processing', steps: [], cost: { total: 5 } }
      );

      const caller = blocksRouter.createCaller(fakeCtx() as never);
      const result = await caller.estimateWorkflow({
        blockToken: 'tok',
        body: {
          kind: 'step' as const,
          $type: 'imageBackgroundRemoval',
          input: { prompt: 'a cat' },
          maxBuzz: 20,
        },
      });
      // 🔴 20 IS `maxBuzz`, NOT THE QUOTE — this arm shows the app's declared
      // ceiling, which is exactly why it has no `cost.base` to price a fee from
      // and is ledgered as a no-fee path. The number is the pre-change one; a
      // fee added here would read 30. (The first expectation asserted 5, the
      // quote's total, and went red: the arm never showed the quote at all.)
      // The quote now rides beside it as `quoted`, and no fee is added to either.
      expect(result.snapshot.cost).toEqual({ total: 20, quoted: 5 });

      // 🔴 THE REAL NON-VACUITY CONTROL, AND IT REPLACED A FAKE ONE. This line
      // used to read `expect(EXPECTED_FEE).toBeGreaterThan(0)` — i.e.
      // `expect(10).toBeGreaterThan(0)`, which NO mutation of any production file
      // can turn red. Labelled a control, it read as one while providing none,
      // which is worse than having no control at all because it stops anyone
      // adding a real one.
      //
      // A real control drives a PRICEABLE arm through the SAME live flag, payee
      // and base in this same test, and watches the fee actually appear. If that
      // goes 12 (no fee) the zero above is meaningless and this test says so.
      mockVerifyBlockToken.mockResolvedValue(validClaims());
      happyVersionLookup();
      mockSubmitWorkflow.mockResolvedValue({
        id: '',
        status: 'succeeded',
        steps: [],
        cost: { total: 12, base: FEE_BASE },
      });
      const priced = await caller.estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(priced.snapshot.cost, 'the control priced no fee — this test proves nothing').toEqual({
        total: 12 + EXPECTED_FEE,
        authorFee: EXPECTED_FEE,
      });
    });
  });
});

/**
 * `blocks.estimateWorkflowBatch` — the batch twin of `estimateWorkflow`.
 *
 * 🔴 EVERY EXPECTED NUMBER HERE IS A LITERAL, AND THE CELL PRICES ARE PAIRWISE
 * DISTINCT (12, 15, 31, 20). A fixture that priced every cell the same could not
 * see a reply in the wrong ORDER, and a total equal to `n × price` could not see a
 * sum that dropped or repeated a cell. 78 is not a multiple of any of them.
 *
 * Three body kinds are mixed on purpose. The `step` and `textToImage` cells are
 * priced by the mocked orchestrator `whatif`, keyed on a marker in the cell's own
 * body so the price follows the BODY and not the call order (cells run
 * concurrently); the `customComfy` cells are priced by the real recipe registry.
 *
 * 🔴 AT MOST ONE `textToImage` CELL PER BATCH, AND THAT IS A LIMIT OF THE TEST
 * RUNNER, NOT OF THE ROUTER. The txt2img arm reaches two `vi.mock`ed modules
 * through a dynamic `import()`. vitest's mock registry tracks an in-flight mocked
 * import on a shared call stack and documents that it "will not work if user does
 * Promise.all(import(), import())": a second concurrent import of the same mocked
 * module is handed the REAL module. Measured here — with several txt2img cells in
 * flight the real entitlement gate ran and refused the fixture version. Production
 * has one module, so nothing is being hidden; the concurrency cases below use
 * registry `step` cells, whose arm imports nothing lazily.
 */
describe('blocks.estimateWorkflowBatch', () => {
  // A PAGE token: txt2img, customComfy and registry steps are all reachable on it.
  function gridClaims(over: Record<string, unknown> = {}) {
    return validClaims({
      blockInstanceId: 'page_apb_grid',
      appBlockId: 'apb_test',
      ctx: { slotId: 'app.page', entityType: 'none' },
      buzzBudget: 500,
      ...over,
    });
  }
  /** A `textToImage` cell whose prompt is its marker. */
  const txt = (marker: string, over: Record<string, unknown> = {}) =>
    validBody({ params: { prompt: marker, quantity: 1 }, ...over });
  /** A registry `step` cell whose source image URL carries its marker. */
  const step = (marker: string) => ({
    kind: 'step' as const,
    step: 'convert-image',
    params: {
      image: `https://image.civitai.com/${marker}.png`,
      output: { format: 'webp', quality: 90 },
    },
  });
  const comfy = (recipe: 'seamless-pano-360' | 'starter-comfy-txt2img') => ({
    kind: 'customComfy' as const,
    recipe,
    params: { prompt: 'a sunset over mountains' },
  });
  const caller = () => blocksRouter.createCaller(fakeCtx() as never);

  /** Orchestrator whatif price per cell, keyed on the cell's marker. */
  const WHATIF_PRICE: Record<string, number> = { 'cell-a': 12, 'cell-c': 31, 'cell-e': 7 };
  /** How long each cell's whatif takes — the FIRST cell is the SLOWEST. */
  const WHATIF_DELAY_MS: Record<string, number> = { 'cell-a': 40, 'cell-c': 5, 'cell-e': 1 };

  let inFlight = 0;
  let maxInFlight = 0;

  beforeEach(() => {
    mockCheckBlockEstimateCellsRateLimit.mockReset();
    mockCheckBlockEstimateCellsRateLimit.mockResolvedValue({ allowed: true });
    mockVerifyBlockToken.mockResolvedValue(gridClaims());
    happyVersionLookup();
    happyUser();
    inFlight = 0;
    maxInFlight = 0;
    // The graph step echoes a txt2img cell's marker, so the whatif mock can see it.
    mockCreateStepsFromGraph.mockImplementation(async (args: unknown) => {
      const marker = /cell-[a-z0-9]+/.exec(JSON.stringify(args))?.[0] ?? 'unmarked';
      return {
        steps: [{ $type: 'textToImage', name: 's1', input: { prompt: marker } }],
        workflowMetadata: undefined,
      };
    });
    mockSubmitWorkflow.mockImplementation(async (args: { body: unknown }) => {
      const marker = /cell-[a-z0-9]+/.exec(JSON.stringify(args.body))?.[0] ?? 'unmarked';
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, WHATIF_DELAY_MS[marker] ?? 3));
      inFlight -= 1;
      if (marker === 'cell-boom') throw new Error('pg: relation "secret_internal_table" missing');
      return { id: '', status: 'succeeded', steps: [], cost: { total: WHATIF_PRICE[marker] ?? 3 } };
    });
  });

  it('returns one snapshot per body IN ORDER and a literal aggregate over distinct prices', async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [
        step('cell-a'),
        comfy('starter-comfy-txt2img'),
        txt('cell-c'),
        comfy('seamless-pano-360'),
      ],
    });
    // cell-a is the slowest whatif, so a reply assembled in COMPLETION order would
    // not start with 12.
    expect(result.snapshots.map((s) => s.cost?.total)).toEqual([12, 15, 31, 20]);
    expect(result.aggregate).toEqual({ total: 78, pricedCells: 4, cellCount: 4 });
  });

  it('🔴 a registry step cell with no quote fails on its own, coded, and is not summed', async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [step('cell-boom'), comfy('seamless-pano-360')],
    });
    expect(result.snapshots[0]).toEqual({
      workflowId: 'failed',
      status: 'failed',
      errorCode: 'step_quote_unavailable',
      error: 'No price quote for this step: none could be obtained; try again',
    });
    expect(result.snapshots[1].cost).toEqual({ total: 20 });
    expect(result.aggregate).toEqual({ total: 20, pricedCells: 1, cellCount: 2 });
  });

  it('prices each cell exactly as the SINGLE estimate prices that body', async () => {
    const bodies = [txt('cell-c'), comfy('starter-comfy-txt2img'), step('cell-e')];
    const batch = await caller().estimateWorkflowBatch({ blockToken: 'tok', bodies });
    const singles = [];
    for (const body of bodies) {
      singles.push((await caller().estimateWorkflow({ blockToken: 'tok', body })).snapshot);
    }
    expect(batch.snapshots).toEqual(singles);
    // textToImage and registered-step cells itemise the author fee (0 here: the fee is
    // dark); comfy prices no fee, so its cost stays `{ total }` — as on the single estimate.
    expect(batch.snapshots.map((s) => s.cost)).toEqual([
      { total: 31, authorFee: 0 },
      { total: 15 },
      { total: 7, authorFee: 0, quoted: 7 },
    ]);
  });

  it("one INVALID cell is that cell's failure; the others still price", async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      // The middle cell has no `params` — the single estimate's schema refuses it.
      bodies: [
        step('cell-a'),
        { kind: 'textToImage', modelId: 7, modelVersionId: 99 },
        txt('cell-c'),
      ],
    });
    expect(result.snapshots[0].cost).toEqual({ total: 12, authorFee: 0, quoted: 12 });
    expect(result.snapshots[2].cost).toEqual({ total: 31, authorFee: 0 });
    expect(result.snapshots[1]).toMatchObject({ workflowId: 'failed', status: 'failed' });
    expect(result.snapshots[1].cost).toBeUndefined();
    // The schema's own issue list, naming the missing field.
    expect(result.snapshots[1].error).toContain('"params"');
    expect(result.aggregate).toEqual({ total: 43, pricedCells: 2, cellCount: 3 });
  });

  it('a cell that is not a body at all (null, a string) fails alone', async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [null, txt('cell-e'), 'not a body'],
    });
    expect(result.snapshots.map((s) => s.status)).toEqual(['failed', 'succeeded', 'failed']);
    expect(result.aggregate).toEqual({ total: 7, pricedCells: 1, cellCount: 3 });
  });

  it('ENFORCES A PER-CELL RULE OF THE SINGLE ESTIMATE: a page-only body kind is refused on a model token, per cell', async () => {
    // A MODEL-bound token. img2img (`sourceImage`) is page-only, and the single
    // estimate refuses it with this exact message; the plain cell beside it prices.
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [
        txt('cell-c'),
        txt('cell-a', {
          sourceImage: { url: 'https://image.civitai.com/abc/def.jpeg', width: 768, height: 1024 },
        }),
      ],
    });
    expect(result.snapshots[0].cost).toEqual({ total: 31, authorFee: 0 });
    expect(result.snapshots[1]).toEqual({
      workflowId: 'failed',
      status: 'failed',
      error: 'source image (img2img) is not supported for model-bound blocks',
    });
    expect(result.aggregate).toEqual({ total: 31, pricedCells: 1, cellCount: 2 });
  });

  it('a refused cell has EXACTLY the shape a host builds when the single estimate throws', async () => {
    // The same body through the SINGLE estimate, as its caller receives the throw…
    mockVerifyBlockToken.mockResolvedValue(validClaims());
    const body = txt('cell-a', { modelId: 8 });
    const single: unknown = await caller()
      .estimateWorkflow({ blockToken: 'tok', body })
      .then(
        () => null,
        (err: unknown) => err
      );
    expect(single).toBeInstanceOf(TRPCError);
    // …is what a host hands to `failureSnapshot`. The batch cell must equal it.
    const result = await caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: [body] });
    expect(result.snapshots[0]).toEqual(failureSnapshot(single));
    expect(result.snapshots[0]).toEqual({
      workflowId: 'failed',
      status: 'failed',
      error: 'modelId mismatch with token',
    });
  });

  it('NEVER SUBMITS: every orchestrator call is a whatif, and nothing is reserved, recorded or persisted', async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [step('cell-a'), txt('cell-c'), comfy('seamless-pano-360'), step('cell-e')],
    });
    // The control: all four cells really ran and priced.
    expect(result.aggregate).toEqual({ total: 70, pricedCells: 4, cellCount: 4 });
    // Two step cells and one txt2img cell → three orchestrator calls, each a dry run.
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(3);
    for (const [args] of mockSubmitWorkflow.mock.calls) {
      expect((args as { query?: unknown }).query, 'a non-whatif orchestrator submit').toEqual({
        whatif: true,
      });
    }
    // None of the submit path's money or persistence primitives ran.
    expect(mockReserveAppSpend).not.toHaveBeenCalled();
    expect(mockSysRedis.incrBy).not.toHaveBeenCalled();
    expect(mockReserveDevSessionBuzz).not.toHaveBeenCalled();
    expect(mockClaimGen).not.toHaveBeenCalled();
    expect(mockUpsertBlockWorkflow).not.toHaveBeenCalled();
    expect(mockRecordSpendAttribution).not.toHaveBeenCalled();
    expect(mockAuditPromptServer).not.toHaveBeenCalled();
  });

  it('refuses a `training` cell per cell — a training estimate stores a quote record', async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [
        {
          // A body the single estimate's schema ACCEPTS — so the refusal below is the
          // batch's own, not a parse failure that would have happened anyway.
          kind: 'training',
          items: [{ air: 'K1.jpeg', caption: 'a' }],
          engine: 'ai-toolkit',
          model: 'sdxl',
          params: {
            engine: 'ai-toolkit',
            ecosystem: 'sdxl',
            epochs: 5,
            resolution: 1024,
            lr: 0.0001,
            textEncoderLr: null,
            trainTextEncoder: false,
            lrScheduler: 'cosine',
            optimizerType: 'adamw8bit',
            networkDim: 32,
            networkAlpha: 16,
            noiseOffset: null,
            minSnrGamma: null,
            flipAugmentation: false,
            shuffleTokens: false,
            keepTokens: 0,
          },
          triggerWord: 'mychar',
          samplePrompts: ['mychar on a beach'],
        },
        txt('cell-c'),
      ],
    });
    expect(result.snapshots[0]).toEqual({
      workflowId: 'failed',
      status: 'failed',
      error: 'a training estimate cannot be part of a batch — estimate it on its own',
    });
    expect(result.snapshots[1].cost).toEqual({ total: 31, authorFee: 0 });
    expect(result.aggregate).toEqual({ total: 31, pricedCells: 1, cellCount: 2 });
  });

  it('a server fault inside ONE cell is withheld from the block and does not fail the call', async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [txt('cell-boom'), comfy('seamless-pano-360')],
    });
    expect(result.snapshots[0].status).toBe('failed');
    // The raw upstream text never reaches a third-party block; a reference does.
    expect(result.snapshots[0].error).not.toContain('secret_internal_table');
    expect(result.snapshots[0].error).toMatch(
      /^An unexpected error occurred \(ref: [0-9a-f]{12}\)$/
    );
    expect(result.snapshots[1].cost).toEqual({ total: 20 });
    expect(result.aggregate).toEqual({ total: 20, pricedCells: 1, cellCount: 2 });
    // …and the full error is logged under the same reference.
    const logged = mockLogToAxiom.mock.calls.find(
      ([entry]) => (entry as { name?: string }).name === 'block-estimate-batch-cell-fault'
    );
    expect(logged?.[0]).toMatchObject({
      message: 'pg: relation "secret_internal_table" missing',
    });
    expect(result.snapshots[0].error).toContain((logged?.[0] as { errorRef: string }).errorRef);
  });

  it('charges ONE catalog token for the call and the CELL COUNT to the cells bucket', async () => {
    await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: [step('cell-a'), txt('cell-c'), comfy('seamless-pano-360')],
    });
    expect(mockCheckBlockCatalogRateLimit).toHaveBeenCalledTimes(1);
    expect(mockCheckBlockCatalogRateLimit).toHaveBeenCalledWith('page_apb_grid');
    expect(mockCheckBlockEstimateCellsRateLimit).toHaveBeenCalledTimes(1);
    // (install, cells) — the install alone, like the catalog bucket; 3 cells.
    expect(mockCheckBlockEstimateCellsRateLimit).toHaveBeenCalledWith('page_apb_grid', 3);
  });

  it('an EMPTY list fails the whole call before anything is charged', async () => {
    await expect(
      caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: [] })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCheckBlockCatalogRateLimit).not.toHaveBeenCalled();
    expect(mockCheckBlockEstimateCellsRateLimit).not.toHaveBeenCalled();
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('16 cells are accepted and a 17th fails the whole call', async () => {
    const sixteen = Array.from({ length: 16 }, () => comfy('seamless-pano-360'));
    const ok = await caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: sixteen });
    expect(ok.aggregate).toEqual({ total: 320, pricedCells: 16, cellCount: 16 });

    mockCheckBlockCatalogRateLimit.mockClear();
    await expect(
      caller().estimateWorkflowBatch({
        blockToken: 'tok',
        bodies: [...sixteen, comfy('seamless-pano-360')],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCheckBlockCatalogRateLimit).not.toHaveBeenCalled();
  });

  it('`bodies` that is not a list fails the whole call', async () => {
    await expect(
      caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: txt('cell-a') as never })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('a token without the spend scope fails the whole call', async () => {
    mockVerifyBlockToken.mockResolvedValue(gridClaims({ scopes: ['user:read:self'] }));
    await expect(
      caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: [txt('cell-a')] })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('an invalid token and an anonymous viewer each fail the whole call', async () => {
    mockVerifyBlockToken.mockResolvedValue(null);
    await expect(
      caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: [txt('cell-a')] })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    mockVerifyBlockToken.mockResolvedValue(gridClaims({ sub: 'anon' }));
    await expect(
      caller().estimateWorkflowBatch({ blockToken: 'tok', bodies: [txt('cell-a')] })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'estimate requires authenticated viewer',
    });
    expect(mockCheckBlockEstimateCellsRateLimit).not.toHaveBeenCalled();
    expect(mockSubmitWorkflow).not.toHaveBeenCalled();
  });

  it('runs at most 4 cells at a time', async () => {
    const result = await caller().estimateWorkflowBatch({
      blockToken: 'tok',
      bodies: Array.from({ length: 12 }, (_, i) => step(`cell-n${i}`)),
    });
    // The control: all twelve really priced (3 each), so the ceiling below was
    // observed over a batch that ran, not one that failed early.
    expect(result.aggregate).toEqual({ total: 36, pricedCells: 12, cellCount: 12 });
    expect(mockSubmitWorkflow).toHaveBeenCalledTimes(12);
    expect(maxInFlight).toBe(4);
  });

  it('replies at the 30 s call budget: fast cells priced, the rest "estimate timed out" in order, and no cell starts after it', async () => {
    // Per-cell whatif durations and prices, keyed on the cell's marker. Prices are
    // pairwise distinct so a reply in the wrong order cannot pass.
    const delayMs: Record<string, number> = {
      'cell-fa': 1_000,
      'cell-sb': 60_000,
      'cell-fc': 2_000,
      'cell-sd': 60_000,
      'cell-se': 60_000,
      'cell-sf': 60_000,
    };
    const price: Record<string, number> = {
      'cell-fa': 11,
      'cell-sb': 101,
      'cell-fc': 17,
      'cell-sd': 103,
      'cell-se': 107,
      'cell-sf': 109,
      'cell-gg': 113,
      'cell-gh': 127,
    };
    const started: string[] = [];
    mockSubmitWorkflow.mockImplementation(async (args: { body: unknown }) => {
      const marker = /cell-[a-z0-9]+/.exec(JSON.stringify(args.body))?.[0] ?? 'unmarked';
      started.push(marker);
      await new Promise((resolve) => setTimeout(resolve, delayMs[marker] ?? 1_000));
      return { id: '', status: 'succeeded', steps: [], cost: { total: price[marker] } };
    });
    vi.useFakeTimers();
    try {
      // 4 workers take fa, sb, fc, sd at t=0; fa and fc finish by 2 s and their
      // workers take se and sf. All four slots are then held by 60 s cells, so gg
      // and gh are still queued when the budget runs out at 30 s.
      let reply:
        | Awaited<ReturnType<ReturnType<typeof caller>['estimateWorkflowBatch']>>
        | undefined;
      const call = caller()
        .estimateWorkflowBatch({
          blockToken: 'tok',
          bodies: [
            step('cell-fa'),
            step('cell-sb'),
            step('cell-fc'),
            step('cell-sd'),
            step('cell-se'),
            step('cell-sf'),
            step('cell-gg'),
            step('cell-gh'),
          ],
        })
        .then((r) => {
          reply = r;
          return r;
        });

      await vi.advanceTimersByTimeAsync(29_999);
      expect(reply, 'replied before the budget ran out').toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(reply, 'no reply at the 30 s budget').toBeDefined();
      const result = await call;

      const TIMED_OUT = { workflowId: 'failed', status: 'failed', error: 'estimate timed out' };
      expect(result.snapshots.map((s) => s.cost?.total)).toEqual([
        11,
        undefined,
        17,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      expect(result.snapshots[1]).toEqual(TIMED_OUT);
      for (const i of [3, 4, 5, 6, 7]) expect(result.snapshots[i]).toEqual(TIMED_OUT);
      expect(result.aggregate).toEqual({ total: 28, pricedCells: 2, cellCount: 8 });

      // Let the in-flight slow cells finish. Their workers must not start the queued
      // cells, and their late prices must not leak into the reply already sent.
      const before = JSON.stringify(result);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(started).toEqual(['cell-fa', 'cell-sb', 'cell-fc', 'cell-sd', 'cell-se', 'cell-sf']);
      expect(mockSubmitWorkflow).toHaveBeenCalledTimes(6);
      expect(JSON.stringify(result)).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * `kind:'textToImage'` source images reach the generation input gate inside the graph build
 * (`createBlockTextToImageStep` → `createWorkflowStepsFromGraphInput`, `inputGate` entry
 * `appBlocks`). An own source whose scan has not finished must reach the app as the same failed
 * snapshot `kind:'step'` and `kind:'workflow'` return (`errorCode: 'source-scan-pending'`), not as
 * a thrown error the host turns into a code-less failure. The real gate behind that entry is driven
 * on real rows in `block-generation-source.behavior.test.ts`; here the graph is a mock that refuses
 * the way the gate does.
 */
describe("blocks workflow — kind:'textToImage' source images and the scan gate", () => {
  const SOURCE = {
    url: 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/ab12cd34-ef56-4a7b-8c9d-0e1f2a3b4c5d/original=true/ab12cd34-ef56-4a7b-8c9d-0e1f2a3b4c5d.jpeg',
    width: 768,
    height: 1024,
  };
  const pageClaims = () =>
    validClaims({
      appBlockId: 'apb_page',
      blockInstanceId: 'page_apb_page',
      ctx: { slotId: 'app.page', entityType: 'none' },
    });
  const call = (proc: 'estimateWorkflow' | 'submitWorkflow') => {
    const caller = blocksRouter.createCaller(fakeCtx() as never);
    const body = validBody({ sourceImages: [SOURCE] });
    return proc === 'estimateWorkflow'
      ? caller.estimateWorkflow({ blockToken: 'tok', body })
      : caller.submitWorkflow({ blockToken: 'tok', body });
  };

  beforeEach(() => {
    mockVerifyBlockToken.mockResolvedValue(pageClaims());
    happyVersionLookup();
    happyUser();
    mockSubmitWorkflow.mockResolvedValue({
      id: '',
      status: 'succeeded',
      cost: { total: 12 },
      steps: [],
    });
  });

  it.each(['estimateWorkflow', 'submitWorkflow'] as const)(
    '%s: the graph gates the source on the appBlocks entry',
    async (proc) => {
      await call(proc).catch(() => undefined);
      expect(mockCreateStepsFromGraph).toHaveBeenCalled();
      const opts = mockCreateStepsFromGraph.mock.calls[0][0] as {
        input: { images?: Array<{ url: string }> };
        inputGate: unknown;
      };
      // The token's app: the per-app source flags are read for it inside the step builder.
      expect(opts.inputGate).toEqual({
        entry: 'appBlocks',
        isApiCaller: false,
        appBlockLog: { appBlockId: 'apb_page', stepTypes: 'textToImage' },
      });
      expect(opts.input.images?.map((i) => i.url)).toEqual([SOURCE.url]);
    }
  );

  it.each(['estimateWorkflow', 'submitWorkflow'] as const)(
    '🔴 %s: a source still being scanned is a failed snapshot with source-scan-pending, before any orchestrator call',
    async (proc) => {
      const { APP_SOURCE_PENDING_MESSAGE } = await import(
        '~/server/services/generation-input-urls'
      );
      mockCreateStepsFromGraph.mockRejectedValue(
        new TRPCError({ code: 'BAD_REQUEST', message: APP_SOURCE_PENDING_MESSAGE })
      );
      await expect(call(proc)).resolves.toEqual({
        snapshot: {
          workflowId: 'failed',
          status: 'failed',
          error: APP_SOURCE_PENDING_MESSAGE,
          errorCode: 'source-scan-pending',
        },
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    }
  );

  it.each(['estimateWorkflow', 'submitWorkflow'] as const)(
    '%s: any other source refusal still throws, unchanged',
    async (proc) => {
      const { GENERATION_IMAGE_UNAVAILABLE_MESSAGE } = await import(
        '~/server/services/generation-input-urls'
      );
      mockCreateStepsFromGraph.mockRejectedValue(
        new TRPCError({ code: 'BAD_REQUEST', message: GENERATION_IMAGE_UNAVAILABLE_MESSAGE })
      );
      await expect(call(proc)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: GENERATION_IMAGE_UNAVAILABLE_MESSAGE,
      });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    }
  );
});

/**
 * `accountType` — the Buzz pool tried FIRST — on both `kind:'step'` arms, and the
 * textToImage ESTIMATE honouring it. Asserted on the `currencies` the orchestrator
 * receives, as LITERAL arrays (the global client mock carries the real
 * `BuzzClientAccount` values — see src/__tests__/setup.ts).
 *
 * Every pick case expects an order the no-pick default CANNOT produce
 * (`['yellow','blue']` vs Auto `['blue','yellow']`), so a path that drops the pick
 * — hardcodes `undefined`, or quotes with its own Auto list — fails here.
 */
describe("accountType on kind:'step' bodies and the textToImage estimate", () => {
  const MATURE = { domain: 'red', maxBrowsingLevel: ALL_CEILING };
  const SFW = { domain: 'green', maxBrowsingLevel: SFW_CEILING };
  const PICKS = [
    { name: 'a mature app, yellow pick', rating: MATURE, pick: 'yellow', want: ['yellow', 'blue'] },
    { name: 'an SFW app, green pick', rating: SFW, pick: 'green', want: ['green', 'blue'] },
    { name: 'an SFW app, no pick', rating: SFW, pick: undefined, want: ['blue', 'green'] },
    { name: 'a mature app, no pick', rating: MATURE, pick: undefined, want: ['blue', 'yellow'] },
  ] as const;
  const DISALLOWED = "buzz account 'yellow' is not spendable for this app's content rating";

  const isWhatIf = (c: unknown[]) =>
    (c[0] as { query?: { whatif?: boolean } } | undefined)?.query?.whatif === true;
  const currenciesOf = (whatif: boolean) =>
    mockSubmitWorkflow.mock.calls
      .filter((c) => isWhatIf(c) === whatif)
      .map((c) => (c[0] as { body: { currencies?: unknown } }).body.currencies);

  function pageClaims(over: Record<string, unknown> = {}) {
    return validClaims({
      ctx: { entityType: 'none', slotId: 'page' },
      appBlockId: 'apb_test',
      buzzBudget: 50,
      ...over,
    });
  }
  function quoting(cost: number) {
    mockSubmitWorkflow.mockImplementation(
      async (opts: {
        query?: { whatif?: boolean };
        body: { steps?: Array<{ $type: string; name: string }> };
      }) =>
        opts?.query?.whatif === true
          ? { id: 'wf_quote', status: 'unassigned', steps: [], cost: { total: cost } }
          : {
              id: 'wf_real',
              status: 'processing',
              steps: (opts.body.steps ?? []).map((s) => ({
                $type: s.$type,
                name: s.name,
                output: {},
              })),
              cost: { total: cost },
            }
    );
  }
  const withPick = (b: Record<string, unknown>, pick: string | undefined) =>
    pick === undefined ? b : { ...b, accountType: pick };

  const ARMS = [
    {
      arm: 'registered step',
      body: () => ({
        kind: 'step' as const,
        step: 'convert-image',
        params: {
          image: 'https://image.civitai.com/source.png',
          output: { format: 'webp', quality: 90 },
        },
      }),
    },
    {
      arm: 'pass-through step',
      body: () => ({
        kind: 'step' as const,
        $type: 'imageBackgroundRemoval',
        input: { prompt: 'a cat', params: { seed: 1234 } },
        maxBuzz: 20,
      }),
    },
  ] as const;

  const caller = () => blocksRouter.createCaller(fakeCtx() as never);

  describe.each(ARMS)('$arm', ({ body }) => {
    it.each(PICKS)('ESTIMATE — $name quotes with $want', async ({ rating, pick, want }) => {
      mockVerifyBlockToken.mockResolvedValue(pageClaims(rating));
      happyUser();
      quoting(4);
      await caller().estimateWorkflow({
        blockToken: 'tok',
        body: withPick(body(), pick) as never,
      });
      expect(currenciesOf(true)).toEqual([want]);
      expect(currenciesOf(false)).toEqual([]);
    });

    it.each(PICKS)(
      'SUBMIT — $name sends $want on the quote AND the real submit',
      async ({ rating, pick, want }) => {
        mockVerifyBlockToken.mockResolvedValue(pageClaims(rating));
        happyUser();
        quoting(4);
        const result = await caller().submitWorkflow({
          blockToken: 'tok',
          body: withPick(body(), pick) as never,
        });
        expect(result.snapshot.workflowId).toBe('wf_real');
        expect(currenciesOf(true)).toEqual([want]);
        expect(currenciesOf(false)).toEqual([want]);
      }
    );

    it.each(['estimateWorkflow', 'submitWorkflow'] as const)(
      '%s — a yellow pick on an SFW app is BAD_REQUEST before any orchestrator call',
      async (procedure) => {
        mockVerifyBlockToken.mockResolvedValue(pageClaims(SFW));
        happyUser();
        quoting(4);
        await expect(
          caller()[procedure]({ blockToken: 'tok', body: withPick(body(), 'yellow') as never })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: DISALLOWED });
        expect(mockSubmitWorkflow).not.toHaveBeenCalled();
      }
    );
  });

  // 🔴 THE ESTIMATE FIX. The textToImage estimate used `resolveBlockCurrencies(isGreen)`
  // and ignored the pick, so it priced Auto order while the submit drained the pick
  // first. Red before the fix: the estimate sent `['blue','yellow']`.
  describe('textToImage — the estimate prices the order the submit drains', () => {
    it('a mature app, yellow pick: estimate and submit both send [yellow, blue]', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ buzzBudget: 1000, ...MATURE }));
      happyVersionLookup();
      happyUser();
      quoting(10);
      await caller().estimateWorkflow({
        blockToken: 'tok',
        body: validBody({ accountType: 'yellow' }),
      });
      const estimated = currenciesOf(true);
      expect(estimated).toEqual([['yellow', 'blue']]);

      mockSubmitWorkflow.mockClear();
      quoting(10);
      await caller().submitWorkflow({
        blockToken: 'tok',
        body: validBody({ accountType: 'yellow' }),
      });
      expect(currenciesOf(true)).toEqual(estimated);
      expect(currenciesOf(false)).toEqual(estimated);
    });

    it('a yellow pick on an SFW app is refused by the ESTIMATE too, with no orchestrator call', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ ...SFW }));
      happyVersionLookup();
      happyUser();
      quoting(10);
      await expect(
        caller().estimateWorkflow({ blockToken: 'tok', body: validBody({ accountType: 'yellow' }) })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: DISALLOWED });
      expect(mockSubmitWorkflow).not.toHaveBeenCalled();
    });

    it('no pick: the estimate keeps the Auto order', async () => {
      mockVerifyBlockToken.mockResolvedValue(validClaims({ ...MATURE }));
      happyVersionLookup();
      happyUser();
      quoting(10);
      await caller().estimateWorkflow({ blockToken: 'tok', body: validBody() });
      expect(currenciesOf(true)).toEqual([['blue', 'yellow']]);
    });
  });
});
