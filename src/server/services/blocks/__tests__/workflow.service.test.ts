import { describe, expect, it, vi, beforeEach } from 'vitest';
import { TRPCError } from '@trpc/server';
import type * as CoverageSource from '~/server/services/generation/coverage-source';

/**
 * Pure-helper coverage for the block workflow service. Snapshot mapping and
 * input building have no I/O, so we test them directly. resolveBlockVersion
 * goes through Prisma — mocked at the module boundary so the test stays
 * in-process and deterministic.
 */

const { mockDbRead } = vi.hoisted(() => ({
  mockDbRead: {
    modelVersion: { findUnique: vi.fn() },
  },
}));

vi.mock('~/server/db/client', () => ({ dbRead: mockDbRead }));

/**
 * `nextCoverageEnabled` reads Flipt, so on a machine with FLIPT_URL set these fixtures answered
 * under whichever rule was live remotely — the suite went red when the flag was turned on, with
 * nothing in the diff to blame. Pin the live rule; the fixtures below state `covered` only.
 */
vi.mock('~/server/services/generation/coverage-source', async (importOriginal) => ({
  ...(await importOriginal<typeof CoverageSource>()),
  nextCoverageEnabled: async () => false,
}));

import {
  appBlockTag,
  assertCheckpointVersionSupportsWorkflow,
  MAX_BLOCK_POLL_WAIT_SECONDS,
  blockPollWaitSecondsInput,
  resolveBlockPollWaitSeconds,
  buildCustomComfyWorkflowInput,
  buildImageWorkflowInput,
  buildTextToImageInput,
  BLOCK_CUSTOM_COMFY_STEP_NAME,
  BLOCK_STEP_NAME,
  BLOCK_IMAGE_WORKFLOW_TYPES,
  createBlockCustomComfyStep,
  isPageLoraResource,
  assertSourceImageCount,
  normalizeBlockSourceImages,
  projectAppWorkflow,
  resolveBlockImageWorkflowType,
  resolveBlockVersionContext,
  resolvePageResourceContext,
  snapshotFromWorkflow,
  WORKFLOW_METADATA_BLOCK_STEPS_KEY,
} from '../workflow.service';
import { blockWorkflowBodySchema } from '~/server/schema/blocks/workflow.schema';
import { getRecipe, REGISTERED_RECIPE_IDS } from '../recipes';
import {
  getStepByOrchestratorType,
  listRegisteredSteps,
  NATIVE_STEP_OUTPUT_KEY,
  NATIVELY_EXTRACTED_STEP_TYPES,
  postureProducesMedia,
  type AnyBlockStep,
} from '../steps';
import { nsfwLevelFromContentRating } from '~/shared/constants/browsingLevel.constants';
// REAL param-building path (no mocks): the generation graph validator and the
// step-metadata snapshot fn are the exact functions the orchestrator's
// `createWorkflowStepsFromGraph` runs to derive `workflowMetadata.params`. Both
// live in the browser-safe `shared/` tree (no DB/redis), so we import and run
// them for real in the integration-style test below.
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { reconcileSelectors } from '~/shared/form-graph/generation/reconcile';
import { allBaseModels } from '@civitai/shared/basemodel2';
import { isWorkflowAvailableFor } from '~/shared/generation/config/workflow-availability';
import { getImagesLimit } from '~/shared/generation/images-limit';
import { toStepMetadata } from '~/shared/utils/resource.utils';
import { removeEmpty } from '~/utils/object-helpers';
import type { GenerationCtx } from '~/shared/generation/context';

/** Every browsing level, so no fixture output is above the ceiling. */
const TEST_OUTPUT_CEILING = { maxBrowsingLevel: 31, serving: false, mint: null };

function fakeWorkflow(over: Record<string, unknown> = {}) {
  return {
    id: 'wf_123',
    createdAt: '2026-05-24T00:00:00Z',
    status: 'succeeded' as const,
    metadata: {},
    tags: [],
    arguments: {},
    steps: [],
    callbacks: [],
    tips: { civitai: 0, creators: 0 },
    cost: { total: 42 },
    currencies: [],
    upgradeMode: 'manual' as const,
    forceRefunded: false,
    ...over,
  };
}

/** `validateInput`'s own call, verbatim: reconcile the selector trio, then parse. */
const parseGenerationInput = (input: Record<string, unknown>, ext: GenerationCtx) =>
  generationHub.parse(reconcileSelectors(input).raw, ext);

describe('snapshotFromWorkflow', () => {
  it('maps the happy path with image URLs', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [
              {
                id: 'b1',
                url: 'https://cdn/img1.png',
                available: true,
                nsfwLevel: 'pg',
                type: 'image',
              },
              {
                id: 'b2',
                url: 'https://cdn/img2.png',
                available: true,
                nsfwLevel: 'pg',
                type: 'image',
              },
            ],
          },
        },
      ],
    });
    const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(snap.workflowId).toBe('wf_123');
    expect(snap.status).toBe('succeeded');
    expect(snap.cost).toEqual({ total: 42 });
    expect(snap.imageUrls).toEqual(['https://cdn/img1.png', 'https://cdn/img2.png']);
  });

  it('drops blobs that are pending or have no url (no broken-image links)', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'processing',
          metadata: {},
          output: {
            images: [
              {
                id: 'b1',
                url: 'https://cdn/ok.png',
                available: true,
                nsfwLevel: 'pg',
                type: 'image',
              },
              { id: 'b2', url: null, available: false, type: 'image' },
              { id: 'b3', url: 'https://cdn/blocked.png', available: false, type: 'image' },
              { id: 'b4', url: '', available: true, nsfwLevel: 'pg', type: 'image' },
            ],
          },
        },
      ],
    });
    const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toEqual(['https://cdn/ok.png']);
  });

  describe('blocked outputs', () => {
    // A videoGen output reports `available: true` even when the orchestrator has blocked it.
    const videoWorkflow = (video: Record<string, unknown>) =>
      fakeWorkflow({
        steps: [
          {
            $type: 'videoGen',
            name: BLOCK_STEP_NAME,
            status: 'succeeded',
            metadata: {},
            output: { video: { id: 'v1', type: 'video', available: true, ...video } },
          },
        ],
      });
    const CSAM_RULE = 'Potentially ToS violating content detected';

    it('CONTROL: a clean video surfaces on the snapshot and the projection', () => {
      const wf = videoWorkflow({ url: 'https://cdn/clean.mp4', nsfwLevel: 'pg' });
      expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toEqual([
        'https://cdn/clean.mp4',
      ]);
      expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images.map((i) => i.url)).toEqual(
        ['https://cdn/clean.mp4']
      );
    });

    it('never surfaces an available blob that carries a block reason', () => {
      const wf = videoWorkflow({
        url: 'https://cdn/blocked.mp4',
        nsfwLevel: 'na',
        blockedReason: CSAM_RULE,
      });
      const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
      expect(snap.imageUrls ?? []).toEqual([]);
      expect(JSON.stringify(snap)).not.toContain('blocked.mp4');
      const projected = projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING);
      expect(projected.images).toEqual([]);
      expect(JSON.stringify(projected)).not.toContain('blocked.mp4');
    });

    it('never surfaces a blocked image on a native step either', () => {
      const wf = fakeWorkflow({
        steps: [
          {
            $type: 'textToImage',
            name: 's1',
            status: 'succeeded',
            metadata: {},
            output: {
              images: [
                {
                  id: 'b1',
                  url: 'https://cdn/ok.png',
                  available: true,
                  nsfwLevel: 'pg',
                  type: 'image',
                },
                {
                  id: 'b2',
                  url: 'https://cdn/blocked.png',
                  available: true,
                  type: 'image',
                  nsfwLevel: 'na',
                  blockedReason: CSAM_RULE,
                },
              ],
            },
          },
        ],
      });
      expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toEqual([
        'https://cdn/ok.png',
      ]);
      expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images.map((i) => i.url)).toEqual(
        ['https://cdn/ok.png']
      );
    });

    it("reads blockedReason 'none' (any case) as not blocked", () => {
      for (const blockedReason of ['none', 'None', 'NONE']) {
        const wf = videoWorkflow({ url: 'https://cdn/ok.mp4', nsfwLevel: 'pg', blockedReason });
        expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toEqual([
          'https://cdn/ok.mp4',
        ]);
      }
    });
  });

  it('emits a non-empty sentinel workflowId when an orchestrator id is absent', () => {
    // The block SDK validator drops snapshots with an empty workflowId, which
    // strands ESTIMATE_RESULT until the 120s timeout (gotcha #55), so the
    // fallback must be non-empty.
    //
    // 🔴 THE FIXTURE IS SYNTHETIC AND THE FALLBACK IS CURRENTLY UNREACHABLE.
    // The orchestrator stamps a server-minted id on EVERY workflow it returns,
    // whatIf included (`WorkflowGrain.TryInitializeAsync` sets `Id` from the
    // grain key BEFORE the estimate-only early return), so `workflow.id` is not
    // observed absent on any path today. An earlier version of this test's name
    // and comment asserted the opposite — that a whatif workflow has no id —
    // and that was false. This pins the defensive floor, not an observed case:
    // the orchestrator's OpenAPI declares `id` optional-and-nullable and its
    // serializer omits nulls, so a regression would silently drop the field
    // rather than error.
    const snap = snapshotFromWorkflow(
      fakeWorkflow({ id: undefined }) as never,
      TEST_OUTPUT_CEILING
    );
    expect(snap.workflowId).toBe('whatif');
    expect(snap.workflowId.length).toBeGreaterThan(0);
  });

  it('maps orchestrator-internal statuses (unassigned/preparing/scheduled) to pending', () => {
    for (const status of ['unassigned', 'preparing', 'scheduled'] as const) {
      const snap = snapshotFromWorkflow(fakeWorkflow({ status }) as never, TEST_OUTPUT_CEILING);
      expect(snap.status).toBe('pending');
    }
  });

  it('omits cost when orchestrator returns no total', () => {
    const snap = snapshotFromWorkflow(fakeWorkflow({ cost: {} }) as never, TEST_OUTPUT_CEILING);
    expect(snap.cost).toBeUndefined();
  });

  it('omits imageUrls when there are no available images', () => {
    const snap = snapshotFromWorkflow(fakeWorkflow({ steps: [] }) as never, TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toBeUndefined();
  });

  it('ignores steps with non-image-producing types (e.g. chatCompletion)', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'chatCompletion',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: { images: [{ id: 'x', url: 'https://leak/', available: true, nsfwLevel: 'pg' }] },
        },
      ],
    });
    const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toBeUndefined();
  });

  // ---- #3520: silent model substitutions surfaced on the snapshot ----------
  //
  // The substitution happens during graph validation, before anything is
  // submitted, so it arrives EITHER as an explicit second argument (submit /
  // estimate replies, where the request's collector is still in scope) OR — and
  // this is the one that matters — off the workflow's persisted `metadata`, which
  // is what makes it survive to the TERMINAL POLL, the snapshot a block actually
  // renders from. The invariant being protected is "a caller billed for model A
  // and given model B must be able to find that out".
  it('surfaces modelSubstitutions passed alongside the workflow', () => {
    const snap = snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {
      modelSubstitutions: [{ requested: 2558804, applied: 2552908, reason: 'wrong-workflow' }],
    });
    expect(snap.modelSubstitutions).toEqual([
      { requested: 2558804, applied: 2552908, reason: 'wrong-workflow' },
    ]);
  });

  it('OMITS modelSubstitutions when nothing was substituted (byte-identical to before)', () => {
    // Three shapes that all mean "nothing to report": no second argument at all
    // (every pre-existing call site), an empty object, and an empty array. None
    // may add a key to the wire payload.
    for (const extra of [undefined, {}, { modelSubstitutions: [] }]) {
      const snap = snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, extra);
      expect('modelSubstitutions' in snap).toBe(false);
    }
  });

  // ---- 🔴 #3520 FIX 1: the record must SURVIVE TO THE POLL -----------------
  //
  // `pollWorkflow` / `cancelWorkflow` call `snapshotFromWorkflow(workflow)` with
  // NO second argument — they only have a freshly fetched Workflow. The poll is
  // also the only snapshot that carries `imageUrls`, i.e. the one a block renders
  // from. A submit-reply-only field is therefore gone before there is anything to
  // display beside it, and `block_workflows` does not retain the submitted body
  // to recover it from. These pin the metadata round-trip that closes that.
  describe('recovered from the workflow metadata (the poll path)', () => {
    const persisted = [
      { requested: 2558804, applied: 2552908, reason: 'wrong-workflow' },
      { requested: 987654321, applied: 2552908, reason: 'unrecognized' },
    ];

    it('reads modelSubstitutions off workflow.metadata with NO extra argument', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          metadata: { params: { prompt: 'a cat' }, modelSubstitutions: persisted },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.modelSubstitutions).toEqual(persisted);
    });

    it('is present on the TERMINAL poll shape — alongside the imageUrls it describes', () => {
      // The shape `pollWorkflow` actually hands to the block: succeeded, with
      // outputs. This is the exact call the fix exists for.
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          status: 'succeeded',
          metadata: { modelSubstitutions: persisted },
          steps: [
            {
              $type: 'textToImage',
              name: 's1',
              status: 'succeeded',
              metadata: {},
              output: {
                images: [
                  {
                    id: 'b1',
                    url: 'https://cdn/img1.png',
                    available: true,
                    nsfwLevel: 'pg',
                    type: 'image',
                  },
                ],
              },
            },
          ],
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.imageUrls).toEqual(['https://cdn/img1.png']);
      expect(snap.modelSubstitutions).toEqual(persisted);
    });

    it('an EXPLICIT extra wins over the metadata (the submit reply is authoritative)', () => {
      const fromRequest = [{ requested: 1, applied: 2, reason: 'gated' as const }];
      const snap = snapshotFromWorkflow(
        fakeWorkflow({ metadata: { modelSubstitutions: persisted } }) as never,
        TEST_OUTPUT_CEILING,
        { modelSubstitutions: fromRequest }
      );
      expect(snap.modelSubstitutions).toEqual(fromRequest);
    });

    it('still OMITS the field when the metadata has none (unchanged wire payload)', () => {
      for (const metadata of [
        {},
        { params: { prompt: 'x' } },
        { modelSubstitutions: [] },
        { modelSubstitutions: null },
        { modelSubstitutions: 'nope' },
      ]) {
        const snap = snapshotFromWorkflow(fakeWorkflow({ metadata }) as never, TEST_OUTPUT_CEILING);
        expect('modelSubstitutions' in snap).toBe(false);
      }
    });

    // 🔴 The metadata crosses a service boundary and feeds a PUBLIC wire field
    // whose `reason` is also a bounded prom label, so it is validated, not cast.
    it.each([
      ['a non-array', { modelSubstitutions: { requested: 1, applied: 2, reason: 'gated' } }],
      ['a null entry', { modelSubstitutions: [null] }],
      [
        'a non-numeric requested',
        { modelSubstitutions: [{ requested: '1', applied: 2, reason: 'gated' }] },
      ],
      [
        'a NaN applied',
        { modelSubstitutions: [{ requested: 1, applied: Number.NaN, reason: 'gated' }] },
      ],
      ['a missing reason', { modelSubstitutions: [{ requested: 1, applied: 2 }] }],
      [
        'an unknown reason',
        { modelSubstitutions: [{ requested: 1, applied: 2, reason: 'because' }] },
      ],
    ])('DROPS %s from the metadata rather than putting it on the wire', (_label, metadata) => {
      const snap = snapshotFromWorkflow(fakeWorkflow({ metadata }) as never, TEST_OUTPUT_CEILING);
      expect('modelSubstitutions' in snap).toBe(false);
    });

    it('keeps the VALID entries when a malformed one rides alongside', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          metadata: {
            modelSubstitutions: [
              { requested: 1, applied: 2, reason: 'because' },
              { requested: 3, applied: 4, reason: 'gated' },
            ],
          },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.modelSubstitutions).toEqual([{ requested: 3, applied: 4, reason: 'gated' }]);
    });
  });

  // ---- image extraction across ALL image-producing step types --------------
  // The extractor accepts THREE step types (textToImage / imageGen / comfy);
  // the happy-path test above only exercises textToImage. These pin the other
  // two branches + the cross-step concatenation order.
  it('surfaces images from an imageGen step', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'imageGen',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [{ id: 'g1', url: 'https://cdn/gen.png', available: true, nsfwLevel: 'pg' }],
          },
        },
      ],
    });
    const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toEqual(['https://cdn/gen.png']);
  });

  // A comfy step's output is `{ blobs }` (ComfyOutput), never `{ images }`.
  it('surfaces images from a comfy step', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'comfy',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: {
            blobs: [
              {
                id: 'c1',
                type: 'image',
                url: 'https://cdn/comfy.png',
                available: true,
                nsfwLevel: 'pg',
              },
            ],
          },
        },
      ],
    });
    const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toEqual(['https://cdn/comfy.png']);
  });

  it('concatenates available images across mixed image-producing steps in step order', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [{ id: 'a', url: 'https://cdn/a.png', available: true, nsfwLevel: 'pg' }],
          },
        },
        {
          // A non-image step interleaved — must be skipped, not break ordering.
          $type: 'chatCompletion',
          name: 's2',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [{ id: 'leak', url: 'https://leak/', available: true, nsfwLevel: 'pg' }],
          },
        },
        {
          $type: 'comfy',
          name: 's3',
          status: 'succeeded',
          metadata: {},
          output: {
            blobs: [
              {
                id: 'b',
                type: 'image',
                url: 'https://cdn/b.png',
                available: true,
                nsfwLevel: 'pg',
              },
            ],
          },
        },
      ],
    });
    const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toEqual(['https://cdn/a.png', 'https://cdn/b.png']);
  });

  it('tolerates an image-producing step that carries no output (undefined images)', () => {
    const wf = fakeWorkflow({
      steps: [{ $type: 'textToImage', name: 's1', status: 'processing', metadata: {} }],
    });
    const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toBeUndefined();
  });

  // ---- spentAccountType (money page blocks) --------------------------------
  // The snapshot surfaces the account that PRIMARILY funded the generation:
  // the accountType of the LARGEST realized debit on transactions.list.
  describe('spentAccountType (realized spent account)', () => {
    it('omits spentAccountType when there are no transactions (backward compatible)', () => {
      const snap = snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING);
      expect(snap.spentAccountType).toBeUndefined();
    });

    it('omits spentAccountType when the transactions list is empty', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({ transactions: { list: [] } }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBeUndefined();
    });

    it('surfaces the accountType of the largest debit (split blue+green → green when green is larger)', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          transactions: {
            list: [
              { type: 'debit', amount: 10, accountType: 'blue' },
              { type: 'debit', amount: 90, accountType: 'green' },
            ],
          },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBe('green');
    });

    it('reports blue when blue is the largest debit (free-funded generation)', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          transactions: {
            list: [
              { type: 'debit', amount: 80, accountType: 'blue' },
              { type: 'debit', amount: 5, accountType: 'yellow' },
            ],
          },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBe('blue');
    });

    it('ignores credits when picking the largest debit', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          transactions: {
            list: [
              { type: 'debit', amount: 20, accountType: 'yellow' },
              // A larger CREDIT (refund/correction) must not be treated as a spend.
              { type: 'credit', amount: 100, accountType: 'green' },
            ],
          },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBe('yellow');
    });

    it('omits spentAccountType when the largest debit is an internal-only account (fakeRed)', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          transactions: { list: [{ type: 'debit', amount: 50, accountType: 'fakeRed' }] },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBeUndefined();
    });

    it('compares debits by MAGNITUDE, so negatively-signed debit amounts still rank (Math.abs)', () => {
      // The orchestrator may represent a debit as a negative amount. The picker
      // ranks by absolute value, so a -90 green debit must outrank a -10 blue one
      // (existing tests only use positive amounts — this pins the sign-agnostic
      // branch).
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          transactions: {
            list: [
              { type: 'debit', amount: -10, accountType: 'blue' },
              { type: 'debit', amount: -90, accountType: 'green' },
            ],
          },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBe('green');
    });

    it('breaks an equal-magnitude tie deterministically toward the FIRST debit (reduce keeps the accumulator)', () => {
      // Two debits of equal magnitude: the reduce keeps `a` on a non-strict-greater
      // `b`, so the FIRST-listed debit wins. Pinning this guards against a flip to
      // `>=` that would silently change which account gets reported.
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          transactions: {
            list: [
              { type: 'debit', amount: 50, accountType: 'green' },
              { type: 'debit', amount: 50, accountType: 'yellow' },
            ],
          },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBe('green');
    });

    it('treats a debit with no amount as 0, so a real debit outranks it', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          transactions: {
            list: [
              { type: 'debit', accountType: 'blue' }, // amount omitted → 0
              { type: 'debit', amount: 5, accountType: 'green' },
            ],
          },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBe('green');
    });

    it('omits spentAccountType when the ONLY entries are credits (no debit to attribute)', () => {
      const snap = snapshotFromWorkflow(
        fakeWorkflow({
          transactions: {
            list: [
              { type: 'credit', amount: 30, accountType: 'green' },
              { type: 'credit', amount: 5, accountType: 'yellow' },
            ],
          },
        }) as never,
        TEST_OUTPUT_CEILING
      );
      expect(snap.spentAccountType).toBeUndefined();
    });
  });
});

describe('appBlockTag', () => {
  it('formats the per-app subqueue tag', () => {
    expect(appBlockTag('app_abc')).toBe('app-block:app_abc');
  });
  it('is the SAME format the submit path stamps (stamp/read cannot desync)', () => {
    // buildWorkflowTags (blocks.router) stamps `app-block:${claims.appId}`; the
    // read filter calls appBlockTag(claims.appId). Pin the literal so a change to
    // one without the other is caught.
    const appId = 'oauthClient_123';
    expect(appBlockTag(appId)).toBe(`app-block:${appId}`);
  });
});

describe('projectAppWorkflow', () => {
  it('projects the happy path to the clean AppWorkflow wire shape', () => {
    const wf = fakeWorkflow({
      id: 'wf_a',
      createdAt: '2026-07-15T12:00:00.000Z',
      status: 'succeeded',
      cost: { total: 30 },
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [
              {
                id: 'b1',
                url: 'https://cdn/i1.png',
                available: true,
                width: 1024,
                height: 768,
                nsfwLevel: 'pg',
                type: 'image',
              },
            ],
          },
        },
      ],
    });
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING)).toEqual({
      workflowId: 'wf_a',
      status: 'succeeded',
      images: [{ url: 'https://cdn/i1.png', width: 1024, height: 768, nsfwLevel: 1 }],
      cost: 30,
      createdAt: '2026-07-15T12:00:00.000Z',
      outputs: [{ url: 'https://cdn/i1.png', nsfwLevel: 'pg', kind: 'image' }],
    });
  });

  it('maps the orchestrator string nsfwLevel to the numeric browsing-level bitflag', () => {
    const cases: Array<[string, number | null]> = [
      ['g', 1], // SFW 'g' → PG (the raw map lacks it; canonical helper supplies it)
      ['pg', 1],
      ['pg13', 2],
      ['r', 4],
      ['x', 8],
      ['xxx', 16],
    ];
    for (const [rating, expected] of cases) {
      const wf = fakeWorkflow({
        steps: [
          {
            $type: 'textToImage',
            name: 's1',
            status: 'succeeded',
            metadata: {},
            output: {
              images: [{ id: 'b', url: 'https://cdn/x.png', available: true, nsfwLevel: rating }],
            },
          },
        ],
      });
      expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images[0].nsfwLevel).toBe(
        expected
      );
    }
  });

  it('an `na` output is restricted in position and never listed as an image', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [{ id: 'b', url: 'https://cdn/x.png', available: true, nsfwLevel: 'na' }],
          },
        },
      ],
    });
    const projected = projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(projected.images).toStrictEqual([]);
    expect(projected.outputs).toStrictEqual([{ restricted: true, reason: 'unrated' }]);
  });

  it('nulls width/height when the orchestrator omits them', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [{ id: 'b', url: 'https://cdn/x.png', available: true, nsfwLevel: 'pg' }],
          },
        },
      ],
    });
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images[0]).toEqual({
      url: 'https://cdn/x.png',
      width: null,
      height: null,
      nsfwLevel: 1,
    });
  });

  it('an unrated image is held in position and never listed, whatever the ceiling', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: { images: [{ id: 'b', url: 'https://cdn/x.png', available: true }] },
        },
      ],
    });
    const projected = projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(projected.images).toStrictEqual([]);
    expect(projected.outputs).toStrictEqual([{ pending: true }]);
  });

  it('drops pending/blocked/urless blobs (no dead links leaked)', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'processing',
          metadata: {},
          output: {
            images: [
              {
                id: 'b1',
                url: 'https://cdn/ok.png',
                available: true,
                nsfwLevel: 'pg',
                type: 'image',
              },
              { id: 'b2', url: null, available: false, type: 'image' },
              { id: 'b3', url: 'https://cdn/blocked.png', available: false, type: 'image' },
              { id: 'b4', url: '', available: true, nsfwLevel: 'pg', type: 'image' },
            ],
          },
        },
      ],
    });
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images).toEqual([
      { url: 'https://cdn/ok.png', width: null, height: null, nsfwLevel: 1 },
    ]);
  });

  it('maps orchestrator-internal statuses to the block-contract status set', () => {
    const map: Array<[string, string]> = [
      ['unassigned', 'pending'],
      ['preparing', 'pending'],
      ['scheduled', 'pending'],
      ['processing', 'processing'],
      ['succeeded', 'succeeded'],
      ['failed', 'failed'],
      ['expired', 'expired'],
      ['canceled', 'canceled'],
    ];
    for (const [orch, contract] of map) {
      expect(
        projectAppWorkflow(fakeWorkflow({ status: orch }) as never, TEST_OUTPUT_CEILING).status
      ).toBe(contract);
    }
  });

  it('returns cost:null when the orchestrator omits a total, and an empty images list for a pending workflow', () => {
    const wf = fakeWorkflow({ status: 'preparing', cost: {}, steps: [] });
    const projected = projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(projected.cost).toBeNull();
    expect(projected.images).toEqual([]);
    expect(projected.status).toBe('pending');
  });

  it('does NOT leak internal fields (steps/params/tags/transactions/metadata)', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'textToImage',
          name: 's1',
          status: 'succeeded',
          metadata: { params: { prompt: 'secret prompt' } },
          output: {
            images: [{ id: 'b', url: 'https://cdn/x.png', available: true, nsfwLevel: 'pg' }],
          },
        },
      ],
      tags: ['civitai', 'app-block:app_x'],
      transactions: { list: [{ type: 'debit', amount: 30, accountType: 'yellow' }] },
    });
    const projected = projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(Object.keys(projected).sort()).toEqual(
      ['cost', 'createdAt', 'images', 'outputs', 'status', 'workflowId'].sort()
    );
    expect(projected.outputs).toStrictEqual([
      { url: 'https://cdn/x.png', nsfwLevel: 'pg', kind: 'image' },
    ]);
    expect(JSON.stringify(projected)).not.toContain('secret prompt');
    expect(JSON.stringify(projected)).not.toContain('transactions');
  });

  it('ignores non-image-producing step types (no image leak from e.g. chatCompletion)', () => {
    const wf = fakeWorkflow({
      steps: [
        {
          $type: 'chatCompletion',
          name: 's1',
          status: 'succeeded',
          metadata: {},
          output: { images: [{ id: 'x', url: 'https://leak/', available: true, nsfwLevel: 'pg' }] },
        },
      ],
    });
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images).toEqual([]);
  });
});

describe('resolveBlockVersionContext', () => {
  beforeEach(() => {
    mockDbRead.modelVersion.findUnique.mockReset();
  });

  it('returns resolved fields when the version is published and belongs to the bound model', async () => {
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 99,
      baseModel: 'SDXL 1.0',
      modelId: 7,
      status: 'Published',
      model: { id: 7, type: 'Checkpoint' },
    });
    const out = await resolveBlockVersionContext(99, 7);
    expect(out).toEqual({
      modelId: 7,
      modelVersionId: 99,
      baseModel: 'SDXL 1.0',
      modelType: 'Checkpoint',
      // `gate` is the additive entitlement context the resolver now returns
      // (early-access / availability / coverage / members-only). This mock only
      // stubs id/baseModel/status/model, so the optional gate fields resolve to
      // undefined and coverage defaults to false.
      gate: {
        id: 99,
        status: 'Published',
        availability: undefined,
        usageControl: undefined,
        baseModel: 'SDXL 1.0',
        covered: false,
        coveredLive: false,
        modelUserId: undefined,
        modelType: 'Checkpoint',
        modelVersionAlias: null,
      },
    });
  });

  it('throws NOT_FOUND when the version is missing', async () => {
    mockDbRead.modelVersion.findUnique.mockResolvedValue(null);
    await expect(resolveBlockVersionContext(99, 7)).rejects.toBeInstanceOf(TRPCError);
    await expect(resolveBlockVersionContext(99, 7)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('throws NOT_FOUND when the version is unpublished (no information leak about other models)', async () => {
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 99,
      baseModel: 'SDXL 1.0',
      modelId: 7,
      status: 'Draft',
      model: { id: 7, type: 'Checkpoint' },
    });
    await expect(resolveBlockVersionContext(99, 7)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('throws FORBIDDEN when the version belongs to a different model than the bound one', async () => {
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 99,
      baseModel: 'SDXL 1.0',
      modelId: 8,
      status: 'Published',
      model: { id: 8, type: 'Checkpoint' },
    });
    await expect(resolveBlockVersionContext(99, 7)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('buildImageWorkflowInput — an omitted sampler is the family default', () => {
  // The literals are the CONTRACT, written out by hand from the graph files and matching what
  // `GET /api/v1/blocks/generation-samplers` reports (sampler-options.test.ts pins the same
  // values on that side). On `main` the submit path sent 'Euler' for every family.
  const body = {
    kind: 'textToImage' as const,
    modelId: 7,
    modelVersionId: 99,
    params: { prompt: 'a cat', quantity: 1 },
  };
  const resolvedFor = (baseModel: string, checkpointVersionId = 99) => ({
    baseModel,
    modelType: 'Checkpoint',
    checkpointVersionId,
    checkpointBaseModel: baseModel,
    additionalResourceTypes: new Map<number, string>(),
  });

  it.each([
    // SD family: the generator preselects 'Euler a', not 'Euler'.
    ['SDXL 1.0', 'SDXL', 'Euler a'],
    ['SD 1.5', 'SD1', 'Euler a'],
    // Anima offers no 'Euler' at all; its default is not its first option.
    ['Anima', 'Anima', 'euler_ancestral'],
    // Chroma's default happens to be 'Euler' (a control: unchanged by this fix).
    ['Chroma', 'Chroma', 'Euler'],
  ])('%s → %s family default %s', (baseModel, _family, sampler) => {
    const out = buildImageWorkflowInput(body as never, resolvedFor(baseModel));
    expect(out.baseModel).toBe(baseModel);
    expect(out.sampler).toBe(sampler);
  });

  it('a family with no sampler control (Flux1) gets no sampler key at all', () => {
    const out = buildImageWorkflowInput(body as never, resolvedFor('Flux.1 D', 691639));
    expect(out.baseModel).toBe('Flux.1 D');
    expect('sampler' in out).toBe(false);
  });

  it('HiDream resolves by VERSION: Full (1772448) gets UniPC, the default Dev version none', () => {
    const full = buildImageWorkflowInput(body as never, resolvedFor('HiDream', 1772448));
    expect(full.baseModel).toBe('HiDream');
    expect(full.sampler).toBe('UniPC');
    const dev = buildImageWorkflowInput(body as never, resolvedFor('HiDream', 1771369));
    expect(dev.baseModel).toBe('HiDream');
    expect('sampler' in dev).toBe(false);
  });

  it('an SD img2img body (source image) gets the same family default', () => {
    const out = buildImageWorkflowInput(
      { ...body, sourceImage: { url: 'https://x/y.png', width: 512, height: 512 } } as never,
      resolvedFor('SDXL 1.0')
    );
    expect(out.workflow).toBe('img2img');
    expect(out.sampler).toBe('Euler a');
  });

  it.each([
    ['SDXL 1.0', 99, 'DPM++ 2M Karras'],
    ['Anima', 99, 'heun'],
    // Explicit values pass through untouched even where the family has no control.
    ['Flux.1 D', 691639, 'Euler'],
  ])(
    '%s (version %s): an explicit sampler %s is sent unchanged',
    (baseModel, versionId, sampler) => {
      const out = buildImageWorkflowInput(
        { ...body, params: { ...body.params, sampler } } as never,
        resolvedFor(baseModel, versionId)
      );
      expect(out.sampler).toBe(sampler);
    }
  );
});

describe('buildTextToImageInput', () => {
  const baseBody = {
    kind: 'textToImage' as const,
    modelId: 7,
    modelVersionId: 99,
    params: {
      prompt: 'a cat',
      quantity: 1,
    },
  };
  // checkpointVersionId === body.modelVersionId for Checkpoint-bound installs
  // (resolveBlockCheckpoint returns the model as its own anchor). For LoRAs the
  // resolver returns a different versionId — represented here. `checkpointBaseModel`
  // is the RESOLVED checkpoint's baseModel (drives the graph `baseModel`).
  const checkpointResolved = {
    baseModel: 'SDXL 1.0',
    modelType: 'Checkpoint',
    checkpointVersionId: 99,
    checkpointBaseModel: 'SDXL 1.0',
    additionalResourceTypes: new Map<number, string>(),
  };
  const sd1CheckpointResolved = {
    baseModel: 'SD 1.5',
    modelType: 'Checkpoint',
    checkpointVersionId: 99,
    checkpointBaseModel: 'SD 1.5',
    additionalResourceTypes: new Map<number, string>(),
  };
  const fluxLoraResolved = {
    baseModel: 'Flux.1 D',
    modelType: 'LORA',
    checkpointVersionId: 691639,
    checkpointBaseModel: 'Flux.1 D',
    additionalResourceTypes: new Map<number, string>(),
  };

  // New shape: the function now emits the flat generation-graph `input`
  // (`{ workflow, baseModel, model, resources, prompt, ...top-level params }`)
  // rather than the legacy `{ params, resources }` GenerateImageSchema. The
  // checkpoint is the `model` anchor; `resources` holds ONLY additional networks
  // (LoRAs). Dimensions live on `aspectRatio` (raw here — the graph's
  // aspectRatio node snaps them to a canonical bucket at validation time).

  it('anchors the graph on the resolved checkpoint baseModel', () => {
    expect(buildTextToImageInput(baseBody as never, checkpointResolved).baseModel).toBe('SDXL 1.0');
    expect(buildTextToImageInput(baseBody as never, sd1CheckpointResolved).baseModel).toBe(
      'SD 1.5'
    );
    expect(buildTextToImageInput(baseBody as never, fluxLoraResolved).baseModel).toBe('Flux.1 D');
  });

  it('refuses an unknown checkpoint base model instead of running it as another family', () => {
    expect(() =>
      buildTextToImageInput(baseBody as never, {
        ...checkpointResolved,
        checkpointBaseModel: 'NotABaseModel',
      })
    ).toThrow(/unknown checkpoint base model/);
  });

  it('fills SDXL/Flux-class defaults (1024x1024) when the block omits dimensions', () => {
    const out = buildTextToImageInput(baseBody as never, checkpointResolved) as {
      aspectRatio: { width: number; height: number };
    };
    expect(out.aspectRatio.width).toBe(1024);
    expect(out.aspectRatio.height).toBe(1024);
  });

  it('fills SD1/SD2 defaults (512x512) for older base models', () => {
    const out = buildTextToImageInput(baseBody as never, sd1CheckpointResolved) as {
      aspectRatio: { width: number; height: number };
    };
    expect(out.aspectRatio.width).toBe(512);
    expect(out.aspectRatio.height).toBe(512);
  });

  it('respects block-supplied width/height when set', () => {
    const body = {
      ...baseBody,
      params: { ...baseBody.params, width: 768, height: 1152 },
    };
    const out = buildTextToImageInput(body as never, checkpointResolved) as {
      aspectRatio: { value: string; width: number; height: number };
    };
    expect(out.aspectRatio.width).toBe(768);
    expect(out.aspectRatio.height).toBe(1152);
    expect(out.aspectRatio.value).toBe('768:1152');
  });

  it('defaults sampler/steps and pins workflow to txt2img', () => {
    const out = buildTextToImageInput(baseBody as never, checkpointResolved);
    // SDXL's family default, not a literal 'Euler' — see "omitted sampler" below.
    expect(out.sampler).toBe('Euler a');
    expect(out.steps).toBe(25);
    expect(out.workflow).toBe('txt2img');
    expect(out.priority).toBe('low');
    expect(out.prompt).toBe('a cat');
  });

  it('puts the bound Checkpoint at `model` with no additional resources', () => {
    const out = buildTextToImageInput(baseBody as never, checkpointResolved);
    expect(out.model).toEqual({ id: 99 });
    expect(out.resources).toEqual([]);
  });

  it('anchors `model` on the resolved checkpoint and pushes the bound LoRA into resources', () => {
    const out = buildTextToImageInput(baseBody as never, fluxLoraResolved);
    // The resolver picks 691639 for Flux1 family (publisher default in this
    // fixture); the host doesn't second-guess what the resolver returned. The
    // bound LoRA (body model 99) is the only additional network.
    expect(out.model).toEqual({ id: 691639 });
    // #4159 — `model.type` is the RESOLVED type, carried from
    // `resolveBlockVersionContext`, not a literal. `resourceSchema` (the
    // resources node's OUTPUT schema) requires it.
    expect(out.resources).toEqual([{ id: 99, strength: 1, model: { type: 'LORA' } }]);
  });

  // #4159 — the resolved type is THREADED, not hardcoded. A LoCon-bound install
  // must emit `LoCon`, so a mutant that pins the literal `'LORA'` dies here.
  it('carries the bound model’s own resolved type (LoCon, not a hardcoded LORA)', () => {
    const out = buildTextToImageInput(baseBody as never, {
      ...fluxLoraResolved,
      modelType: 'LoCon',
    });
    expect(out.resources).toEqual([{ id: 99, strength: 1, model: { type: 'LoCon' } }]);
  });

  // #4159 scope bound. Reviving the bound-model push must not let a type the
  // graph routes to its OWN singleton node be submitted as an additional
  // network. Both singleton types are covered — one is not evidence about the
  // other, and a mutant naming only one would otherwise survive.
  it.each([['VAE'], ['Upscaler']])(
    'refuses a bound model of singleton-slot type %s rather than billing it as a network',
    (modelType) => {
      expect(() =>
        buildTextToImageInput(baseBody as never, { ...fluxLoraResolved, modelType })
      ).toThrow(new RegExp(`bound to a ${modelType} model`));
    }
  );

  // …and the LoRA family is NOT caught by that guard — otherwise the guard
  // would pass by rejecting everything, including the case the fix exists for.
  it.each([['LORA'], ['LoCon'], ['DoRA'], ['TextualInversion']])(
    'still admits an additional-network bound type (%s)',
    (modelType) => {
      const out = buildTextToImageInput(baseBody as never, { ...fluxLoraResolved, modelType });
      expect(out.resources).toEqual([{ id: 99, strength: 1, model: { type: modelType } }]);
    }
  );

  it('forwards block-supplied sampler/steps/seed overrides', () => {
    const body = {
      ...baseBody,
      params: { ...baseBody.params, sampler: 'DPM++ 2M Karras', steps: 30, seed: 12345 },
    };
    const out = buildTextToImageInput(body as never, checkpointResolved);
    expect(out.sampler).toBe('DPM++ 2M Karras');
    expect(out.steps).toBe(30);
    expect(out.seed).toBe(12345);
  });

  // ── Page-LoRA (Increment 1): fan additionalResources into `resources` ──────
  //
  // #4159 — every entry now carries `model: { type }`, taken from the caller's
  // resolved `additionalResourceTypes` map (the types `resolvePageLoraGates`
  // already read). Types are deliberately MIXED across the fixtures below so a
  // hardcoded literal cannot satisfy them.
  const types = (m: Record<number, string>) =>
    new Map<number, string>(Object.entries(m).map(([k, v]) => [Number(k), v]));

  it('fans N additional LoRAs into the resources array (checkpoint stays on `model`)', () => {
    const body = {
      ...baseBody,
      additionalResources: [
        { modelVersionId: 201, strength: 0.8 },
        { modelVersionId: 202, strength: 1.2 },
        { modelVersionId: 203, strength: -0.5 },
      ],
    };
    const out = buildTextToImageInput(body as never, {
      ...checkpointResolved,
      additionalResourceTypes: types({ 201: 'LORA', 202: 'LoCon', 203: 'DoRA' }),
    });
    expect(out.model).toEqual({ id: 99 });
    expect(out.resources).toEqual([
      { id: 201, strength: 0.8, model: { type: 'LORA' } },
      { id: 202, strength: 1.2, model: { type: 'LoCon' } },
      { id: 203, strength: -0.5, model: { type: 'DoRA' } },
    ]);
  });

  // #4159 fail-closed: a resource whose type the caller did not resolve is a
  // server wiring bug, not something to paper over with a default that would
  // mis-slot a non-LoRA once the deferred VAE/embedding increment lands.
  it('throws rather than guessing when an additionalResource has no resolved type', () => {
    const body = {
      ...baseBody,
      additionalResources: [{ modelVersionId: 201, strength: 0.8 }],
    };
    expect(() =>
      buildTextToImageInput(body as never, {
        ...checkpointResolved,
        additionalResourceTypes: types({ 999: 'LORA' }),
      })
    ).toThrow(/additional resource type was not resolved/);
  });

  it('does NOT duplicate the checkpoint when an additionalResource repeats it', () => {
    const body = {
      ...baseBody,
      additionalResources: [
        { modelVersionId: 99, strength: 0.7 }, // same as the checkpoint anchor (`model`)
        { modelVersionId: 201, strength: 1 },
      ],
    };
    const out = buildTextToImageInput(body as never, {
      ...checkpointResolved,
      additionalResourceTypes: types({ 99: 'LORA', 201: 'LORA' }),
    });
    // The checkpoint stays as the `model` anchor (no double-bill); only the
    // genuinely-new LoRA lands in resources.
    expect(out.model).toEqual({ id: 99 });
    expect(out.resources).toEqual([{ id: 201, strength: 1, model: { type: 'LORA' } }]);
  });

  it('does NOT duplicate the bound-model network when the body model is a LoRA', () => {
    // fluxLoraResolved: checkpointVersionId=691639 (resolver anchor → `model`),
    // body.modelVersionId=99 is itself a LoRA pushed into resources. An
    // additionalResource repeating either id must be deduped.
    const body = {
      ...baseBody,
      additionalResources: [
        { modelVersionId: 691639, strength: 0.5 }, // == checkpoint anchor (`model`)
        { modelVersionId: 99, strength: 0.5 }, // == bound-model network
        { modelVersionId: 300, strength: 0.9 }, // genuinely new
      ],
    };
    const out = buildTextToImageInput(body as never, {
      ...fluxLoraResolved,
      additionalResourceTypes: types({ 691639: 'LORA', 99: 'LORA', 300: 'DoRA' }),
    });
    expect(out.model).toEqual({ id: 691639 });
    expect(out.resources).toEqual([
      { id: 99, strength: 1, model: { type: 'LORA' } },
      { id: 300, strength: 0.9, model: { type: 'DoRA' } },
    ]);
  });

  it('first-wins dedupe for a LoRA that appears twice in additionalResources', () => {
    const body = {
      ...baseBody,
      additionalResources: [
        { modelVersionId: 201, strength: 0.3 },
        { modelVersionId: 201, strength: 0.9 }, // duplicate id
      ],
    };
    const out = buildTextToImageInput(body as never, {
      ...checkpointResolved,
      additionalResourceTypes: types({ 201: 'LoCon' }),
    });
    // first occurrence kept
    expect(out.resources).toEqual([{ id: 201, strength: 0.3, model: { type: 'LoCon' } }]);
  });

  it('emits no additional resources when additionalResources is absent', () => {
    const out = buildTextToImageInput(baseBody as never, checkpointResolved);
    expect(out.model).toEqual({ id: 99 });
    expect(out.resources).toEqual([]);
  });
});

describe('isPageLoraResource', () => {
  it('returns true for the LoRA family (LORA / LoCon / DoRA)', () => {
    expect(isPageLoraResource('LORA')).toBe(true);
    expect(isPageLoraResource('LoCon')).toBe(true);
    expect(isPageLoraResource('DoRA')).toBe(true);
  });

  it('returns false for non-LoRA types (Checkpoint / VAE / TextualInversion)', () => {
    expect(isPageLoraResource('Checkpoint')).toBe(false);
    expect(isPageLoraResource('VAE')).toBe(false);
    expect(isPageLoraResource('TextualInversion')).toBe(false);
    expect(isPageLoraResource('Upscaler')).toBe(false);
  });
});

describe('resolvePageResourceContext', () => {
  beforeEach(() => {
    mockDbRead.modelVersion.findUnique.mockReset();
  });

  it('returns the gate bag + baseModel + modelType with NO modelId binding check', async () => {
    // Note: modelId (8) intentionally differs from any "expected" model — the
    // page resolver has no binding to enforce, so this resolves successfully
    // where resolveBlockVersionContext(…, 7) would FORBIDDEN.
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 201,
      baseModel: 'SDXL 1.0',
      modelId: 8,
      status: 'Published',
      availability: 'Public',
      usageControl: 'Download',
      meta: null,
      generationCoverage: { covered: true },
      model: { id: 8, type: 'LORA', userId: 55 },
    });
    const out = await resolvePageResourceContext(201);
    expect(out).toEqual({
      modelId: 8,
      modelVersionId: 201,
      baseModel: 'SDXL 1.0',
      modelType: 'LORA',
      gate: {
        id: 201,
        status: 'Published',
        availability: 'Public',
        usageControl: 'Download',
        baseModel: 'SDXL 1.0',
        covered: true,
        coveredLive: true,
        modelUserId: 55,
        modelType: 'LORA',
        modelVersionAlias: null,
      },
    });
  });

  it('defaults covered to false when no generationCoverage row exists', async () => {
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 201,
      baseModel: 'SDXL 1.0',
      modelId: 8,
      status: 'Published',
      availability: 'Public',
      usageControl: 'Download',
      meta: null,
      generationCoverage: null,
      model: { id: 8, type: 'LORA', userId: 55 },
    });
    const out = await resolvePageResourceContext(201);
    expect(out.gate.covered).toBe(false);
  });

  it('reads the generation alias from version.meta.generationAlias', async () => {
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 201,
      baseModel: 'SDXL 1.0',
      modelId: 8,
      status: 'Published',
      availability: 'Public',
      usageControl: 'Download',
      meta: { generationAlias: { versionId: 999 } },
      generationCoverage: { covered: true },
      model: { id: 8, type: 'LORA', userId: 55 },
    });
    const out = await resolvePageResourceContext(201);
    expect(out.gate.modelVersionAlias).toEqual({ versionId: 999 });
  });

  it('throws NOT_FOUND when the version is missing', async () => {
    mockDbRead.modelVersion.findUnique.mockResolvedValue(null);
    await expect(resolvePageResourceContext(201)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('throws NOT_FOUND when the version is unpublished (no info leak)', async () => {
    mockDbRead.modelVersion.findUnique.mockResolvedValue({
      id: 201,
      baseModel: 'SDXL 1.0',
      modelId: 8,
      status: 'Draft',
      availability: 'Public',
      usageControl: 'Download',
      meta: null,
      generationCoverage: { covered: true },
      model: { id: 8, type: 'LORA', userId: 55 },
    });
    await expect(resolvePageResourceContext(201)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration-style: REAL block input → REAL graph validation → REAL params
// ─────────────────────────────────────────────────────────────────────────────
//
// WHY THIS EXISTS (the audit's 🟡 gap): the router-level tests in
// `src/server/routers/__tests__/blocks.router.workflow.test.ts` mock
// `createWorkflowStepsFromGraphInput` WHOLESALE — they hand the router a canned
// `{ workflowMetadata }` and assert the router attaches it to the real submit
// body / omits it on whatIf. That proves the router PLUMBING but NOT the PR's
// headline claim: that REAL block input, run through the ACTUAL param-mapping,
// yields a POPULATED `workflowMetadata.params`. A regression in
// `buildTextToImageInput` or the param snapshot (e.g. dropping `prompt`/`seed`,
// or the graph silently blanking them) would leave those plumbing tests green
// while shipping blank queue/remix metadata. This closes that gap.
//
// WHAT IS REAL vs STUBBED, and why:
//   • REAL  — `buildTextToImageInput` (the block→graph-input translator under
//             test), `parseGenerationInput` (the EXACT validator
//             `createWorkflowStepsFromGraph` runs via `validateInput`), and
//             `toStepMetadata` + `removeEmpty` (the EXACT param-snapshot fns
//             that build `workflowMetadata.params`). This is the whole
//             param-mapping path the PR touches — nothing about how `params` is
//             derived is mocked.
//   • STUBBED (by NOT running it) — resource ENRICHMENT
//             (`validateAndEnrichResources` → `getResourceData`, a DB/network
//             lookup) and the orchestrator step-input handlers. Those are
//             external IO and do NOT contribute to `params` (params come from
//             the validated graph output minus model/resources/vae). We re-run
//             `createWorkflowStepsFromGraph`'s param logic faithfully
//             (safeParse → toStepMetadata → removeEmpty) rather than calling
//             `createWorkflowStepsFromGraphInput`, which would drag in the real
//             DB client + event-engine-common import graph (un-runnable on this
//             host, and the reason the router tests mock it wholesale).
//
// HONEST LIMITATION: this asserts the params snapshot + the CHECKPOINT in
// `resources`. It does NOT assert ADDITIONAL LoRA resources land in
// `workflowMetadata.resources`, because the graph's `resources` node requires
// the enriched ResourceData map (from `getResourceData`) to validate unknown
// version ids — without enrichment `safeParse` rejects them. Faking that map
// would prove a mock, not real behavior, so the additional-resource→metadata
// linkage is intentionally left to the (mocked) router test's
// `realBody.metadata.resources` assertion. The checkpoint anchor, which the
// graph resolves WITHOUT enrichment, IS covered here.
describe('block input yields populated workflow metadata params (real graph path)', () => {
  // A free user's generation context — the same shape `buildGenerationContext`
  // produces, hand-built so the test stays off sysRedis/DB. The graph validator
  // reads limits/tier/gateRules from this; nothing here affects how `params` is
  // snapshotted.
  const externalCtx: GenerationCtx = {
    limits: { maxQuantity: 4, maxResources: 10, vidQuantity: 1 },
    user: { isMember: false, tier: 'free' },
    flags: {},
    selfHostedDisabledBaseModels: [],
    selfHostedMode: 'enabled',
    gateRules: [],
  };

  // Mirror of the param-snapshot CALCULATION inside
  // `createWorkflowStepsFromGraph`: validate the graph input, then
  // `removeEmpty(toStepMetadata(data).params)`. (Computed-key stripping and the
  // seed default also live there, but our body supplies a literal seed and our
  // asserted fields are all form inputs, never computed — so this faithfully
  // reproduces the `workflowMetadata.params` for this body.)
  function paramsFromRealGraph(input: Record<string, unknown>) {
    const result = parseGenerationInput(input, externalCtx);
    if (!result.success) {
      throw new Error(`graph validation failed: ${JSON.stringify(result.errors)}`);
    }
    const meta = toStepMetadata(result.data as never);
    return {
      params: removeEmpty(meta.params as Record<string, unknown>),
      resources: meta.resources,
    };
  }

  it('populates params (prompt/seed/sampler/cfgScale/steps) from real block input', () => {
    // A realistic form-shaped textToImage block body — the Extract<…,'textToImage'>
    // shape the iframe posts: per-image params the user set in the block UI.
    const body = {
      kind: 'textToImage' as const,
      modelId: 7,
      modelVersionId: 99,
      params: {
        prompt: 'a photo of a cat astronaut',
        negativePrompt: 'blurry, low quality',
        cfgScale: 7,
        sampler: 'Euler a',
        steps: 25,
        seed: 12345,
        quantity: 1,
      },
    };
    // checkpoint-bound install: the resolved checkpoint IS body.modelVersionId.
    const resolved = {
      baseModel: 'SDXL 1.0',
      modelType: 'Checkpoint',
      checkpointVersionId: 99,
      checkpointBaseModel: 'SDXL 1.0',
      additionalResourceTypes: new Map<number, string>(),
    };

    // REAL translator → REAL graph validation → REAL param snapshot.
    const input = buildTextToImageInput(body as never, resolved);
    const { params, resources } = paramsFromRealGraph(input);

    // The headline claim: params is POPULATED with the user's form fields
    // (verbatim), not blank. A regression that re-blanks block metadata fails here.
    expect(params).toMatchObject({
      workflow: 'txt2img',
      prompt: 'a photo of a cat astronaut',
      negativePrompt: 'blurry, low quality',
      cfgScale: 7,
      sampler: 'Euler a',
      steps: 25,
      seed: 12345,
      quantity: 1,
    });
    // The selection is derived from the checkpoint baseModel by the real translator.
    expect(params).toMatchObject({ baseModel: 'SDXL 1.0', surface: 'SDXL' });

    // The checkpoint anchor shows up in the resources snapshot (this is the part
    // of `workflowMetadata.resources` the graph resolves without enrichment).
    expect(resources).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 99, model: { type: 'Checkpoint' } })])
    );
  });

  it('snaps SD1 defaults and still populates params for an SD1.5 checkpoint', () => {
    // Cross-check a second ecosystem so the assertion isn't SDXL-specific: the
    // real graph must snap SD1.5 to 512² and carry the same form params through.
    const body = {
      kind: 'textToImage' as const,
      modelId: 7,
      modelVersionId: 99,
      params: { prompt: 'a dog', sampler: 'DPM++ 2M Karras', steps: 30, seed: 777, quantity: 2 },
    };
    const resolved = {
      baseModel: 'SD 1.5',
      modelType: 'Checkpoint',
      checkpointVersionId: 99,
      checkpointBaseModel: 'SD 1.5',
      additionalResourceTypes: new Map<number, string>(),
    };
    const input = buildTextToImageInput(body as never, resolved);
    const { params } = paramsFromRealGraph(input);
    expect(params).toMatchObject({
      workflow: 'txt2img',
      baseModel: 'SD 1.5',
      surface: 'SD1',
      prompt: 'a dog',
      sampler: 'DPM++ 2M Karras',
      steps: 30,
      seed: 777,
      quantity: 2,
    });
    expect(params.aspectRatio).toMatchObject({ width: 512, height: 512 });
  });

  it('emitted img2img input validates through the REAL generation graph (SDXL)', () => {
    // Proves the generalized bridge output is graph-valid end-to-end: a bounded
    // source image → workflow:img2img with an images[] init node the SD-family
    // graph accepts (denoise applies at its default; aspectRatio is dropped).
    const body = {
      kind: 'textToImage' as const,
      modelId: 7,
      modelVersionId: 99,
      params: { prompt: 'a cat', quantity: 1 },
      sourceImage: { url: 'https://image.civitai.com/abc/def.jpeg', width: 768, height: 1024 },
    };
    const resolved = {
      baseModel: 'SDXL 1.0',
      modelType: 'Checkpoint',
      checkpointVersionId: 99,
      checkpointBaseModel: 'SDXL 1.0',
      additionalResourceTypes: new Map<number, string>(),
    };
    const input = buildImageWorkflowInput(body as never, resolved);
    const result = parseGenerationInput(input, externalCtx);
    if (!result.success) {
      throw new Error(`img2img graph validation failed: ${JSON.stringify(result.errors)}`);
    }
    expect((result.data as { workflow: string }).workflow).toBe('img2img');
    const images = (result.data as { images?: Array<{ url: string }> }).images;
    expect(images).toEqual([
      expect.objectContaining({ url: 'https://image.civitai.com/abc/def.jpeg' }),
    ]);
  });

  // Edit-capable ecosystems (EDIT_IMG_IDS) route a source-image body to
  // `img2img:edit`, NOT plain `img2img`. Prove end-to-end that the emitted input
  // validates through the REAL generation graph AND routes to img2img:edit (i.e.
  // the ecosystem is NOT silently auto-corrected) for each edit ecosystem — the
  // same `images` reference node the onsite generator feeds (openai-graph /
  // flux-kontext-graph / qwen-graph). `checkpointVersionId` uses each ecosystem's
  // real locked version id so the modelLocked graph doesn't remap it.
  it.each([
    ['OpenAI', 'OpenAI', 3311434],
    ['Qwen', 'Qwen', 2558804],
    ['Flux.1 Kontext', 'Flux1Kontext', 1892509],
  ])(
    'emitted img2img:edit input validates through the REAL graph for %s (ecosystem %s)',
    (baseModel, ecoKey, versionId) => {
      const body = {
        kind: 'textToImage' as const,
        modelId: 7,
        modelVersionId: versionId,
        params: { prompt: 'make the cat wear a hat', quantity: 1 },
        sourceImage: {
          url: 'https://image.civitai.com/abc/def.jpeg',
          width: 1024,
          height: 1024,
        },
      };
      const resolved = {
        baseModel,
        modelType: 'Checkpoint',
        checkpointVersionId: versionId,
        checkpointBaseModel: baseModel,
      };
      const input = buildImageWorkflowInput(body as never, resolved);
      // The builder routes to img2img:edit deterministically.
      expect(input.workflow).toBe('img2img:edit');
      expect(input.baseModel).toBe(baseModel);

      // The REAL graph accepts it AND keeps it routed to img2img:edit on the
      // asserted surface (no auto-correction to a supported-but-wrong route).
      const result = parseGenerationInput(input, externalCtx);
      if (!result.success) {
        throw new Error(`img2img:edit graph validation failed: ${JSON.stringify(result.errors)}`);
      }
      const data = result.data as {
        workflow: string;
        surface: string;
        images?: Array<{ url: string }>;
      };
      expect(data.workflow).toBe('img2img:edit');
      expect(data.surface).toBe(ecoKey);
      // The bounded source image rides into the graph's reference `images` node.
      expect(data.images).toEqual([
        expect.objectContaining({ url: 'https://image.civitai.com/abc/def.jpeg' }),
      ]);
    }
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks IMAGE bridge (Phase-2a): generalized image-workflow builder
// ─────────────────────────────────────────────────────────────────────────────
describe('buildImageWorkflowInput (generalized image-workflow bridge)', () => {
  const baseBody = {
    kind: 'textToImage' as const,
    modelId: 7,
    modelVersionId: 99,
    params: { prompt: 'a cat', quantity: 1 },
  };
  const checkpointResolved = {
    baseModel: 'SDXL 1.0',
    modelType: 'Checkpoint',
    checkpointVersionId: 99,
    checkpointBaseModel: 'SDXL 1.0',
    additionalResourceTypes: new Map<number, string>(),
  };
  const validSourceImage = {
    url: 'https://image.civitai.com/abc/def.jpeg',
    width: 768,
    height: 1024,
  };

  it('exposes exactly the image workflow allowlist (txt2img, img2img, img2img:edit)', () => {
    expect([...BLOCK_IMAGE_WORKFLOW_TYPES]).toEqual(['txt2img', 'img2img', 'img2img:edit']);
  });

  it('resolveBlockImageWorkflowType derives the variant from body + base model', () => {
    // No source image → txt2img regardless of base model.
    expect(resolveBlockImageWorkflowType(baseBody as never)).toBe('txt2img');
    expect(resolveBlockImageWorkflowType(baseBody as never, 'OpenAI')).toBe('txt2img');
    // Source image + SD-family base model → img2img.
    expect(
      resolveBlockImageWorkflowType(
        { ...baseBody, sourceImage: validSourceImage } as never,
        'SDXL 1.0'
      )
    ).toBe('img2img');
    // Source image + edit-capable base model → img2img:edit.
    for (const eco of ['OpenAI', 'Qwen', 'Flux.1 Kontext']) {
      expect(
        resolveBlockImageWorkflowType({ ...baseBody, sourceImage: validSourceImage } as never, eco)
      ).toBe('img2img:edit');
    }
    // Source image + base model that supports neither img2img variant (Flux.1 D,
    // txt2img-only) → BAD_REQUEST.
    let caught: unknown;
    try {
      resolveBlockImageWorkflowType(
        { ...baseBody, sourceImage: validSourceImage } as never,
        'Flux.1 D'
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught).toMatchObject({ code: 'BAD_REQUEST' });
    // Source image + no base model (undefined) → BAD_REQUEST too.
    expect(() =>
      resolveBlockImageWorkflowType({ ...baseBody, sourceImage: validSourceImage } as never)
    ).toThrow(TRPCError);
  });

  it('emits workflow:img2img + an images[] init image when a source image is present', () => {
    const body = { ...baseBody, sourceImage: validSourceImage };
    const out = buildImageWorkflowInput(body as never, checkpointResolved);
    expect(out.workflow).toBe('img2img');
    // The graph's imagesDef consumes { url, width, height }.
    expect(out.images).toEqual([
      { url: 'https://image.civitai.com/abc/def.jpeg', width: 768, height: 1024 },
    ]);
    // Dimensions come from the source image in img2img → aspectRatio is omitted
    // (the SD graph gates aspectRatio to `when: !hasImages`).
    expect(out.aspectRatio).toBeUndefined();
    // The checkpoint anchor + cost-profile fields are unchanged.
    expect(out.model).toEqual({ id: 99 });
    expect(out.quantity).toBe(1);
    expect(out.priority).toBe('low');
  });

  it('emits workflow:txt2img (with aspectRatio, no images) when there is no source image', () => {
    const out = buildImageWorkflowInput(baseBody as never, checkpointResolved);
    expect(out.workflow).toBe('txt2img');
    expect(out.images).toBeUndefined();
    expect(out.aspectRatio).toMatchObject({ width: 1024, height: 1024 });
  });

  it('buildTextToImageInput is the same builder (back-compat alias) and stays txt2img-compatible', () => {
    expect(buildTextToImageInput).toBe(buildImageWorkflowInput);
    const out = buildTextToImageInput(baseBody as never, checkpointResolved);
    expect(out.workflow).toBe('txt2img');
  });

  it('rejects a non-image (explicit) workflow type fail-closed with BAD_REQUEST', () => {
    let caught: unknown;
    try {
      buildImageWorkflowInput(baseBody as never, checkpointResolved, 'txt2vid');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught).toMatchObject({ code: 'BAD_REQUEST' });
    expect((caught as TRPCError).message).toMatch(/only image workflows/);
  });

  it('preserves the LoRA-stack fan-out on the img2img path (gates + resources unchanged)', () => {
    // The additionalResources fan-out (each entry gated per-item upstream in the
    // router) must apply identically whether or not a source image is present —
    // generalizing the builder must not drop the resource path.
    const body = {
      ...baseBody,
      sourceImage: validSourceImage,
      additionalResources: [
        { modelVersionId: 201, strength: 0.8 },
        { modelVersionId: 202, strength: 1.2 },
      ],
    };
    const out = buildImageWorkflowInput(body as never, {
      ...checkpointResolved,
      additionalResourceTypes: new Map([
        [201, 'LORA'],
        [202, 'DoRA'],
      ]),
    });
    expect(out.workflow).toBe('img2img');
    expect(out.model).toEqual({ id: 99 });
    expect(out.resources).toEqual([
      { id: 201, strength: 0.8, model: { type: 'LORA' } },
      { id: 202, strength: 1.2, model: { type: 'DoRA' } },
    ]);
    // The init image rides alongside the resources — both are present.
    expect(out.images).toHaveLength(1);
  });

  it('carries the same cost-profile fields on img2img as txt2img (budget preflight sees the same shape)', () => {
    // The router's budget preflight costs the built input via the orchestrator
    // whatIf. Generalizing to img2img must not change the fields that drive cost
    // (quantity / priority / prompt / resources) — only add the init image.
    const txt = buildImageWorkflowInput(baseBody as never, checkpointResolved);
    const img = buildImageWorkflowInput(
      { ...baseBody, sourceImage: validSourceImage } as never,
      checkpointResolved
    );
    for (const key of ['quantity', 'priority', 'prompt', 'model', 'resources', 'ecosystem']) {
      expect(img[key]).toEqual(txt[key]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks IMAGE bridge: img2img variant selection + fail-close guard
//
// Plain `img2img` ("Image Variations") is SD-family-only and `img2img:edit` is
// EDIT_IMG_IDS-only (OpenAI/Qwen/Flux Kontext/…) in the generation graph.
// buildImageWorkflowInput must (a) route SD-family checkpoints to `img2img`, (b)
// route edit-capable checkpoints to `img2img:edit`, and (c) reject a checkpoint
// whose ecosystem supports NEITHER variant with BAD_REQUEST — deterministically,
// rather than let generationHub.parse silently auto-correct the ecosystem and
// return a mis-routed graph as success.
// ─────────────────────────────────────────────────────────────────────────────
describe('buildImageWorkflowInput img2img variant selection + ecosystem guard', () => {
  const baseBody = {
    kind: 'textToImage' as const,
    modelId: 7,
    modelVersionId: 99,
    params: { prompt: 'a cat', quantity: 1 },
    sourceImage: { url: 'https://image.civitai.com/abc/def.jpeg', width: 768, height: 1024 },
  };
  const resolved = (checkpointBaseModel: string) => ({
    baseModel: checkpointBaseModel,
    modelType: 'Checkpoint',
    checkpointVersionId: 99,
    checkpointBaseModel,
  });

  // The SD-family members configured for plain img2img (SD_FAMILY_IDS).
  it.each(['SDXL 1.0', 'SD 1.5', 'Pony', 'Illustrious', 'NoobAI'])(
    'builds img2img for SD-family checkpoint %s',
    (baseModel) => {
      const out = buildImageWorkflowInput(baseBody as never, resolved(baseModel));
      expect(out.workflow).toBe('img2img');
      expect(out.baseModel).toBe(baseModel);
      expect(out.images).toHaveLength(1);
    }
  );

  // Edit-capable checkpoints (EDIT_IMG_IDS): plain img2img is NOT available but
  // img2img:edit IS — the builder must route them to `img2img:edit` (NOT reject,
  // NOT silently SD1-correct) and still carry the source image.
  it.each(['Flux.1 Kontext', 'Qwen', 'OpenAI'])(
    'builds img2img:edit for edit-capable checkpoint %s',
    (baseModel) => {
      const out = buildImageWorkflowInput(baseBody as never, resolved(baseModel));
      expect(out.workflow).toBe('img2img:edit');
      expect(out.baseModel).toBe(baseModel);
      expect(out.images).toHaveLength(1);
      // aspectRatio is omitted for the edit variant (graph default applies).
      expect(out.aspectRatio).toBeUndefined();
    }
  );

  // Checkpoints whose base model supports NEITHER img2img variant: the builder
  // must throw BAD_REQUEST (not silently emit an auto-corrected graph). Flux.1 D
  // (Flux1) / Chroma are txt2img-only; SD 3.5 / SD 2.1 are in neither set.
  it.each(['Flux.1 D', 'SD 3.5', 'Chroma', 'SD 2.1'])(
    'rejects img2img for a no-img2img-variant checkpoint %s with BAD_REQUEST',
    (baseModel) => {
      let caught: unknown;
      try {
        buildImageWorkflowInput(baseBody as never, resolved(baseModel));
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TRPCError);
      expect(caught).toMatchObject({ code: 'BAD_REQUEST' });
      expect((caught as TRPCError).message).toMatch(/not supported/);
    }
  );

  it('still builds txt2img (no source image) for a non-SD-family checkpoint (guard is img2img-only)', () => {
    // The guard must not affect the txt2img path — a Flux block with no source
    // image is unchanged.
    const { sourceImage, ...txtBody } = baseBody;
    void sourceImage;
    const out = buildImageWorkflowInput(txtBody as never, resolved('Flux.1 D'));
    expect(out.workflow).toBe('txt2img');
    expect(out.baseModel).toBe('Flux.1 D');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Edit-only checkpoint version submitted with NO sourceImage
// ─────────────────────────────────────────────────────────────────────────────
//
// The bridge chooses its workflow purely from `sourceImage` presence, so naming
// an EDIT-ONLY checkpoint version and omitting `sourceImage` resolves to
// `txt2img`. What the graph does with that then depends on whether the
// ecosystem is `modelLocked`:
//
//   modelLocked (Qwen, MageFlow, most image ecosystems)
//     The `modelLocked` clamp in `checkpointDef`'s `correct` replaces the id with the
//     workflow's `defaultModelId` and returns SUCCESS. The caller is billed and
//     gets images from a checkpoint it never asked for, with nothing in the
//     response or the `block_workflows` read-model revealing the swap.
//   not modelLocked (Boogu, SDXL, Flux1, …)
//     The id survives, the mode discriminator routes to the edit subgraph, and
//     validation then FAILS on the missing image. A plain error, not a swap.
//
// So this guard is a correctness fix on the first group and an
// earlier/clearer error on the second. Both are covered below.
//
// The version lists are real config (qwen-graph / boogu-graph / mage-flow-graph
// `workflowVersions`), read through `workflow-capability`'s graph probe — no
// hardcoded id table lives in the guard.
describe('edit-only checkpoint version + no sourceImage', () => {
  // Qwen (modelLocked, txt2img default 2552908). Model 2268063 hosts BOTH:
  // 2558804 is "Image Edit 2511" (img2img:edit only), 2552908 is v2512 (txt2img
  // only). Same model, disjoint workflows.
  const QWEN_EDIT_V2511 = 2558804;
  const QWEN_TXT_V2512 = 2552908;
  // The INDEX-0 members of each list — the discriminator pair. Index-mapping
  // would send QWEN_EDIT_V2509 to QWEN_TXT_V2509; the clamp sends it to the
  // default, QWEN_TXT_V2512.
  const QWEN_EDIT_V2509 = 2133258;
  const QWEN_TXT_V2509 = 2110043;
  // Boogu: Edit / Edit Turbo are img2img:edit-only; Base / Turbo are
  // txt2img-only. NOT modelLocked — see the characterization test below.
  const BOOGU_EDIT = 3049824;
  const BOOGU_BASE = 3049541;
  // MageFlow (modelLocked, txt2img default 3172038): Standard(edit) vs
  // Standard(txt2img).
  const MAGEFLOW_EDIT_STANDARD = 3172043;
  const MAGEFLOW_TXT_STANDARD = 3172038;
  // MageFlow's INDEX-1 pair, the second discriminator: index-mapping would send
  // edit_turbo to txt2img_turbo (3172039); the clamp sends it to 3172038.
  const MAGEFLOW_EDIT_TURBO = 3172044;
  const MAGEFLOW_TXT_TURBO = 3172039;

  const body = (over: Record<string, unknown> = {}) => ({
    kind: 'textToImage' as const,
    modelId: 2268063,
    modelVersionId: QWEN_EDIT_V2511,
    params: { prompt: 'a cat', quantity: 1 },
    ...over,
  });
  const resolved = (checkpointVersionId: number, checkpointBaseModel = 'Qwen') => ({
    baseModel: checkpointBaseModel,
    modelType: 'Checkpoint',
    checkpointVersionId,
    checkpointBaseModel,
  });
  const sourceImage = {
    url: 'https://image.civitai.com/abc/def.jpeg',
    width: 1024,
    height: 1024,
  };

  function catchError(fn: () => unknown): unknown {
    try {
      fn();
    } catch (e) {
      return e;
    }
    return undefined;
  }

  // ── WHAT THE GUARD REJECTS ─────────────────────────────────────────────────
  //
  // Qwen and MageFlow are the SILENT-SWAP cases (`modelLocked`) — those are the
  // correctness fix. Boogu is NOT `modelLocked`: it already failed loudly with
  // "An image is required", so the guard only moves that error earlier and
  // makes it name the remedy. Rejecting all three uniformly is the point; the
  // difference is in what was happening before, not in what happens now.
  it.each([
    ['Qwen', QWEN_EDIT_V2511, 'Qwen'],
    ['Boogu', BOOGU_EDIT, 'Boogu'],
    ['MageFlow', MAGEFLOW_EDIT_STANDARD, 'MageFlow'],
  ])(
    'rejects an edit-only %s version submitted with no sourceImage',
    (_eco, versionId, baseModel) => {
      const caught = catchError(() =>
        buildImageWorkflowInput(
          body({ modelVersionId: versionId }) as never,
          resolved(versionId, baseModel)
        )
      );
      expect(caught).toBeInstanceOf(TRPCError);
      expect(caught).toMatchObject({ code: 'BAD_REQUEST' });
    }
  );

  it('names the actual fix in the error message', () => {
    const caught = catchError(() =>
      buildImageWorkflowInput(body() as never, resolved(QWEN_EDIT_V2511))
    ) as TRPCError;
    // Points at the offending version, the workflow it IS for, the sourceImage
    // remedy, AND the concrete txt2img version to use instead.
    expect(caught.message).toContain(String(QWEN_EDIT_V2511));
    expect(caught.message).toContain('img2img:edit');
    expect(caught.message).toContain('sourceImage');
    expect(caught.message).toContain(String(QWEN_TXT_V2512));
  });

  // NOTE: same-position is the GUARD's own suggestion policy (it reads the
  // graph's `buildVersionMappings` pairing to name a useful alternative in the
  // error). It is NOT what the graph does when it substitutes — that is the
  // default-clamp, pinned by the characterization tests at the bottom.
  it.each([
    [BOOGU_EDIT, 'Boogu', BOOGU_BASE],
    [MAGEFLOW_EDIT_STANDARD, 'MageFlow', MAGEFLOW_TXT_STANDARD],
  ])(
    'suggests the same-position txt2img sibling for version %s',
    (versionId, baseModel, expectedSuggestion) => {
      const caught = catchError(() =>
        buildImageWorkflowInput(
          body({ modelVersionId: versionId }) as never,
          resolved(versionId, baseModel)
        )
      ) as TRPCError;
      expect(caught.message).toContain(String(expectedSuggestion));
    }
  );

  it('guards the RESOLVED CHECKPOINT version, not body.modelVersionId (LoRA install)', () => {
    // A LoRA-bound install: the body names the LoRA, the resolver picked the
    // edit-only checkpoint. The guard must fire on the checkpoint.
    const caught = catchError(() =>
      buildImageWorkflowInput(body({ modelVersionId: 555001 }) as never, {
        baseModel: 'Qwen',
        modelType: 'LORA',
        checkpointVersionId: QWEN_EDIT_V2511,
        checkpointBaseModel: 'Qwen',
      })
    );
    expect(caught).toMatchObject({ code: 'BAD_REQUEST' });
  });

  // ── NO REGRESSION ──────────────────────────────────────────────────────────
  it('still accepts an edit-only version WITH a sourceImage (img2img:edit)', () => {
    const out = buildImageWorkflowInput(body({ sourceImage }) as never, resolved(QWEN_EDIT_V2511));
    expect(out.workflow).toBe('img2img:edit');
    expect(out.baseModel).toBe('Qwen');
    // The version the caller asked for is the one that anchors the graph.
    expect(out.model).toEqual({ id: QWEN_EDIT_V2511 });
  });

  it.each([
    [QWEN_TXT_V2512, 'Qwen'],
    [BOOGU_BASE, 'Boogu'],
    [MAGEFLOW_TXT_STANDARD, 'MageFlow'],
  ])('still accepts a txt2img-capable version %s with no sourceImage', (versionId, baseModel) => {
    const out = buildImageWorkflowInput(
      body({ modelVersionId: versionId }) as never,
      resolved(versionId, baseModel)
    );
    expect(out.workflow).toBe('txt2img');
    expect(out.model).toEqual({ id: versionId });
  });

  // An ecosystem whose txt2img and img2img:edit offer the SAME version list is
  // not workflow-scoped at all — both modes must keep working on one version.
  it.each([
    ['Flux.2 D', 2439067],
    ['OpenAI', 3311434],
  ])('keeps BOTH modes working for the dual-capable base model %s', (baseModel, versionId) => {
    const txt = buildImageWorkflowInput(
      body({ modelVersionId: versionId }) as never,
      resolved(versionId, baseModel)
    );
    expect(txt.workflow).toBe('txt2img');
    expect(txt.baseModel).toBe(baseModel);
    expect(txt.model).toEqual({ id: versionId });

    const edit = buildImageWorkflowInput(
      body({ modelVersionId: versionId, sourceImage }) as never,
      resolved(versionId, baseModel)
    );
    expect(edit.workflow).toBe('img2img:edit');
    expect(edit.baseModel).toBe(baseModel);
    expect(edit.model).toEqual({ id: versionId });
  });

  it('leaves an UNLISTED community checkpoint of a scoped ecosystem alone', () => {
    // Not in ANY of Qwen's workflow version lists → the graph would not have
    // substituted it, so the guard must not invent a rejection.
    const out = buildImageWorkflowInput(
      body({ modelVersionId: 987654321 }) as never,
      resolved(987654321)
    );
    expect(out.workflow).toBe('txt2img');
    expect(out.model).toEqual({ id: 987654321 });
  });

  it('leaves an ecosystem with no version scoping alone (SDXL)', () => {
    const out = buildImageWorkflowInput(
      body({ modelVersionId: 128078 }) as never,
      resolved(128078, 'SDXL 1.0')
    );
    expect(out.workflow).toBe('txt2img');
  });

  // ── REVERSE DIRECTION UNCHANGED ────────────────────────────────────────────
  it('leaves the pre-existing "neither img2img variant" rejection unchanged', () => {
    const caught = catchError(() =>
      buildImageWorkflowInput(body({ sourceImage }) as never, resolved(99, 'SD 3.5'))
    ) as TRPCError;
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught.message).toMatch(/img2img \(source image\) is not supported/);
  });

  // ── THE UNDERLYING PLATFORM BEHAVIOUR THIS DEFENDS AGAINST ─────────────────
  //
  // Characterization tests, run against the REAL graph: this is what used to
  // happen — and still happens to anything that reaches the graph with this
  // shape. If the graph ever starts rejecting instead of substituting, or
  // starts substituting by a DIFFERENT rule, these fail and tell us the guard's
  // premise changed.
  //
  // TWO different substitutions reach this shape, and which one answers depends
  // on the ecosystem — so each row names the rule it exercises:
  //
  //  • the `modelLocked` clamp in `checkpointDef`'s `correct`
  //    (`form-graph/generation/checkpoint.ts`) — an id outside the CURRENT
  //    workflow's visible list becomes that workflow's `defaultModelId`;
  //  • MageFlow's `workflow_version_remap` `correct`
  //    (`form-graph/generation/image/mage-flow.graph.ts`) — an id from a sibling
  //    workflow's list becomes its index-equivalent in the current one, which
  //    runs FIRST and so pre-empts the clamp.
  //
  // Both are silent, which is the premise the guard defends. Naming which one
  // answers is load-bearing, so the rows below are chosen so the two predict
  // DIFFERENT ids wherever they can.
  const graphCtx: GenerationCtx = {
    limits: { maxQuantity: 4, maxResources: 10, vidQuantity: 1 },
    user: { isMember: false, tier: 'free' },
    flags: {},
    selfHostedDisabledBaseModels: [],
    selfHostedMode: 'enabled',
    gateRules: [],
  };
  // The exact input the bridge used to emit for "edit version, no sourceImage".
  const parseGraph = (over: Record<string, unknown>) =>
    parseGenerationInput(
      {
        workflow: 'txt2img',
        resources: [],
        prompt: 'a cat',
        sampler: 'Euler',
        steps: 25,
        quantity: 1,
        priority: 'low',
        aspectRatio: { value: '1024:1024', width: 1024, height: 1024 },
        ...over,
      },
      graphCtx
    );
  const parsedModelId = (r: ReturnType<typeof parseGraph>) =>
    (r.data as { model?: { id?: number } } | undefined)?.model?.id;

  it.each([
    // label                           | eco        | input            | the OTHER rule's answer | actual
    // Qwen has no remap, so the clamp answers. Index 1 is the row where the two
    // would agree anyway — kept as the baseline.
    ['Qwen, clamp (rules agree)', 'Qwen', QWEN_EDIT_V2511, QWEN_TXT_V2512, QWEN_TXT_V2512],
    // ↓ Index 0 discriminates: a remap would give QWEN_TXT_V2509 (2110043), the
    //   clamp gives the workflow default QWEN_TXT_V2512 (2552908).
    ['Qwen, clamp (DISCRIMINATOR)', 'Qwen', QWEN_EDIT_V2509, QWEN_TXT_V2509, QWEN_TXT_V2512],
    // ↓ MageFlow discriminates the other way: its remap gives the index-equivalent
    //   txt2img_turbo (3172039), where the clamp alone would give the ecosystem
    //   default txt2img_standard (3172038).
    [
      'MageFlow, remap (DISCRIMINATOR)',
      'MageFlow',
      MAGEFLOW_EDIT_TURBO,
      MAGEFLOW_TXT_STANDARD,
      MAGEFLOW_TXT_TURBO,
    ],
  ])(
    'graph SILENTLY SUBSTITUTES, by the named rule (%s)',
    (_label, ecosystem, inputId, otherRuleAnswer, expected) => {
      const result = parseGraph({ ecosystem, model: { id: inputId } });
      expect(result.success).toBe(true);
      // Success — with a DIFFERENT checkpoint than the one that was asked for.
      expect(parsedModelId(result)).toBe(expected);
      // …and specifically NOT what the other rule would have produced. Without
      // this the baseline row would pass under either implementation.
      if (otherRuleAnswer !== expected) {
        expect(parsedModelId(result)).not.toBe(otherRuleAnswer);
      }
    }
  );

  // The wider class the guard does NOT close, pinned so #3520's scope is a
  // measured fact rather than a description. An id the ecosystem has never
  // heard of is substituted just the same on a `modelLocked` ecosystem — it is
  // NOT "left alone".
  it.each([
    ['Qwen', QWEN_TXT_V2512],
    ['MageFlow', MAGEFLOW_TXT_STANDARD],
  ])(
    'graph substitutes even an UNRECOGNIZED id on modelLocked %s (tracked in #3520)',
    (ecosystem, expectedDefault) => {
      const result = parseGraph({ ecosystem, model: { id: 987654321 } });
      expect(result.success).toBe(true);
      expect(parsedModelId(result)).toBe(expectedDefault);
    }
  );

  // The contrast case that proves the clamp — not the workflow routing — is
  // what does the substituting. Boogu ships the same per-workflow version
  // scoping but is NOT `modelLocked`, so an unrecognized id survives untouched
  // and an edit-only id fails loudly instead of being swapped.
  it('does NOT substitute on a NON-modelLocked ecosystem (Boogu)', () => {
    const unknown = parseGraph({ ecosystem: 'Boogu', model: { id: 987654321 } });
    expect(unknown.success).toBe(true);
    expect(parsedModelId(unknown)).toBe(987654321);

    // The edit-only version resolves to the edit subgraph and then trips on the
    // missing image — a plain error, never a silent swap. So for Boogu this
    // PR's guard is an earlier, better-worded error, not a correctness fix.
    const editOnly = parseGraph({ ecosystem: 'Boogu', model: { id: BOOGU_EDIT } });
    expect(editOnly.success).toBe(false);
  });

  // The reverse direction is the same substitution, and is deliberately NOT
  // rejected by this PR (see #3520 / the guard's SCOPE docblock).
  it('graph substitutes in the REVERSE direction too (txt2img-only version + images)', () => {
    const result = parseGraph({
      workflow: 'img2img:edit',
      ecosystem: 'Qwen',
      model: { id: QWEN_TXT_V2512 },
      images: [sourceImage],
    });
    expect(result.success).toBe(true);
    expect(parsedModelId(result)).toBe(QWEN_EDIT_V2511);
  });

  // ── The exported helper itself ─────────────────────────────────────────────
  it('assertCheckpointVersionSupportsWorkflow is direction-agnostic', () => {
    // The txt2img-only version offered on img2img:edit is equally wrong; the
    // helper reports it even though the bridge only calls it for txt2img today.
    const caught = catchError(() =>
      assertCheckpointVersionSupportsWorkflow({
        baseModel: 'Qwen',
        workflow: 'img2img:edit',
        checkpointVersionId: QWEN_TXT_V2512,
      })
    ) as TRPCError;
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught.message).toContain('txt2img');
    expect(caught.message).toContain(String(QWEN_EDIT_V2511));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks IMAGE bridge (Phase-2a): source-image URL bound (untrusted iframe)
// ─────────────────────────────────────────────────────────────────────────────
describe('blockWorkflowBodySchema sourceImage bound (SSRF / arbitrary-URL guard)', () => {
  const baseBody = {
    kind: 'textToImage' as const,
    modelId: 7,
    modelVersionId: 99,
    params: { prompt: 'a cat', quantity: 1 },
  };
  function parseWithSource(url: string) {
    return blockWorkflowBodySchema.safeParse({
      ...baseBody,
      sourceImage: { url, width: 768, height: 1024 },
    });
  }

  it('accepts a body with NO source image (byte-compatible txt2img path)', () => {
    const res = blockWorkflowBodySchema.safeParse(baseBody);
    expect(res.success).toBe(true);
  });

  it('accepts a Civitai-hosted https source image (orchestrator / CDN / apex)', () => {
    expect(parseWithSource('https://orchestration.civitai.com/v2/blobs/abc.jpeg').success).toBe(
      true
    );
    expect(parseWithSource('https://image.civitai.com/abc/def.jpeg').success).toBe(true);
    expect(parseWithSource('https://civitai.com/images/xyz.jpeg').success).toBe(true);
    expect(parseWithSource('https://image.civitai.red/abc/def.jpeg').success).toBe(true);
  });

  it('rejects an arbitrary/remote source-image URL', () => {
    expect(parseWithSource('https://evil.example/x.png').success).toBe(false);
    expect(parseWithSource('https://cdn.attacker.io/leak.png').success).toBe(false);
  });

  it('rejects a non-https URL (no http SSRF)', () => {
    expect(parseWithSource('http://image.civitai.com/abc.jpeg').success).toBe(false);
    expect(parseWithSource('ftp://image.civitai.com/abc.jpeg').success).toBe(false);
  });

  it('rejects a host-confusion URL that merely CONTAINS a civitai host as a substring', () => {
    // The bound is hostname-based, not substring — so this attacker origin is
    // rejected where a `.includes("image.civitai.com")` check would accept it.
    expect(parseWithSource('https://evil.example/?x=image.civitai.com').success).toBe(false);
    expect(parseWithSource('https://image.civitai.com.evil.example/x.png').success).toBe(false);
  });

  it('rejects out-of-bound source-image dimensions', () => {
    expect(
      blockWorkflowBodySchema.safeParse({
        ...baseBody,
        sourceImage: { url: 'https://image.civitai.com/a.jpeg', width: 99999, height: 1024 },
      }).success
    ).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// customComfy bridge (App Blocks customComfy bridge, v1) — INERT building blocks.
// ─────────────────────────────────────────────────────────────────────────────
describe('blockWorkflowBodySchema: customComfy member', () => {
  it('accepts a registered recipe with opaque params', () => {
    const r = blockWorkflowBodySchema.safeParse({
      kind: 'customComfy',
      recipe: REGISTERED_RECIPE_IDS[0],
      params: { prompt: 'an icy lake', engine: 'zimage-turbo' },
    });
    expect(r.success).toBe(true);
  });

  it('rejects an unregistered recipe id at the wire schema (fail-closed)', () => {
    const r = blockWorkflowBodySchema.safeParse({
      kind: 'customComfy',
      recipe: 'not-a-real-recipe',
      params: {},
    });
    expect(r.success).toBe(false);
  });

  it('rejects an extra top-level field (.strict())', () => {
    const r = blockWorkflowBodySchema.safeParse({
      kind: 'customComfy',
      recipe: REGISTERED_RECIPE_IDS[0],
      params: {},
      sneaky: 1,
    });
    expect(r.success).toBe(false);
  });

  it('still parses an existing textToImage body (union widened, not replaced)', () => {
    const r = blockWorkflowBodySchema.safeParse({
      kind: 'textToImage',
      modelId: 1,
      modelVersionId: 2,
      params: { prompt: 'hi' },
    });
    expect(r.success).toBe(true);
  });
});

describe('buildCustomComfyWorkflowInput (translator)', () => {
  const recipe = getRecipe('seamless-pano-360')!;

  it('applies the recipe param schema then runs its pure builder', () => {
    const input = buildCustomComfyWorkflowInput(recipe, {
      prompt: 'a lake',
      seed: 1,
      engine: 'zimage-turbo',
    });
    expect(input.trace).toBe('binary');
    expect(input.resources[0]).toContain(':civitai:2168935@2442439');
    expect(input.workflow['1'].class_type).toBe('UNETLoader');
    // seed threaded into the KSampler leaf
    expect(input.workflow['9'].inputs).toMatchObject({ seed: 1 });
  });

  it('throws (fail-closed) on an out-of-bounds param the coarse wire schema let through', () => {
    // `params: Record<string,unknown>` would accept these; the recipe schema rejects them.
    expect(() => buildCustomComfyWorkflowInput(recipe, { prompt: 'x'.repeat(2000) })).toThrow();
    expect(() => buildCustomComfyWorkflowInput(recipe, { prompt: 'x', engine: 'sdxl' })).toThrow();
    expect(() => buildCustomComfyWorkflowInput(recipe, { prompt: 'x', checkpoint: {} })).toThrow();
  });
});

describe('createBlockCustomComfyStep (step wrapper)', () => {
  const recipe = getRecipe('seamless-pano-360')!;

  it('wraps the input as a customComfy step and stamps the resolved per-engine timeout (HH:MM:SS)', () => {
    const input = buildCustomComfyWorkflowInput(recipe, { prompt: 'a lake', seed: 1 });
    // v1.1: the caller resolves the timeout from the params' budget and threads it.
    const { stepTimeoutSeconds } = recipe.budgetFor({ prompt: 'a lake', engine: 'zimage-turbo' });
    const step = createBlockCustomComfyStep(input, stepTimeoutSeconds);
    expect(step.$type).toBe('customComfy');
    expect(step.name).toBe(BLOCK_CUSTOM_COMFY_STEP_NAME);
    // zimage 90s ceiling → 00:01:30 (NOT the reference's loose 01:00:00).
    expect(step.timeout).toBe('00:01:30');
    expect(step.input).toBe(input);
  });
});

describe('snapshotFromWorkflow: customComfy blobs', () => {
  it('surfaces available blob urls from a customComfy step (output.blobs, not .images)', () => {
    const wf = fakeWorkflow({
      status: 'succeeded',
      steps: [
        {
          $type: 'customComfy',
          name: 'block-custom-comfy',
          status: 'succeeded',
          metadata: {},
          output: {
            blobs: [
              {
                id: 'p1',
                type: 'image',
                url: 'https://cdn/pano.png',
                available: true,
                nsfwLevel: 'pg',
              },
              { id: 'p2', type: 'image', url: 'https://pending/', available: false },
            ],
          },
        },
      ],
    });
    const snap = snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toEqual(['https://cdn/pano.png']);
  });
});

describe('projectAppWorkflow: customComfy blobs', () => {
  it('projects blobs to images (null width/height, nsfwLevel mapped from rating)', () => {
    const wf = fakeWorkflow({
      id: 'wf_cc',
      createdAt: '2026-07-17T00:00:00.000Z',
      status: 'succeeded',
      cost: { total: 47 },
      steps: [
        {
          $type: 'customComfy',
          name: 'block-custom-comfy',
          status: 'succeeded',
          metadata: {},
          output: {
            blobs: [
              {
                id: 'p1',
                type: 'image',
                url: 'https://cdn/pano.png',
                available: true,
                nsfwLevel: 'pg',
              },
              { id: 'p2', type: 'image', url: 'https://blocked/', available: false },
            ],
          },
        },
      ],
    });
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING)).toEqual({
      workflowId: 'wf_cc',
      status: 'succeeded',
      images: [{ url: 'https://cdn/pano.png', width: null, height: null, nsfwLevel: 1 }],
      cost: 47,
      createdAt: '2026-07-17T00:00:00.000Z',
      outputs: [{ url: 'https://cdn/pano.png', nsfwLevel: 'pg', kind: 'image' }],
    });
  });

  it('names the kind of an output only when the orchestrator declared image or video', () => {
    const blob = (id: string, type?: string) => ({
      id,
      ...(type ? { type } : {}),
      url: `https://cdn/${id}`,
      available: true,
      nsfwLevel: 'pg',
    });
    const wf = fakeWorkflow({
      status: 'succeeded',
      steps: [
        {
          $type: 'customComfy',
          name: 'block-custom-comfy',
          status: 'succeeded',
          metadata: {},
          output: { blobs: [blob('v.mp4', 'video'), blob('i.png', 'image'), blob('x.bin')] },
        },
      ],
    });
    const { outputs } = projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING);
    expect(outputs?.map((output) => ('kind' in output ? output.kind : undefined))).toEqual([
      'video',
      'image',
      undefined,
    ]);
  });

  it('names an untyped textToImage / imageGen output an image on the poll and the listing', () => {
    // A stored workflow from before the orchestrator sent `type`: url and nsfwLevel only.
    const untyped = (id: string) => ({
      id,
      url: `https://cdn/${id}.jpg`,
      available: true,
      nsfwLevel: 'pg',
    });
    for (const $type of ['textToImage', 'imageGen']) {
      const wf = fakeWorkflow({
        status: 'succeeded',
        steps: [
          {
            $type,
            name: 's1',
            status: 'succeeded',
            metadata: {},
            output: { images: [untyped('portrait')] },
          },
        ],
      });
      const expected = [{ url: 'https://cdn/portrait.jpg', nsfwLevel: 'pg', kind: 'image' }];
      expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).outputs).toEqual(expected);
      expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).outputs).toEqual(expected);
    }
  });

  it('carries numeric width/height from a customComfy blob, null otherwise', () => {
    const wf = fakeWorkflow({
      status: 'succeeded',
      steps: [
        {
          $type: 'customComfy',
          name: 'block-custom-comfy',
          status: 'succeeded',
          metadata: {},
          output: {
            blobs: [
              {
                id: 'p1',
                type: 'image',
                url: 'https://cdn/sized.png',
                available: true,
                nsfwLevel: 'pg',
                width: 2048,
                height: 1024,
              },
              {
                id: 'p2',
                type: 'image',
                url: 'https://cdn/unsized.png',
                available: true,
                nsfwLevel: 'pg',
                width: '2048',
              },
            ],
          },
        },
      ],
    });
    expect(
      projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images.map(({ url, width, height }) => ({
        url,
        width,
        height,
      }))
    ).toEqual([
      { url: 'https://cdn/sized.png', width: 2048, height: 1024 },
      { url: 'https://cdn/unsized.png', width: null, height: null },
    ]);
  });
});

// Fixtures carry ONLY blobs, as the orchestrator returns for a comfy step.
describe('comfy step blobs (output.blobs, not .images)', () => {
  const comfyWorkflow = () =>
    fakeWorkflow({
      id: 'wf_comfy',
      createdAt: '2026-11-07T00:00:00.000Z',
      status: 'succeeded',
      cost: { total: 12 },
      steps: [
        {
          $type: 'comfy',
          name: BLOCK_STEP_NAME,
          status: 'succeeded',
          metadata: {},
          output: {
            blobs: [
              {
                id: 'c1',
                type: 'image',
                url: 'https://cdn/comfy-1.jpeg',
                available: true,
                nsfwLevel: 'pg13',
              },
              {
                id: 'c2',
                type: 'image',
                url: 'https://cdn/comfy-2.jpeg',
                available: true,
                nsfwLevel: 'pg',
              },
            ],
          },
        },
      ],
    });

  it('snapshotFromWorkflow surfaces every available comfy blob url, in order', () => {
    expect(snapshotFromWorkflow(comfyWorkflow() as never, TEST_OUTPUT_CEILING).imageUrls).toEqual([
      'https://cdn/comfy-1.jpeg',
      'https://cdn/comfy-2.jpeg',
    ]);
  });

  it('projectAppWorkflow projects comfy blobs to images with the mapped nsfwLevel', () => {
    expect(projectAppWorkflow(comfyWorkflow() as never, TEST_OUTPUT_CEILING).images).toEqual([
      {
        url: 'https://cdn/comfy-1.jpeg',
        width: null,
        height: null,
        nsfwLevel: nsfwLevelFromContentRating('pg13'),
      },
      {
        url: 'https://cdn/comfy-2.jpeg',
        width: null,
        height: null,
        nsfwLevel: nsfwLevelFromContentRating('pg'),
      },
    ]);
  });

  it('excludes comfy blobs that are unavailable, blocked or url-less on BOTH read surfaces', () => {
    const wf = fakeWorkflow({
      id: 'wf_comfy_mixed',
      createdAt: '2026-11-07T00:00:00.000Z',
      status: 'succeeded',
      steps: [
        {
          $type: 'comfy',
          name: BLOCK_STEP_NAME,
          status: 'succeeded',
          metadata: {},
          output: {
            blobs: [
              {
                id: 'ok',
                type: 'image',
                url: 'https://cdn/ok.jpeg',
                available: true,
                nsfwLevel: 'pg',
              },
              { id: 'pending', type: 'image', url: 'https://cdn/pending.jpeg', available: false },
              {
                id: 'blocked',
                type: 'image',
                url: 'https://cdn/blocked.jpeg',
                available: false,
                blockedReason: 'moderation',
              },
              { id: 'nourl', type: 'image', url: null, available: true, nsfwLevel: 'pg' },
              { id: 'empty', type: 'image', url: '', available: true, nsfwLevel: 'pg' },
            ],
          },
        },
      ],
    });
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toEqual([
      'https://cdn/ok.jpeg',
    ]);
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images.map((i) => i.url)).toEqual([
      'https://cdn/ok.jpeg',
    ]);
  });

  it('yields nothing for a comfy step whose blobs are ALL unavailable', () => {
    const wf = fakeWorkflow({
      status: 'succeeded',
      steps: [
        {
          $type: 'comfy',
          name: BLOCK_STEP_NAME,
          status: 'succeeded',
          metadata: {},
          output: {
            blobs: [{ id: 'x', type: 'image', url: 'https://cdn/x.jpeg', available: false }],
          },
        },
      ],
    });
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toBeUndefined();
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images).toEqual([]);
  });

  // INVARIANT GUARD (not regression coverage): every natively extracted `$type`
  // has a declared output key, and no key exists for a non-native `$type`.
  it('NATIVE_STEP_OUTPUT_KEY covers exactly NATIVELY_EXTRACTED_STEP_TYPES', () => {
    expect(Object.keys(NATIVE_STEP_OUTPUT_KEY).sort()).toEqual(
      [...NATIVELY_EXTRACTED_STEP_TYPES].sort()
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 🔴 FIX 1 — REGISTERED STEP OUTPUT must be reachable on BOTH read surfaces.
//
// Both extractors used to `continue` on any `$type` outside
// `customComfy | textToImage | imageGen | comfy`, and `convertImage`'s output is
// `{ blob }` — SINGULAR, not `images` and not `blobs`. So they were blind to a
// registered step in TWO independent ways: the `$type` AND the key. The lived
// consequence: an app submits, is charged Buzz, polls to `succeeded`, and
// `snapshot.imageUrls` is absent on every poll while `queryAppWorkflows` returns
// `images: []`. It paid for a result it can never retrieve.
//
// These tests run over the REAL REGISTRY population, so a step registered
// tomorrow whose output is unreachable fails here — the property a fourth
// hardcoded `if ($type === 'convertImage')` branch could never have.
// ─────────────────────────────────────────────────────────────────────────────
describe('🔴 registered step output — surfaced on the snapshot AND the projection', () => {
  /**
   * Build a fake completed workflow carrying the registry entry's OWN canonical
   * completed-step object, which is itself copied from a real captured
   * orchestrator response. Nothing here re-describes the output shape — a test
   * that invented its own would only prove the test agrees with the test.
   */
  function workflowWithRegisteredStep(step: AnyBlockStep, variant: string) {
    return fakeWorkflow({
      id: 'wf_step',
      createdAt: '2026-08-02T00:00:00.000Z',
      status: 'succeeded',
      cost: { total: 1 },
      steps: [step.canonicalOutputFor(variant)],
    });
  }

  // 🔴 POSTURE-GATED, ON THE REGISTRY'S OWN PREDICATE — not on
  // `extractOutput != null`. Both loops below used to call `step.extractOutput`
  // for EVERY entry, which was silently fine only while every registered entry
  // produced media. The first `'textOutput'` entry made it a raw
  // `TypeError: step.extractOutput is not a function`, because a text entry has
  // no media extractor BY CONSTRUCTION (`TextOutputSurface.extractOutput?: never`
  // plus load-time clause 8-ii).
  //
  // 🔴 THE GATE MUST NOT MAKE THE TEXT HALF VACUOUS. Skipping text entries would
  // turn a population test into one that covers only the population it already
  // covered. So each loop asserts the MIRROR property for a text entry: it
  // contributes NOTHING to the media channel. That is the read-path half of the
  // anti-smuggling rule — `StepOutputMedia.url` is a bare string that reaches
  // `imageUrls` / `images[].url` without ever meeting
  // `attachModeratedStepTextOutputs`, so a text step appearing there at all
  // would be generated text published unscanned.
  //
  // Keyed on `postureProducesMedia` because that is what `snapshotFromWorkflow`
  // and `projectAppWorkflow` themselves key on — one rule, one predicate, and
  // the test cannot drift from the code by asking a different question.
  it('EVERY registered step surfaces its rated output on snapshotFromWorkflow.imageUrls, and holds an unrated one in position', () => {
    for (const [id, step] of listRegisteredSteps()) {
      for (const variant of step.variants) {
        const snap = snapshotFromWorkflow(
          workflowWithRegisteredStep(step, variant) as never,
          TEST_OUTPUT_CEILING
        );
        if (!postureProducesMedia(step.moderationPosture)) {
          expect(
            snap.imageUrls ?? [],
            `step '${id}' variant '${variant}': a TEXT-posture step reached the media channel, ` +
              'which does not pass through the output scan — that is unscanned generated text'
          ).toEqual([]);
          continue;
        }
        const media = step.extractOutput!(step.canonicalOutputFor(variant));
        expect(media.length, `step '${id}' produced no expected urls`).toBeGreaterThan(0);
        // With serving off nothing judges the blob later, so an output whose step carries no
        // rating yet (convert-image's captured sample) is held until one lands.
        const rated = media.filter((m) => m.nsfwLevel).map((m) => m.url);
        const unrated = media.length - rated.length;
        expect(
          snap.imageUrls ?? [],
          `step '${id}' variant '${variant}': the caller is CHARGED for this step and its ` +
            'rated result is absent from every poll'
        ).toEqual(rated);
        expect(
          (snap.outputs ?? []).filter((o) => 'pending' in o),
          `step '${id}' variant '${variant}': an unrated output must be held in position`
        ).toHaveLength(unrated);
      }
    }
  });

  it('EVERY registered step surfaces its rated output on projectAppWorkflow.images', () => {
    for (const [id, step] of listRegisteredSteps()) {
      for (const variant of step.variants) {
        const projected = projectAppWorkflow(
          workflowWithRegisteredStep(step, variant) as never,
          TEST_OUTPUT_CEILING
        );
        if (!postureProducesMedia(step.moderationPosture)) {
          expect(
            projected.images,
            `step '${id}' variant '${variant}': a TEXT-posture step reached the media channel, ` +
              'which does not pass through the output scan — that is unscanned generated text'
          ).toEqual([]);
          continue;
        }
        const expected = step.extractOutput!(step.canonicalOutputFor(variant)).filter(
          (m) => m.nsfwLevel
        );
        expect(
          projected.images.map((i) => i.url),
          `step '${id}' variant '${variant}': queryAppWorkflows returns images: [] for a ` +
            'generation the app paid for'
        ).toEqual(expected.map((m) => m.url));
        expect(projected.images.map((i) => [i.width, i.height])).toEqual(
          expected.map((m) => [m.width, m.height])
        );
      }
    }
  });

  // 🔴 A POSITIVE CONTROL ON THE GATE ITSELF. The two loops above now `continue`
  // on a text entry, and a gate that skips everything is indistinguishable from
  // a gate that works. This asserts the population actually contains BOTH
  // shapes, so neither branch above is vacuous — and it fails loudly if the last
  // entry of either kind is ever removed, rather than leaving a silently
  // one-sided test behind.
  it('the registered population contains BOTH a media entry and a text entry', () => {
    const shapes = listRegisteredSteps().map(([, s]) => postureProducesMedia(s.moderationPosture));
    expect(
      shapes.filter(Boolean).length,
      'no MEDIA entry — the media branch above is vacuous'
    ).toBeGreaterThan(0);
    expect(
      shapes.filter((m) => !m).length,
      'no TEXT entry — the text branch above is vacuous'
    ).toBeGreaterThan(0);
  });

  // The concrete shape, pinned literally rather than derived from the extractor
  // — so this fails if `convertImage`'s output key or availability rule changes.
  it('convert-image: the SINGULAR output.blob reaches both surfaces', () => {
    const wf = fakeWorkflow({
      id: 'wf_conv',
      createdAt: '2026-08-02T00:00:00.000Z',
      status: 'succeeded',
      cost: { total: 1 },
      steps: [
        {
          $type: 'convertImage',
          name: 'block-step',
          status: 'succeeded',
          metadata: {},
          output: {
            blob: {
              id: 'b1',
              url: 'https://orchestration/blobs/out.webp',
              available: true,
              width: 797,
              height: 1024,
              nsfwLevel: 'pg13',
            },
          },
        },
      ],
    });
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toEqual([
      'https://orchestration/blobs/out.webp',
    ]);
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images).toEqual([
      {
        url: 'https://orchestration/blobs/out.webp',
        width: 797,
        height: 1024,
        // Mapped through the SAME canonical helper the native branches use — the
        // registry hands over the raw rating string, never a bitflag.
        nsfwLevel: nsfwLevelFromContentRating('pg13'),
      },
    ]);
  });

  it('convert-image: a NOT-YET-AVAILABLE blob is dropped, not surfaced as a dead link', () => {
    // The real orchestrator returns `available: false` at submit time and flips
    // it to true when the blob lands (observed live 2026-08-02).
    const wf = fakeWorkflow({
      id: 'wf_conv_pending',
      createdAt: '2026-08-02T00:00:00.000Z',
      status: 'processing',
      steps: [
        {
          $type: 'convertImage',
          name: 'block-step',
          status: 'processing',
          metadata: {},
          output: {
            blob: { id: 'b1', url: 'https://orchestration/blobs/out.webp', available: false },
          },
        },
      ],
    });
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toBeUndefined();
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images).toEqual([]);
  });

  // 🔴 NO-REGRESSION. The registry branch is evaluated BEFORE the native `$type`
  // filter, so this pins that it cannot shadow the pre-existing kinds. The
  // structural guarantee is the load-time invariant forbidding a registered
  // entry from claiming a natively-extracted `$type`; this is the behavioural
  // half of the same claim.
  it('does NOT change extraction for the natively-handled $types', () => {
    for (const nativeType of NATIVELY_EXTRACTED_STEP_TYPES) {
      expect(getStepByOrchestratorType(nativeType)).toBeUndefined();
    }
    const wf = fakeWorkflow({
      id: 'wf_native',
      createdAt: '2026-08-02T00:00:00.000Z',
      status: 'succeeded',
      cost: { total: 5 },
      steps: [
        {
          $type: 'textToImage',
          name: 'txt2img',
          status: 'succeeded',
          metadata: {},
          output: {
            images: [
              {
                id: 'i1',
                url: 'https://cdn/a.png',
                available: true,
                width: 8,
                height: 9,
                nsfwLevel: 'pg',
              },
              { id: 'i2', url: 'https://cdn/b.png', available: false },
            ],
          },
        },
      ],
    });
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toEqual([
      'https://cdn/a.png',
    ]);
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images).toEqual([
      {
        url: 'https://cdn/a.png',
        width: 8,
        height: 9,
        nsfwLevel: nsfwLevelFromContentRating('pg'),
      },
    ]);
  });

  // An UNREGISTERED, non-native `$type` must still be skipped — the branch is
  // additive for registered steps only, not a wildcard that starts reading
  // arbitrary step outputs.
  //
  // 🔴 STILL TRUE AFTER THE PASS-THROUGH ARM LANDED, and that is not an accident:
  // the pass-through branch is gated on the SERVER-STAMPED `BLOCK_STEP_NAME`,
  // not on "the `$type` is unrecognised". A step this bridge did not submit —
  // note `name: 'x'` below — is still dropped exactly as before. The sibling
  // case beneath pins the other side of that gate.
  it('still skips an unregistered, non-native $type', () => {
    const wf = fakeWorkflow({
      id: 'wf_other',
      createdAt: '2026-08-02T00:00:00.000Z',
      status: 'succeeded',
      steps: [
        {
          $type: 'imageBackgroundRemoval',
          name: 'x',
          status: 'succeeded',
          metadata: {},
          output: {
            blob: { id: 'b', url: 'https://cdn/nope.png', available: true, nsfwLevel: 'pg' },
          },
        },
      ],
    });
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toBeUndefined();
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).stepOutputs).toBeUndefined();
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images).toEqual([]);
  });

  // The other side of that gate: the SAME `$type` and the SAME output, submitted
  // by this bridge's pass-through arm, IS extracted. Without this pair the name
  // gate would read as "unregistered types are dropped", which is now only half
  // the rule.
  it('extracts the same $type when the step carries BLOCK_STEP_NAME', () => {
    const wf = fakeWorkflow({
      id: 'wf_pt',
      createdAt: '2026-08-02T00:00:00.000Z',
      status: 'succeeded',
      steps: [
        {
          $type: 'imageBackgroundRemoval',
          name: BLOCK_STEP_NAME,
          status: 'succeeded',
          metadata: {},
          output: {
            blob: { id: 'b', url: 'https://cdn/nope.png', available: true, nsfwLevel: 'pg' },
          },
        },
      ],
    });
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).imageUrls).toEqual([
      'https://cdn/nope.png',
    ]);
    expect(projectAppWorkflow(wf as never, TEST_OUTPUT_CEILING).images).toEqual([
      { url: 'https://cdn/nope.png', width: null, height: null, nsfwLevel: 1 },
    ]);
    // The blob is lifted OUT of the forwarded output, never duplicated into it.
    expect(snapshotFromWorkflow(wf as never, TEST_OUTPUT_CEILING).stepOutputs).toEqual([
      { $type: 'imageBackgroundRemoval', output: {} },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Multi-image conditioning: sourceImages[] + PER-ECOSYSTEM cap
// ─────────────────────────────────────────────────────────────────────────────
//
// The graph layer has always accepted N reference images (`imagesDef({min,max})`);
// the block bridge could only express one. The cap is NOT a constant — it is
// declared per ecosystem in the graph files and the real spread is 1 / 3 / 4 /
// 5 / 7. These tests read the same real config the guard does, and pin the
// ecosystem-specific behaviour rather than a flat number.
describe('sourceImages[] — normalization + per-ecosystem cap', () => {
  const IMG = (n = 0) => ({
    url: `https://image.civitai.com/abc/${n}.jpeg`,
    width: 1024,
    height: 1024,
  });
  const body = (over: Record<string, unknown> = {}) => ({
    kind: 'textToImage' as const,
    modelId: 7,
    modelVersionId: 99,
    params: { prompt: 'edit the cat', quantity: 1 },
    ...over,
  });
  const resolved = (checkpointBaseModel: string) => ({
    baseModel: checkpointBaseModel,
    modelType: 'Checkpoint',
    checkpointVersionId: 99,
    checkpointBaseModel,
  });
  const images = (n: number) => Array.from({ length: n }, (_, i) => IMG(i));
  function catchError(fn: () => unknown): unknown {
    try {
      fn();
    } catch (e) {
      return e;
    }
    return undefined;
  }

  // ── normalization ──────────────────────────────────────────────────────────
  it('normalizes the deprecated singular sourceImage to a 1-element array', () => {
    expect(normalizeBlockSourceImages(body({ sourceImage: IMG(1) }) as never)).toEqual([IMG(1)]);
  });

  it('passes an array through unchanged', () => {
    expect(normalizeBlockSourceImages(body({ sourceImages: images(3) }) as never)).toEqual(
      images(3)
    );
  });

  it('returns an empty array when the body carries neither (txt2img)', () => {
    expect(normalizeBlockSourceImages(body() as never)).toEqual([]);
  });

  // ── the emitted graph input ────────────────────────────────────────────────
  it('emits EVERY array element into the graph images[] (order preserved)', () => {
    const out = buildImageWorkflowInput(
      body({ sourceImages: images(3) }) as never,
      resolved('Qwen')
    );
    expect(out.workflow).toBe('img2img:edit');
    expect(out.images).toEqual([
      { url: 'https://image.civitai.com/abc/0.jpeg', width: 1024, height: 1024 },
      { url: 'https://image.civitai.com/abc/1.jpeg', width: 1024, height: 1024 },
      { url: 'https://image.civitai.com/abc/2.jpeg', width: 1024, height: 1024 },
    ]);
  });

  it('produces an IDENTICAL graph input for the singular alias and a 1-element array', () => {
    const singular = buildImageWorkflowInput(
      body({ sourceImage: IMG(0) }) as never,
      resolved('Qwen')
    );
    const array = buildImageWorkflowInput(
      body({ sourceImages: [IMG(0)] }) as never,
      resolved('Qwen')
    );
    expect(array).toEqual(singular);
  });

  it('routes an array on an SD-family checkpoint to plain img2img', () => {
    const out = buildImageWorkflowInput(
      body({ sourceImages: [IMG(0)] }) as never,
      resolved('SDXL 1.0')
    );
    expect(out.workflow).toBe('img2img');
    expect(out.images).toHaveLength(1);
  });

  // ── PER-ECOSYSTEM CAP ──────────────────────────────────────────────────────
  // Caps read from each ecosystem's own imagesDef config. A flat constant would
  // over-allow Boogu (1) and under-allow Flux.2 (7).
  it.each([
    ['Qwen', 'Qwen', 3],
    ['Flux.2 D', 'Flux2', 7],
    ['Boogu', 'Boogu', 1],
    ['OpenAI', 'OpenAI', 7],
    ['SDXL 1.0', 'SDXL', 1],
    ['HiDream-O1', 'HiDream-O1', 4],
  ])('accepts exactly the cap for %s (%s = %i)', (baseModel, _ecoKey, cap) => {
    const out = buildImageWorkflowInput(
      body({ sourceImages: images(cap) }) as never,
      resolved(baseModel)
    );
    expect(out.images).toHaveLength(cap);
  });

  it.each([
    ['Qwen', 4, 3],
    ['Flux.2 D', 8, 7],
    ['Boogu', 2, 1],
    ['SDXL 1.0', 2, 1],
  ])('REJECTS over-cap for %s (%i sent, cap %i)', (baseModel, count, cap) => {
    const caught = catchError(() =>
      buildImageWorkflowInput(body({ sourceImages: images(count) }) as never, resolved(baseModel))
    ) as TRPCError;
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught).toMatchObject({ code: 'BAD_REQUEST' });
    // The error names the limit AND the base model, not a generic "too many".
    expect(caught.message).toContain(String(cap));
    expect(caught.message).toContain(String(count));
    expect(caught.message).toMatch(/base model/);
  });

  // The cap really is per-ecosystem: the SAME count is accepted on one and
  // rejected on another. A flat constant cannot satisfy both of these.
  it('accepts 3 images on Qwen but rejects 3 on Boogu (cap is per-ecosystem)', () => {
    expect(
      buildImageWorkflowInput(body({ sourceImages: images(3) }) as never, resolved('Qwen')).images
    ).toHaveLength(3);
    expect(
      catchError(() =>
        buildImageWorkflowInput(body({ sourceImages: images(3) }) as never, resolved('Boogu'))
      )
    ).toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('accepts 7 images on Flux.2 but rejects 7 on Qwen', () => {
    expect(
      buildImageWorkflowInput(body({ sourceImages: images(7) }) as never, resolved('Flux.2 D'))
        .images
    ).toHaveLength(7);
    expect(
      catchError(() =>
        buildImageWorkflowInput(body({ sourceImages: images(7) }) as never, resolved('Qwen'))
      )
    ).toMatchObject({ code: 'BAD_REQUEST' });
  });

  // ── the over-cap behaviour we are preventing ───────────────────────────────
  it('documents that the graph SILENTLY TRUNCATES an over-cap images array', () => {
    // imagesDef's input transform does `arr.slice(0, effectiveMax)`. Without
    // the guard, an over-cap block body would be billed for a generation
    // conditioned on fewer images than it sent, with nothing saying so.
    const externalCtx: GenerationCtx = {
      limits: { maxQuantity: 4, maxResources: 10, vidQuantity: 1 },
      user: { isMember: false, tier: 'free' },
      flags: {},
      selfHostedDisabledBaseModels: [],
      selfHostedMode: 'enabled',
      gateRules: [],
    };
    const result = parseGenerationInput(
      {
        workflow: 'img2img:edit',
        ecosystem: 'Qwen',
        model: { id: 2558804 },
        resources: [],
        prompt: 'edit the cat',
        sampler: 'Euler',
        steps: 25,
        quantity: 1,
        priority: 'low',
        images: images(6),
      },
      externalCtx
    );
    expect(result.success).toBe(true);
    // 6 sent, 3 kept — silently.
    expect((result.data as { images: unknown[] }).images).toHaveLength(3);
  });

  // ── fail-closed when the cap cannot be determined ──────────────────────────
  //
  // Unreachable through buildImageWorkflowInput today — the ecosystem/variant
  // guard rejects a checkpoint whose ecosystem doesn't support the variant
  // before we get here, and the population test below proves every supported
  // pair HAS a readable cap. Exercised directly so the branch is not shipped
  // untested: if the two guards ever drift apart, this must reject rather than
  // hand the graph an images[] it has no node for.
  it('REJECTS fail-closed when the (ecosystem, workflow) pair has no images node', () => {
    // Flux1 is txt2img-only — no img2img node, so no derivable limit.
    const caught = catchError(() =>
      assertSourceImageCount({ baseModel: 'Flux.1 D', workflow: 'img2img', count: 1 })
    ) as TRPCError;
    expect(caught).toBeInstanceOf(TRPCError);
    expect(caught).toMatchObject({ code: 'BAD_REQUEST' });
    expect(caught.message).toMatch(/does not accept source images/);
  });

  it('REJECTS fail-closed for a pair the graph would re-route (unknown ecosystem)', () => {
    expect(
      catchError(() =>
        assertSourceImageCount({ baseModel: 'NotABaseModel', workflow: 'img2img:edit', count: 1 })
      )
    ).toMatchObject({ code: 'BAD_REQUEST' });
  });

  // ── every edit-capable ecosystem has a READABLE cap ────────────────────────
  //
  // Audit the POPULATION, not a handful: enumerate every ecosystem the real
  // config marks as supporting an img2img variant and assert the bridge can
  // read a cap for it. If a new ecosystem ships whose limit is not derivable,
  // this fails instead of that ecosystem silently falling into the fail-closed
  // "does not accept source images" branch.
  it('derives a cap for EVERY base model supporting an img2img variant', () => {
    const missing: string[] = [];
    let checked = 0;
    for (const workflow of ['img2img', 'img2img:edit'] as const) {
      for (const { key } of allBaseModels) {
        if (!isWorkflowAvailableFor(workflow, key)) continue;
        checked += 1;
        const limit = getImagesLimit(key, workflow);
        if (!limit || !(limit.max >= 1) || !(limit.min >= 0)) {
          missing.push(`${key}/${workflow}`);
        }
      }
    }
    expect(missing).toEqual([]);
    // Guard the guard: if the enumeration ever silently matches nothing, an
    // empty `missing` would look like a pass.
    expect(checked).toBeGreaterThan(15);
  });
});

describe('resolveBlockPollWaitSeconds', () => {
  /**
   * The clamp that decides how long `blocks.pollWorkflow` asks the orchestrator
   * to hold a read open. Pure, so it is tested directly rather than through the
   * router — the router test proves it is WIRED, this one proves it is RIGHT.
   */
  it('returns undefined (no hold) for an absent / zero / negative / non-finite value', () => {
    // `undefined` and not `0`, so the caller omits the query entirely and the
    // request stays byte-identical to the pre-long-poll one.
    for (const input of [undefined, 0, -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveBlockPollWaitSeconds(input), `input=${String(input)}`).toBeUndefined();
    }
  });

  it('passes a value inside the bound through unchanged', () => {
    expect(resolveBlockPollWaitSeconds(1)).toBe(1);
    expect(resolveBlockPollWaitSeconds(7)).toBe(7);
    expect(resolveBlockPollWaitSeconds(MAX_BLOCK_POLL_WAIT_SECONDS)).toBe(
      MAX_BLOCK_POLL_WAIT_SECONDS
    );
  });

  it('CLAMPS anything above the bound instead of rejecting it', () => {
    // A block asking for more than we allow is not an error — failing the poll
    // would break a generation over a tuning value.
    expect(resolveBlockPollWaitSeconds(MAX_BLOCK_POLL_WAIT_SECONDS + 1)).toBe(
      MAX_BLOCK_POLL_WAIT_SECONDS
    );
    expect(resolveBlockPollWaitSeconds(3600)).toBe(MAX_BLOCK_POLL_WAIT_SECONDS);
  });

  it('FLOORS a fractional value, so 0.9 reads as no hold rather than a hold', () => {
    expect(resolveBlockPollWaitSeconds(0.9)).toBeUndefined();
    expect(resolveBlockPollWaitSeconds(2.5)).toBe(2);
    expect(resolveBlockPollWaitSeconds(2.9)).toBe(2);
  });

  it('never holds longer than the bound for any finite number a block can send', () => {
    expect(resolveBlockPollWaitSeconds(90)).toBe(MAX_BLOCK_POLL_WAIT_SECONDS);
    expect(resolveBlockPollWaitSeconds(Number.MAX_VALUE)).toBe(MAX_BLOCK_POLL_WAIT_SECONDS);
    expect(resolveBlockPollWaitSeconds(-3)).toBeUndefined();
    expect(resolveBlockPollWaitSeconds(-Number.MAX_VALUE)).toBeUndefined();
  });
  it('🔴 stays strictly BELOW the shared getWorkflow abort backstop (20s)', () => {
    // ORCHESTRATOR_GET_TIMEOUT_MS in ~/server/services/orchestrator/workflows is
    // applied unconditionally to every single-workflow read. A bound at or above
    // it makes every long poll die as a TimeoutError → 503, i.e. the feature
    // would look like an orchestrator outage. Deliberately hard-coded here
    // rather than imported: this test's job is to fail if EITHER number moves.
    expect(MAX_BLOCK_POLL_WAIT_SECONDS).toBeLessThan(20);
    // …and to leave real slack for connect + response, not just one second.
    expect(20 - MAX_BLOCK_POLL_WAIT_SECONDS).toBeGreaterThanOrEqual(5);
  });
});

describe('blockPollWaitSecondsInput', () => {
  it.each([2.5, 90, -3, 0, Number.MAX_VALUE])('passes the number %s through untouched', (value) => {
    expect(blockPollWaitSecondsInput.parse(value)).toBe(value);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['a numeric string', '7'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an object', { value: 7 }],
  ])('turns %s into no hold instead of rejecting', (_label, value) => {
    expect(blockPollWaitSecondsInput.safeParse(value)).toEqual({ success: true, data: undefined });
  });
});

/**
 * `snapshotFromWorkflow`'s `additionalCostBuzz` — the App Blocks author fee's
 * half of the viewer-facing price disclosure.
 *
 * 🔴 THIS SUITE EXISTS BECAUSE THE GUARDS IT DESCRIBES WERE UNTESTED WHILE A
 * PRODUCTION COMMENT CLAIMED THEM. The comment at the implementation says a
 * negative addition would "make the block show LESS than it will be charged —
 * the one direction this whole change exists to remove", and that a non-finite
 * one must not propagate. Neither was pinned: mutating `additional > 0` to
 * `additional !== 0`, and deleting the `Number.isFinite` check, each left the
 * entire 586-test battery green. A comment is a claim; these are the assertions
 * behind it.
 */
describe('snapshotFromWorkflow — additionalCostBuzz', () => {
  it('ADDS a positive addend to the reported total', () => {
    const snap = snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {
      additionalCostBuzz: 7,
    });
    expect(snap.cost).toEqual({ total: 49, authorFee: 7 });
  });

  it('🔴 ITEMISES the addend as `cost.authorFee`, and `total - authorFee` is the pre-fee cost', () => {
    // The fixture's total is 42. Two addends, so a hardcoded literal is red on one.
    const a = snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {
      additionalCostBuzz: 37,
    });
    expect(a.cost).toEqual({ total: 79, authorFee: 37 });
    expect(a.cost!.total - a.cost!.authorFee!).toBe(42);

    const b = snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {
      additionalCostBuzz: 113,
    });
    expect(b.cost).toEqual({ total: 155, authorFee: 113 });
    expect(b.cost!.total - b.cost!.authorFee!).toBe(42);
  });

  it('🔴 reports `authorFee: 0` when a fee was quoted and none applies — NOT absent', () => {
    // `0` = no fee on this request; absent = this total is not itemised.
    const snap = snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {
      additionalCostBuzz: 0,
    });
    expect(snap.cost).toEqual({ total: 42, authorFee: 0 });
    expect(Object.keys(snap.cost!)).toEqual(['total', 'authorFee']);
  });

  it('🔴 OMITS `authorFee` when the caller priced no fee — every submit and poll', () => {
    // Keys, not `toEqual`, which cannot tell an `undefined` value from absence.
    for (const extra of [undefined, {}, { modelSubstitutions: [] }]) {
      const snap = snapshotFromWorkflow(
        fakeWorkflow() as never,
        TEST_OUTPUT_CEILING,
        extra as never
      );
      expect(Object.keys(snap.cost!)).toEqual(['total']);
    }
  });

  it('is a no-op when omitted — every existing caller is byte-identical', () => {
    expect(snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING).cost).toEqual({
      total: 42,
    });
    expect(snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {}).cost).toEqual({
      total: 42,
    });
  });

  it('🔴 IGNORES a NEGATIVE addend — it may never shrink the shown price', () => {
    // The mutation this kills: `additional > 0` → `additional !== 0`, which would
    // report 32 against a 42 debit. Showing less than the viewer is charged is
    // precisely the defect the disclosure exists to remove, so the arithmetic
    // must be one-directional rather than merely "additive".
    // A rejected addend itemises as 0: `authorFee` is what was added.
    expect(
      snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {
        additionalCostBuzz: -10,
      }).cost
    ).toEqual({ total: 42, authorFee: 0 });
  });

  it('🔴 IGNORES a non-finite or fractional addend rather than propagating it', () => {
    // `42 + NaN` is `NaN`, which would travel to the block as a cost and render
    // as a price.
    //
    // ⚠️ ONLY THE `Infinity` CASE KILLS THE `Number.isFinite` DELETION, AND THE
    // COMMENT USED TO CLAIM BOTH DID. `NaN > 0` is already `false`, so the
    // `additional > 0` leg rejects NaN whether or not `isFinite` is present — the
    // NaN input is a second witness to the outcome, not a second mutation killed.
    // Kept because the two failure modes read differently to whoever is here next,
    // and labelled so it is not counted twice.
    //
    // 🔴 `2.5` IS THE CASE THAT KILLS THE `isInteger`→`isFinite` WEAKENING, AND IT
    // IS THE ONLY ONE THAT CAN. Buzz is whole; the parameter's type is `number`
    // and says nothing about it. A fractional addend is finite, positive, and
    // would put `44.5` on the wire as a price — so it passes every other leg of
    // the guard and is invisible to the two inputs above.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 2.5]) {
      expect(
        snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {
          additionalCostBuzz: bad,
        }).cost,
        `addend ${bad} reached the reported total`
      ).toEqual({ total: 42, authorFee: 0 });
    }
  });

  it('🔴 does NOT invent a cost when the orchestrator reported none', () => {
    // Reporting a bare fee as if it were the price is worse than reporting
    // nothing: `cost` is omitted entirely when the workflow carries no total, and
    // a block reading an absent cost falls back to its own handling.
    const snap = snapshotFromWorkflow(
      fakeWorkflow({ cost: undefined }) as never,
      TEST_OUTPUT_CEILING,
      {
        additionalCostBuzz: 9,
      }
    );
    expect(snap.cost).toBeUndefined();
  });

  it('composes with modelSubstitutions rather than replacing them', () => {
    // Both live on the same `extra` bag; a mutant that read one and dropped the
    // other would be invisible to either field's own test.
    const snap = snapshotFromWorkflow(fakeWorkflow() as never, TEST_OUTPUT_CEILING, {
      additionalCostBuzz: 3,
      modelSubstitutions: [{ requested: 1, served: 2 }] as never,
    });
    expect(snap.cost).toEqual({ total: 45, authorFee: 3 });
    expect(snap.modelSubstitutions).toHaveLength(1);
  });
});

/**
 * Queue position, ETA and progress on the snapshot (per step and the top-level `eta`).
 *
 * Every fixture value is pairwise distinct — 7 ahead, distinct timestamps, rates that are
 * neither 0 nor 1 nor each other — so a mapper that copied the wrong field, swapped start and
 * complete, or returned a constant cannot pass. Expectations are literals, never derived from
 * the implementation.
 *
 * Encoding: a field with nothing to report is OMITTED rather than sent as `null` (this file's
 * convention, so a snapshot with nothing new is byte-identical to before). The contract types
 * are `?: T | null`, so absent and null mean the same thing to a block.
 */
describe('snapshotFromWorkflow — queue position, ETA and progress', () => {
  const T_START = '2026-11-14T10:00:07Z';
  const T_DONE = '2026-11-14T10:01:13Z';
  const T_STARTED = '2026-11-14T10:00:21Z';
  const T_COMPLETED = '2026-11-14T10:00:58Z';

  /** A workflow whose steps are all recorded `kind:'workflow'` members, so each gets a `steps[]` entry. */
  function wf(status: string, steps: Array<Record<string, unknown>>, recorded = true) {
    return {
      id: 'wf_eta',
      status,
      createdAt: '2026-11-14T09:59:00Z',
      ...(recorded
        ? {
            metadata: {
              [WORKFLOW_METADATA_BLOCK_STEPS_KEY]: steps.map((s) => ({ name: s.name as string })),
            },
          }
        : {}),
      steps,
    } as never;
  }
  const QUEUE = {
    support: 'available',
    precedingJobs: 7,
    estimatedStartAt: T_START,
    estimatedCompleteAt: T_DONE,
  };
  const processing = (over: Record<string, unknown> = {}) => ({
    $type: 'imageGen',
    name: 'gen',
    status: 'processing',
    startedAt: T_STARTED,
    estimatedProgressRate: 0.42,
    ...over,
  });

  it('(a) a queued image step reports the queue, no progress, and an ETA from the queue', () => {
    const snap = snapshotFromWorkflow(
      wf('scheduled', [
        { $type: 'imageGen', name: 'gen', status: 'scheduled', queuePosition: QUEUE },
      ]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.steps).toEqual([
      {
        name: 'gen',
        $type: 'imageGen',
        status: 'pending',
        queue: {
          precedingJobs: 7,
          estimatedStartAt: T_START,
          estimatedCompleteAt: T_DONE,
          support: 'available',
        },
      },
    ]);
    expect(snap.eta).toEqual({
      stepName: 'gen',
      queuedAhead: 7,
      startsAt: T_START,
      completesAt: T_DONE,
      progress: null,
      support: 'available',
    });
  });

  it('(b) a processing image step reports its progress, no queue, and an ETA with no times', () => {
    const snap = snapshotFromWorkflow(wf('processing', [processing()]), TEST_OUTPUT_CEILING);
    expect(snap.steps).toEqual([
      {
        name: 'gen',
        $type: 'imageGen',
        status: 'processing',
        progress: 0.42,
        startedAt: T_STARTED,
      },
    ]);
    expect(snap.eta).toEqual({
      stepName: 'gen',
      queuedAhead: null,
      startsAt: null,
      completesAt: null,
      progress: 0.42,
      support: null,
    });
  });

  // 🔴 A training step's rate is PER EPOCH: it resets to 0 at every epoch, so as a whole-step
  // fraction it would run 0→1 many times over one run.
  it('(c) a training step reports no progress, though the orchestrator sends a rate', () => {
    const snap = snapshotFromWorkflow(
      wf('processing', [
        processing({ $type: 'training', name: 'train', estimatedProgressRate: 0.9 }),
      ]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.steps).toEqual([
      { name: 'train', $type: 'training', status: 'processing', startedAt: T_STARTED },
    ]);
    expect(snap.eta).toEqual({
      stepName: 'train',
      queuedAhead: null,
      startsAt: null,
      completesAt: null,
      progress: null,
      support: null,
    });
  });

  // Every image/video generation type on the allowlist reports progress, and the multi-phase or
  // unproven ones do not. Spelled as literals so dropping one entry from the list is caught.
  it.each(['imageGen', 'textToImage', 'videoGen'])('%s reports whole-step progress', ($type) => {
    const snap = snapshotFromWorkflow(
      wf('processing', [processing({ $type })]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.eta?.progress).toBe(0.42);
    expect(snap.steps?.[0].progress).toBe(0.42);
  });
  it.each(['training', 'imageResourceTraining', 'comfy', 'customComfy', 'imageUpscaler'])(
    '%s reports no progress',
    ($type) => {
      const snap = snapshotFromWorkflow(
        wf('processing', [processing({ $type })]),
        TEST_OUTPUT_CEILING
      );
      expect(snap.eta?.progress).toBeNull();
      expect(snap.steps?.[0].progress).toBeUndefined();
    }
  );

  it.each([
    [1.7, 1],
    [-0.2, 0],
    [0, 0],
    [1, 1],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    ['0.5', null],
    [null, null],
  ])('(d) a rate of %s reports progress %s', (rate, expected) => {
    const snap = snapshotFromWorkflow(
      wf('processing', [processing({ estimatedProgressRate: rate })]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.eta?.progress).toBe(expected);
    expect(snap.steps?.[0].progress ?? null).toBe(expected);
  });

  it.each([
    [-1, null],
    [2.5, null],
    ['7', null],
    [Number.NaN, null],
    [null, null],
    [0, 0],
    [12, 12],
  ])('(d) precedingJobs %s reports queuedAhead %s', (precedingJobs, expected) => {
    const snap = snapshotFromWorkflow(
      wf('scheduled', [
        {
          $type: 'imageGen',
          name: 'gen',
          status: 'scheduled',
          queuePosition: { ...QUEUE, precedingJobs },
        },
      ]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.eta?.queuedAhead).toBe(expected);
    expect(snap.steps?.[0].queue?.precedingJobs).toBe(expected);
    // The rest of the queue still reaches the block when only the count is unusable.
    expect(snap.eta?.startsAt).toBe(T_START);
  });

  it('(d) a non-string timestamp is reported as null, not passed through', () => {
    const snap = snapshotFromWorkflow(
      wf('scheduled', [
        {
          $type: 'imageGen',
          name: 'gen',
          status: 'scheduled',
          queuePosition: { ...QUEUE, estimatedStartAt: 1731578407000, estimatedCompleteAt: {} },
        },
      ]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.eta).toEqual({
      stepName: 'gen',
      queuedAhead: 7,
      startsAt: null,
      completesAt: null,
      progress: null,
      support: 'available',
    });
  });

  it('(e) step 1 succeeded and step 2 queued: the ETA names step 2', () => {
    const snap = snapshotFromWorkflow(
      wf('processing', [
        {
          $type: 'imageGen',
          name: 'gen',
          status: 'succeeded',
          startedAt: T_STARTED,
          completedAt: T_COMPLETED,
        },
        {
          $type: 'imageUpscaler',
          name: '$1',
          status: 'scheduled',
          queuePosition: { ...QUEUE, precedingJobs: 3 },
        },
      ]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.steps).toEqual([
      {
        name: 'gen',
        $type: 'imageGen',
        status: 'succeeded',
        startedAt: T_STARTED,
        completedAt: T_COMPLETED,
      },
      {
        name: '$1',
        $type: 'imageUpscaler',
        status: 'pending',
        queue: {
          precedingJobs: 3,
          estimatedStartAt: T_START,
          estimatedCompleteAt: T_DONE,
          support: 'available',
        },
      },
    ]);
    expect(snap.eta).toEqual({
      stepName: '$1',
      queuedAhead: 3,
      startsAt: T_START,
      completesAt: T_DONE,
      progress: null,
      support: 'available',
    });
  });

  // Selection order: a step with a queue wins over an EARLIER processing step (QueueItem's rule).
  it('(e) a queued step is chosen over an earlier processing one', () => {
    const snap = snapshotFromWorkflow(
      wf('processing', [
        processing({ name: 'first' }),
        { $type: 'videoGen', name: 'second', status: 'scheduled', queuePosition: QUEUE },
      ]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.eta?.stepName).toBe('second');
  });

  // With no queue anywhere, the FIRST processing step is chosen, not the last.
  it('(e) with no queue, the first processing step is chosen', () => {
    const snap = snapshotFromWorkflow(
      wf('processing', [
        processing({ name: 'first', estimatedProgressRate: 0.61 }),
        processing({ name: 'second', estimatedProgressRate: 0.13 }),
      ]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.eta?.stepName).toBe('first');
    expect(snap.eta?.progress).toBe(0.61);
  });

  it('(e) a finished step carrying a stale rate reports no progress and is not the ETA', () => {
    const snap = snapshotFromWorkflow(
      wf('processing', [
        processing({ name: 'done', status: 'succeeded', estimatedProgressRate: 0.8 }),
        processing({ name: 'now', estimatedProgressRate: 0.3 }),
      ]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.steps?.map((s) => s.progress)).toEqual([undefined, 0.3]);
    expect(snap.eta?.stepName).toBe('now');
  });

  it.each(['succeeded', 'failed', 'expired', 'canceled'])(
    '(f) a %s workflow reports no ETA and no progress on any step',
    (status) => {
      const snap = snapshotFromWorkflow(
        wf(status, [
          processing({ name: 'gen', estimatedProgressRate: 0.55 }),
          { $type: 'videoGen', name: 'clip', status: 'scheduled', queuePosition: QUEUE },
        ]),
        TEST_OUTPUT_CEILING
      );
      expect(snap.eta ?? null).toBeNull();
      expect(snap.steps?.map((s) => s.progress ?? null)).toEqual([null, null]);
      expect(snap.steps?.map((s) => s.queue ?? null)).toEqual([null, null]);
    }
  );

  it('(g) an older orchestrator response without these fields reports none of them', () => {
    const snap = snapshotFromWorkflow(
      wf('processing', [{ $type: 'imageGen', name: 'gen', status: 'processing' }]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.steps).toEqual([{ name: 'gen', $type: 'imageGen', status: 'processing' }]);
    expect(snap.eta).toEqual({
      stepName: 'gen',
      queuedAhead: null,
      startsAt: null,
      completesAt: null,
      progress: null,
      support: null,
    });
  });

  it('(g) an explicitly null queuePosition, or one that is not an object, is no queue', () => {
    for (const queuePosition of [null, 'available', 7]) {
      const snap = snapshotFromWorkflow(
        wf('scheduled', [{ $type: 'imageGen', name: 'gen', status: 'scheduled', queuePosition }]),
        TEST_OUTPUT_CEILING
      );
      expect(snap.steps?.[0].queue).toBeUndefined();
      // Nothing queued and nothing processing: no ETA.
      expect(snap.eta ?? null).toBeNull();
    }
  });

  it('(h) an unknown step $type reports no progress', () => {
    const snap = snapshotFromWorkflow(
      wf('processing', [processing({ $type: 'someFutureStep', estimatedProgressRate: 0.5 })]),
      TEST_OUTPUT_CEILING
    );
    expect(snap.steps?.[0].progress).toBeUndefined();
    expect(snap.eta?.progress).toBeNull();
    expect(snap.eta?.stepName).toBe('gen');
  });

  // Single-step kinds (image, video, …) record no `steps[]` members, and they are most of what
  // blocks submit — so the ETA is read off the orchestrator's steps, not off `steps[]`.
  it('a workflow with no recorded steps still reports an ETA, without adding `steps`', () => {
    const snap = snapshotFromWorkflow(
      wf(
        'scheduled',
        [{ $type: 'imageGen', name: BLOCK_STEP_NAME, status: 'scheduled', queuePosition: QUEUE }],
        false
      ),
      TEST_OUTPUT_CEILING
    );
    expect(snap.steps).toBeUndefined();
    expect(snap.eta).toEqual({
      stepName: BLOCK_STEP_NAME,
      queuedAhead: 7,
      startsAt: T_START,
      completesAt: T_DONE,
      progress: null,
      support: 'available',
    });
  });
});

/**
 * WHOLE-SNAPSHOT contract fixtures for the SDK's own contract test: these two objects are
 * what the SDK repo copies, so they are asserted whole here (`toStrictEqual`, so an extra
 * key or an explicit `undefined` fails too) rather than field by field.
 */
describe('snapshotFromWorkflow — queue/ETA/progress contract fixtures', () => {
  const recorded = (names: string[]) => ({
    [WORKFLOW_METADATA_BLOCK_STEPS_KEY]: names.map((name) => ({ name })),
  });

  it('queued', () => {
    const snap = snapshotFromWorkflow(
      {
        id: 'wf_contract_queued',
        status: 'scheduled',
        createdAt: '2026-11-14T12:00:00Z',
        cost: { total: 24 },
        metadata: recorded(['gen']),
        steps: [
          {
            $type: 'imageGen',
            name: 'gen',
            status: 'scheduled',
            queuePosition: {
              support: 'available',
              precedingJobs: 7,
              estimatedStartAt: '2026-11-14T12:00:07Z',
              estimatedCompleteAt: '2026-11-14T12:01:13Z',
            },
          },
        ],
      } as never,
      TEST_OUTPUT_CEILING
    );
    expect(snap).toStrictEqual({
      workflowId: 'wf_contract_queued',
      status: 'pending',
      cost: { total: 24 },
      steps: [
        {
          name: 'gen',
          $type: 'imageGen',
          status: 'pending',
          queue: {
            precedingJobs: 7,
            estimatedStartAt: '2026-11-14T12:00:07Z',
            estimatedCompleteAt: '2026-11-14T12:01:13Z',
            support: 'available',
          },
        },
      ],
      eta: {
        stepName: 'gen',
        queuedAhead: 7,
        startsAt: '2026-11-14T12:00:07Z',
        completesAt: '2026-11-14T12:01:13Z',
        progress: null,
        support: 'available',
      },
    });
  });

  it('processing', () => {
    const snap = snapshotFromWorkflow(
      {
        id: 'wf_contract_processing',
        status: 'processing',
        createdAt: '2026-11-14T12:00:00Z',
        cost: { total: 31 },
        metadata: recorded(['clip']),
        steps: [
          {
            $type: 'videoGen',
            name: 'clip',
            status: 'processing',
            startedAt: '2026-11-14T12:00:21Z',
            estimatedProgressRate: 0.42,
          },
        ],
      } as never,
      TEST_OUTPUT_CEILING
    );
    expect(snap).toStrictEqual({
      workflowId: 'wf_contract_processing',
      status: 'processing',
      cost: { total: 31 },
      steps: [
        {
          name: 'clip',
          $type: 'videoGen',
          status: 'processing',
          progress: 0.42,
          startedAt: '2026-11-14T12:00:21Z',
        },
      ],
      eta: {
        stepName: 'clip',
        queuedAhead: null,
        startsAt: null,
        completesAt: null,
        progress: 0.42,
        support: null,
      },
    });
  });
});
