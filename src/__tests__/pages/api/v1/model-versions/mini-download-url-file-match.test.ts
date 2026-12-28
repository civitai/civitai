import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as FliptClient from '~/server/flipt/client';
import { redisMock } from '~/__tests__/mocks/redis.mock';

/**
 * Regression coverage for `GET /api/v1/model-versions/mini/[id]`.
 *
 * The endpoint used to make TWO INDEPENDENT file selections for one response:
 *
 *   1. the metadata fields (`size`, `fileType`, `fileName`, `hashes`) were read
 *      off the file this handler picked (`getPrimaryFile` over the version's
 *      files, with hardcoded default preferences), and
 *   2. `downloadUrl` was emitted as a BARE `/api/download/models/[modelVersionId]`
 *      with no query string — `createModelFileDownloadUrl`'s `primary` flag only
 *      SUPPRESSES the other selectors, and `QS.stringify` has no `primary` key,
 *      so no `primary=true` was ever on the url. A bare url names no file, so
 *      the download route resolves one independently: it re-runs
 *      `getPrimaryFile` itself, over a DIFFERENT population (visibility-filtered)
 *      and with DIFFERENT preferences (the requesting user's `filePreferences`
 *      merged in).
 *
 * On a multi-file version those two picks diverge, and the response then
 * advertises file A's SHA256/size/name next to a URL that serves file B. Any
 * consumer that verifies the hash fails, permanently.
 *
 * The contract pinned here: the URL names the file whose metadata was returned,
 * and the BRANCH (epoch artifact vs civitai file) — which fixes the AIR — does
 * not vary with the caller's preferences.
 */

// As in production: civitai.red is a blue alias and the red primary.
vi.hoisted(() => {
  process.env.SERVER_DOMAIN_BLUE = 'civitai.com';
  process.env.SERVER_DOMAIN_BLUE_ALIASES = 'civitai.red';
  process.env.SERVER_DOMAIN_RED = 'civitai.red';
});

const {
  mockQueryRaw,
  mockResolveCanGenerateForVersions,
  mockGetShouldChargeForResources,
  mockGetFeaturedModels,
  mockIsFlipt,
  mockRefreshBlobs,
  mockGetOrchestratorToken,
  currentUser,
  serviceToken,
} = vi.hoisted(() => ({
  mockGetOrchestratorToken: vi.fn(),
  mockIsFlipt: vi.fn(),
  mockRefreshBlobs: vi.fn(),
  mockQueryRaw: vi.fn(),
  mockResolveCanGenerateForVersions: vi.fn(),
  mockGetShouldChargeForResources: vi.fn(),
  mockGetFeaturedModels: vi.fn(),
  currentUser: { value: undefined as undefined | Record<string, unknown> },
  serviceToken: { value: false },
}));

vi.mock('~/server/db/client', () => ({
  dbWrite: { $queryRaw: mockQueryRaw },
  // The served-name read: no model here has a face of its own.
  dbRead: {
    $queryRaw: mockQueryRaw,
    model: { findMany: async () => [] },
    modelVersion: { findMany: async () => [] },
  },
}));

vi.mock('~/server/services/generation/generation.service', () => ({
  getGateRuleState: vi.fn(async () => ({ known: true, value: [] })),
  getGateSubjects: vi.fn(async () => new Map()),
  gatedVersionIds: vi.fn(() => new Set()),
  resolveCanGenerateForVersions: mockResolveCanGenerateForVersions,
  getShouldChargeForResources: mockGetShouldChargeForResources,
}));

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: mockIsFlipt,
}));

vi.mock('~/server/services/orchestrator/refreshBlobs', () => ({
  refreshBlobsService: mockRefreshBlobs,
}));
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({
  getOrchestratorToken: mockGetOrchestratorToken,
}));
vi.mock('~/server/auth/orchestrator-service-token', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  matchesOrchestratorServiceToken: () => serviceToken.value,
}));

vi.mock('~/server/services/model.service', () => ({
  getFeaturedModels: mockGetFeaturedModels,
}));

// MixedAuthEndpoint resolves the (optional) session and passes it as the 3rd
// argument. Swap it for a pass-through that injects whatever `currentUser`
// holds, so the owner/moderator branches are reachable from a test.
vi.mock('~/server/utils/endpoint-helpers', () => ({
  MixedAuthEndpoint:
    (handler: (req: NextApiRequest, res: NextApiResponse, user: unknown) => unknown) =>
    (req: NextApiRequest, res: NextApiResponse) =>
      handler(req, res, currentUser.value),
}));

import { Air } from '@civitai/orchestration-client';
import handler from '~/pages/api/v1/model-versions/mini/[id]';
import { createModelFileDownloadUrl } from '~/server/common/model-helpers';
import { getPrimaryFile } from '~/server/utils/model-helpers';
import { getDownloadFilename } from '~/server/services/file.service';
import { sanitizeOverrideName } from '~/utils/model-file-naming';
import { modelVersionToAir } from '~/server/utils/resource-air';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

const VERSION_ID = 555;
const OWNER_ID = 4242;
const OTHER_USER_ID = 9001;

/**
 * Files that the selection paths genuinely disagree about.
 *
 * - SAFETENSOR wins `getPrimaryFile` among the PUBLIC files under the default
 *   preferences (format SafeTensor +100, fp16 +1; its `size: full` costs -10).
 * - GGUF wins it under a user whose `filePreferences.format` is `GGUF`.
 * - PRIVATE_MODEL is a perfect match for the defaults (SafeTensor + pruned +
 *   fp16) and therefore OUT-SCORES SAFETENSOR. That is deliberate: it makes the
 *   visibility filter load-bearing on the primary path, so a mutant that runs
 *   `getPrimaryFile` over the UNFILTERED population changes the answer.
 *
 * All three divergences are asserted directly below so this fixture cannot
 * silently stop being discriminating.
 */
const SAFETENSOR = {
  id: 101,
  type: 'Model',
  visibility: 'Public',
  url: 'https://example.invalid/a.safetensors',
  metadata: { format: 'SafeTensor', size: 'full', fp: 'fp16' } as const,
  sizeKB: 2_097_152,
  name: 'model-fp16.safetensors',
  hashes: { SHA256: 'A'.repeat(64) },
};
const GGUF = {
  id: 202,
  type: 'Model',
  visibility: 'Public',
  url: 'https://example.invalid/b.gguf',
  metadata: { format: 'GGUF', quantType: 'Q4_K_M' } as const,
  sizeKB: 1_048_576,
  name: 'model-Q4_K_M.gguf',
  hashes: { SHA256: 'B'.repeat(64) },
};
const PRIVATE_MODEL = {
  id: 303,
  type: 'Model',
  visibility: 'Private',
  url: 'https://example.invalid/c.safetensors',
  metadata: { format: 'SafeTensor', size: 'pruned', fp: 'fp16' } as const,
  sizeKB: 4_194_304,
  name: 'private-pruned.safetensors',
  hashes: { SHA256: 'C'.repeat(64) },
};

/**
 * A PUBLIC file whose `ModelFile.type` maps through `fileTypeUrnMap`
 * ('Diffusion Model' -> `diffusionmodel`), unlike every other fixture here
 * (type 'Model', which falls through to the MODEL-type-derived `checkpoint`).
 *
 * That difference is what makes the AIR's `fileType` argument observable. It is
 * scored to LOSE to PRIVATE_MODEL and to be indistinguishable from SAFETENSOR
 * on preferences, so on `[PRIVATE_MODEL, PUBLIC_DIFFUSION]` the two selections
 * genuinely disagree: `requestedFile` (ungated) is PRIVATE_MODEL while
 * `targetFile` (gated) is this file — the exact state a
 * `targetFile.type` -> `requestedFile?.type` mutant would misread.
 */
const PUBLIC_DIFFUSION = {
  id: 606,
  type: 'Diffusion Model',
  visibility: 'Public',
  url: 'https://example.invalid/e.safetensors',
  metadata: { format: 'SafeTensor', size: 'full', fp: 'fp16' } as const,
  sizeKB: 3_145_728,
  name: 'diffusion-fp16.safetensors',
  hashes: { SHA256: 'F'.repeat(64) },
};

/**
 * A training-results file on a Private version. Its `downloadUrl` comes from the
 * orchestrator (`epoch.model_url`), NOT from
 * `/api/download/models/[modelVersionId]` — so the visibility gate that exists
 * to keep the download route from 404ing a non-Public `fileId` must not apply
 * to it. Such a file is non-Public by construction, so gating it would 404 an
 * epoch url that previously worked for every non-owner caller.
 */
const EARLIER_EPOCH_URL =
  'https://orchestration.civitai.com/v2/consumer/jobs/job-abc-123/assets/epoch-000009.safetensors';
const EPOCH_URL =
  'https://orchestration.civitai.com/v2/consumer/jobs/job-abc-123/assets/epoch-000010.safetensors';
const TRAINING_FILE = {
  id: 404,
  type: 'Model',
  visibility: 'Private',
  url: 'https://example.invalid/d.safetensors',
  metadata: {
    format: 'SafeTensor' as const,
    // Two epochs, so "the LAST epoch is the one served" is an observable
    // property rather than a tautology on a single-element array.
    trainingResults: {
      epochs: [
        { epoch_number: 9, model_url: EARLIER_EPOCH_URL },
        { epoch_number: 10, model_url: EPOCH_URL },
      ],
    },
  },
  sizeKB: 131_072,
  name: 'epoch-000010.safetensors',
  hashes: { SHA256: 'D'.repeat(64) },
};

/**
 * The same shape, but Public and on a Public version. The epoch branch is
 * `Private && trainingResults` — carrying training results is NOT on its own a
 * reason to hand back an orchestrator url, so this file must go down the
 * download-route path like any other.
 */
const PUBLIC_TRAINING_FILE = {
  ...TRAINING_FILE,
  id: 505,
  visibility: 'Public',
  name: 'public-epoch-000010.safetensors',
  hashes: { SHA256: 'E'.repeat(64) },
};

const versionRow = {
  id: VERSION_ID,
  versionName: 'v1',
  availability: 'Public',
  publishedAt: new Date('2024-01-01T00:00:00Z'),
  modelId: 77,
  modelName: 'Test Model',
  nsfwLevel: 1,
  baseModel: 'SD 1.5',
  status: 'Published',
  modelStatus: 'Published',
  modelMode: null as string | null,
  modelAvailability: 'Public',
  poi: false,
  type: 'Checkpoint',
  requireAuth: false,
  checkPermission: false,
  covered: true,
  isPromoted: false,
  generationAlias: null,
  minor: false,
  sfwOnly: false,
  usageControl: 'Download',
  modelUserId: OWNER_ID,
  licensingFee: null,
  licensingFeeType: null,
  licensingFeeSettlementCurrency: null,
  licensingFeeMarkup: null,
  isLicensingRoot: false,
  licensingSourceVersionId: null,
  sourceLicensingFeeRecipientUserId: null,
  sourceModelType: null,
  sourceBaseModel: null,
  sourceLicensingFee: null,
  sourceLicensingFeeType: null,
  sourceLicensingFeeSettlementCurrency: null,
  sourceLicensingFeeMarkup: null,
  versionFlags: 0,
  userFlags: 0,
};

type Body = {
  air: string;
  defaultFileId: number | null;
  size: number;
  fileType: string;
  fileName: string;
  hashes: Record<string, string>;
  downloadUrls: string[];
  isPromoted?: boolean;
  evictable?: boolean;
  precision?: string | null;
  upscalerArchitecture?: string | null;
};

async function run(
  files: object[],
  query: Record<string, string> = {},
  versionOverrides: Partial<typeof versionRow> = {},
  host = 'civitai.com'
) {
  // Call 1 = the version row, call 2 = the version's ModelFile rows.
  // Deep-clone so a handler that mutates the rows it was handed cannot leak that
  // mutation into the next test through a shared module-level fixture. A real
  // request re-reads the rows from Postgres every time, so an in-place mutation
  // there is invisible in prod and would only ever show up as cross-test
  // contamination here. (The epoch selection used to end in `epochs?.pop()`,
  // which did exactly that; it is now a non-mutating last-element read. The
  // clone stays as the guard against the class, not that one instance.)
  mockQueryRaw
    .mockResolvedValueOnce([{ ...versionRow, ...versionOverrides }])
    .mockResolvedValueOnce(structuredClone(files));

  const req = {
    method: 'GET',
    query: { id: String(VERSION_ID), ...query },
    headers: { host },
  } as unknown as NextApiRequest;

  const json = vi.fn().mockReturnThis();
  const res = {
    status: vi.fn().mockReturnThis(),
    json,
    setHeader: vi.fn().mockReturnThis(),
  } as unknown as NextApiResponse;

  await handler(req, res);
  return {
    res,
    status: (res.status as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as number,
    body: json.mock.calls.at(-1)?.[0] as Body,
  };
}

/** The `fileId` query param on the single emitted download url, if any. */
function urlFileId(body: Body): string | null {
  return new URL(body.downloadUrls[0]).searchParams.get('fileId');
}

/**
 * The arguments of the LAST `Air.stringify` call.
 *
 * `src/__tests__/setup.ts` globally stubs `Air.stringify = vi.fn(() => '')`, so
 * `stringifyAIR` returns `''` in every unit suite and `body.air` carries no
 * information — asserting on it can only ever compare `'' === ''`. The stub's
 * ARGUMENTS are fully observable though, and they are precisely what the handler
 * derives from its own state (which branch it took, which file it settled on),
 * so that is the assertable surface. Do NOT "fix" this by unstubbing the module:
 * the stub is global and shared by every unit suite.
 */
function lastAirArgs() {
  return vi.mocked(Air.stringify).mock.calls.at(-1)?.[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  currentUser.value = undefined;
  serviceToken.value = false;
  mockQueryRaw.mockReset();
  mockResolveCanGenerateForVersions.mockResolvedValue(
    new Map([[VERSION_ID, { canGenerate: true }]])
  );
  mockGetShouldChargeForResources.mockResolvedValue({ 77: false });
  mockGetFeaturedModels.mockResolvedValue([]);
  // Off, as in production until the ramp: every other test here pins the flag-off response.
  mockIsFlipt.mockResolvedValue(false);
});

describe('createModelFileDownloadUrl', () => {
  it('emits ?fileId= and suppresses the type/format/size/fp/quantType selectors', () => {
    const url = createModelFileDownloadUrl({
      versionId: VERSION_ID,
      fileId: SAFETENSOR.id,
      type: 'Model',
      meta: { format: 'SafeTensor', size: 'pruned', fp: 'fp16', quantType: 'Q4_K_M' },
    });
    const params = new URL(url, 'https://civitai.com').searchParams;
    expect(params.get('fileId')).toBe(String(SAFETENSOR.id));
    // `primary` is deliberately NOT in this list: `QS.stringify` is never handed
    // a `primary` key, so asserting its absence guards a string that cannot
    // exist and passes under every mutation. The falsifiable statement is that
    // `fileId` is the ONLY param — assert that instead.
    for (const k of ['type', 'format', 'size', 'fp', 'quantType'])
      expect(params.get(k), `${k} must not be emitted alongside fileId`).toBeNull();
    expect([...params.keys()]).toEqual(['fileId']);
  });
});

const GGUF_PREFERENCES = {
  format: 'GGUF' as const,
  size: 'pruned' as const,
  fp: 'fp16' as const,
  quantType: 'Q4_K_M' as const,
  imageFormat: 'optimized' as const,
};

describe('the fixture is discriminating', () => {
  it('the two selection paths really do pick different files from it', () => {
    // What the mini endpoint picks under the defaults.
    expect(getPrimaryFile([SAFETENSOR, GGUF])?.id).toBe(SAFETENSOR.id);
    // What a user whose filePreferences say GGUF should get — the merge the
    // download route performs on every request, and (after this change) the
    // mini endpoint too.
    expect(getPrimaryFile([SAFETENSOR, GGUF], { metadata: GGUF_PREFERENCES })?.id).toBe(GGUF.id);
  });

  it('the non-public file OUT-SCORES the public one, so filtering changes the answer', () => {
    // If this ever stops holding, every "non-public file is not advertised"
    // assertion below passes vacuously: the public file would win regardless of
    // whether the population was filtered.
    expect(getPrimaryFile([PRIVATE_MODEL, SAFETENSOR, GGUF])?.id).toBe(PRIVATE_MODEL.id);
    expect(getPrimaryFile([SAFETENSOR, GGUF])?.id).toBe(SAFETENSOR.id);
  });

  it('the diffusion-model fixture also loses to the private file, and maps to a different AIR type', () => {
    // Makes `[PRIVATE_MODEL, PUBLIC_DIFFUSION]` a population on which the
    // ungated and gated selections disagree...
    expect(getPrimaryFile([PRIVATE_MODEL, PUBLIC_DIFFUSION])?.id).toBe(PRIVATE_MODEL.id);
    expect(getPrimaryFile([PUBLIC_DIFFUSION])?.id).toBe(PUBLIC_DIFFUSION.id);
    // ...and on which `ModelFile.type` is what tells them apart.
    expect(PUBLIC_DIFFUSION.type).not.toBe(PRIVATE_MODEL.type);
  });
});

describe('GET /api/v1/model-versions/mini/[id] — url names the advertised file', () => {
  it('REGRESSION: downloadUrl carries the fileId of the file whose hashes/size were returned', async () => {
    const { status, body } = await run([SAFETENSOR, GGUF]);
    expect(status).toBe(200);

    // Positive control: the response really did describe a specific file.
    expect(body.hashes.SHA256).toBe(SAFETENSOR.hashes.SHA256);
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(body.size).toBe(SAFETENSOR.sizeKB);

    expect(
      urlFileId(body),
      'downloadUrl does not name the file whose hash/size/name this response advertised, so the ' +
        'download route re-picks and can serve a different file than the one described'
    ).toBe(String(SAFETENSOR.id));

    // The pre-fix url was a BARE `/api/download/models/<versionId>` with no
    // query string at all — `createModelFileDownloadUrl`'s `primary` flag only
    // suppresses the other selectors, and `QS.stringify` never emits a `primary`
    // key. So asserting the absence of `primary=true` guarded a string that
    // never existed. Assert the shape the url must actually have instead.
    expect(body.downloadUrls[0]).toMatch(
      new RegExp(`/api/download/models/${VERSION_ID}\\?fileId=${SAFETENSOR.id}$`)
    );
  });

  it('row order does not change the answer — the url still names the returned file', async () => {
    // `getPrimaryFile` has no tiebreak and neither query has an ORDER BY, so the
    // reversed population is a legitimate second observation, not a duplicate.
    const { body } = await run([GGUF, SAFETENSOR]);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
    expect(body.fileName).toBe(SAFETENSOR.name);
  });

  it('an explicit modelFileId is honoured and matches the url', async () => {
    const { body } = await run([SAFETENSOR, GGUF], { modelFileId: String(GGUF.id) });
    expect(body.fileName).toBe(GGUF.name);
    expect(urlFileId(body)).toBe(String(GGUF.id));
  });
});

describe('GET /api/v1/model-versions/mini/[id] — isPromoted', () => {
  it.each([true, false])('reports the version row’s isPromoted (%s)', async (isPromoted) => {
    const { status, body } = await run([SAFETENSOR], {}, { isPromoted });
    expect(status).toBe(200);
    expect(body.isPromoted).toBe(isPromoted);
  });
});

describe('GET /api/v1/model-versions/mini/[id] — precision', () => {
  it.each<[string, unknown, string | null]>([
    ['the stored summary', { version: 1, precision: 'bf16' }, 'bf16'],
    ['no stored summary', null, null],
    ['a file the fill could not read', { version: 1, error: 'unsupported format' }, null],
    [
      'a file waiting to be read again',
      { version: 1, error: 'not read yet', retryable: true, attempts: 0, retryAt: '2026-12-01' },
      null,
    ],
    ['a summary stored under another version', { version: 2, precision: 'bf16' }, null],
  ])('reports the precision from %s', async (_case, tensorSummary, expected) => {
    const { status, body } = await run([{ ...SAFETENSOR, tensorSummary }]);
    expect(status).toBe(200);
    expect(body.precision).toBe(expected);
  });

  it('reports the upscaler architecture the stored summary names, and none without one', async () => {
    const upscaler = { version: 1, precision: 'fp32', upscalerArchitecture: 'ESRGAN' };
    const named = await run([{ ...SAFETENSOR, tensorSummary: upscaler }]);
    expect(named.body.upscalerArchitecture).toBe('ESRGAN');

    const unnamed = await run([
      { ...SAFETENSOR, tensorSummary: { version: 1, precision: 'bf16' } },
    ]);
    expect(unnamed.body.upscalerArchitecture).toBeNull();
  });

  it('reports none for an epoch download, whose bytes the summary does not describe', async () => {
    const summary = { version: 1, precision: 'bf16', upscalerArchitecture: 'ESRGAN' };
    const { status, body } = await run(
      [{ ...TRAINING_FILE, tensorSummary: summary }],
      {},
      { availability: 'Private' }
    );
    expect(status).toBe(200);
    expect(body.downloadUrls[0]).toContain('/jobs/');
    expect(body.precision).toBeNull();
    expect(body.upscalerArchitecture).toBeNull();
  });

  it('serves a pickle summary only while upscaler-pickle-architecture is on', async () => {
    const pickle = {
      version: 1,
      format: 'PickleTensor',
      precision: 'fp32',
      upscalerArchitecture: 'HAT',
    };
    const off = await run([{ ...SAFETENSOR, tensorSummary: pickle }]);
    expect(off.body.upscalerArchitecture).toBeNull();
    expect(off.body.precision).toBeNull();

    mockIsFlipt.mockImplementation(async (flag: string) => flag === 'upscaler-pickle-architecture');
    const on = await run([{ ...SAFETENSOR, tensorSummary: pickle }]);
    expect(on.body.upscalerArchitecture).toBe('HAT');
    expect(on.body.precision).toBe('fp32');
  });
});

describe('GET /api/v1/model-versions/mini/[id] — non-public files', () => {
  /**
   * The mini query does not filter `visibility`, so a non-Public file could be
   * selected and its hash/name/size advertised. Pinning `fileId` on the url
   * makes the download route's fileId branch enforce
   * `visibility = Public` for a non-owner/non-mod — a 404 — so the endpoint must
   * not advertise such a file to those callers in the first place. The rule
   * mirrors the download route's exactly: owner/moderator see everything.
   */
  it('an anonymous caller never gets a non-public file advertised', async () => {
    const { body } = await run([PRIVATE_MODEL, SAFETENSOR, GGUF]);
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
  });

  it('an anonymous caller asking for a non-public file by id gets 404, not its hashes', async () => {
    const { status, body } = await run([PRIVATE_MODEL, SAFETENSOR], {
      modelFileId: String(PRIVATE_MODEL.id),
    });
    expect(status).toBe(404);
    expect(body).not.toHaveProperty('hashes');
  });

  it('the owner still sees their own non-public file, and the url names it', async () => {
    currentUser.value = { id: OWNER_ID };
    const { body } = await run([PRIVATE_MODEL, SAFETENSOR], {
      modelFileId: String(PRIVATE_MODEL.id),
    });
    expect(body.fileName).toBe(PRIVATE_MODEL.name);
    expect(urlFileId(body)).toBe(String(PRIVATE_MODEL.id));
  });

  it('a moderator still sees a non-public file', async () => {
    currentUser.value = { id: 1, isModerator: true };
    const { body } = await run([PRIVATE_MODEL, SAFETENSOR], {
      modelFileId: String(PRIVATE_MODEL.id),
    });
    expect(body.fileName).toBe(PRIVATE_MODEL.name);
    expect(urlFileId(body)).toBe(String(PRIVATE_MODEL.id));
  });

  /**
   * The gate is `user.id === modelVersion.modelUserId`, not `!!user.id`. Without
   * these two cases, replacing the ownership comparison with a bare
   * authentication check is invisible: every other case is either anonymous, the
   * owner, or a moderator.
   */
  it('an AUTHENTICATED non-owner is treated exactly like an anonymous caller', async () => {
    currentUser.value = { id: OTHER_USER_ID };
    const { body } = await run([PRIVATE_MODEL, SAFETENSOR, GGUF]);
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(body.hashes.SHA256).toBe(SAFETENSOR.hashes.SHA256);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
  });

  it('an AUTHENTICATED non-owner asking for a non-public file by id gets 404', async () => {
    currentUser.value = { id: OTHER_USER_ID };
    const { status, body } = await run([PRIVATE_MODEL, SAFETENSOR], {
      modelFileId: String(PRIVATE_MODEL.id),
    });
    expect(status).toBe(404);
    expect(body).not.toHaveProperty('hashes');
  });
});

describe("GET /api/v1/model-versions/mini/[id] — the caller's file preferences", () => {
  /**
   * The download route merges `user.filePreferences` into `getPrimaryFile`
   * (`getFileForModelVersion`). Pinning the url to a `fileId` removed the only
   * place those preferences were ever applied, so a GGUF-preferring user would
   * silently be handed the SafeTensor. The endpoint has to apply them itself
   * now — and the url must still name the file it picked.
   */
  it('a GGUF-preferring user is advertised the GGUF file, and the url names it', async () => {
    currentUser.value = { id: OTHER_USER_ID, filePreferences: GGUF_PREFERENCES };
    const { status, body } = await run([SAFETENSOR, GGUF]);
    expect(status).toBe(200);
    expect(body.fileName).toBe(GGUF.name);
    expect(body.hashes.SHA256).toBe(GGUF.hashes.SHA256);
    expect(body.size).toBe(GGUF.sizeKB);
    expect(urlFileId(body)).toBe(String(GGUF.id));
  });

  it('a user with no preferences still gets the default pick', async () => {
    currentUser.value = { id: OTHER_USER_ID };
    const { body } = await run([SAFETENSOR, GGUF]);
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
  });

  it('preferences never override an explicit modelFileId', async () => {
    currentUser.value = { id: OTHER_USER_ID, filePreferences: GGUF_PREFERENCES };
    const { body } = await run([SAFETENSOR, GGUF], { modelFileId: String(SAFETENSOR.id) });
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
  });

  it('preferences do NOT reopen the visibility gate for a non-owner', async () => {
    // PRIVATE_MODEL is a perfect match for these preferences too; it must still
    // not be advertised.
    currentUser.value = {
      id: OTHER_USER_ID,
      filePreferences: { ...GGUF_PREFERENCES, format: 'SafeTensor' as const },
    };
    const { body } = await run([PRIVATE_MODEL, SAFETENSOR, GGUF]);
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
  });
});

describe('GET /api/v1/model-versions/mini/[id] — the AIR handed to Air.stringify', () => {
  /**
   * `body.air` is always `''` under the global `Air.stringify` stub, so these
   * assert the stub's ARGUMENTS instead (see `lastAirArgs`). Everything below is
   * a MUTANT GUARD, not regression coverage: the AIR-building code is unchanged
   * by this PR and these pass on both sides of it. They exist because two
   * mutations of it survived the entire suite.
   */
  it('the epoch path names the orchestrator JOB as id and the ASSET as version, not the reverse', async () => {
    const { status } = await run([TRAINING_FILE], {}, { availability: 'Private' });
    expect(status).toBe(200);

    const air = lastAirArgs();
    // Positive control: a zero/undefined here would make every assertion below
    // vacuous, so prove the handler reached `stringifyAIR` at all.
    expect(air, 'stringifyAIR was never called — the assertions below prove nothing').toBeDefined();

    expect(air).toMatchObject({
      source: 'orchestrator',
      id: 'job-abc-123',
      version: 'epoch-000010.safetensors',
    });
    // Operand-order guard. Swapping `modelId: jobId` / `id: fileName` yields a
    // structurally VALID but unresolvable URN, and nothing in the response body
    // changes — only these two assertions can see it.
    expect(air?.id).not.toBe('epoch-000010.safetensors');
    expect(air?.version).not.toBe('job-abc-123');
  });

  it('the download path names the model id and the version id', async () => {
    const { status } = await run([SAFETENSOR, GGUF]);
    expect(status).toBe(200);

    const air = lastAirArgs();
    expect(air).toBeDefined();
    expect(air).toMatchObject({
      source: 'civitai',
      id: String(versionRow.modelId),
      version: String(VERSION_ID),
    });
  });

  it("the AIR type is derived from the ADVERTISED file's type, not the ungated pick's", async () => {
    // `requestedFile` (ungated) is PRIVATE_MODEL, type 'Model' -> `checkpoint`.
    // `targetFile` (gated, and what the response describes) is PUBLIC_DIFFUSION,
    // type 'Diffusion Model' -> `diffusionmodel`. So binding the AIR's
    // `fileType` to `requestedFile?.type` instead of `targetFile.type` is
    // observable here and nowhere else.
    const { status, body } = await run([PRIVATE_MODEL, PUBLIC_DIFFUSION]);
    expect(status).toBe(200);
    expect(body.fileName).toBe(PUBLIC_DIFFUSION.name);
    expect(body.fileType).toBe(PUBLIC_DIFFUSION.type);

    const air = lastAirArgs();
    expect(air).toBeDefined();
    expect(air?.type).toBe('diffusionmodel');
  });

  it("the AIR's fileId is the QUERY PARAM, absent when the caller omitted it", async () => {
    // Pins a deliberate non-change. `fileId` comes from `modelFileId`, not from
    // `targetFile.id`, so a request that omits the param gets an AIR with no
    // `+<fileId>` disambiguator even though the url names a specific file. The
    // two never CONTRADICT each other — when the param is supplied, `targetFile`
    // was looked up by it — the AIR is merely silent. Binding it to
    // `targetFile.id` instead would append `+<fileId>` to essentially every mini
    // response's AIR, and that identifier is logged, cached and handed to the
    // orchestrator. If that is ever wanted, it is its own change with its own
    // blast radius; this test is what makes the drift visible.
    const omitted = await run([SAFETENSOR, GGUF]);
    expect(omitted.status).toBe(200);
    expect(lastAirArgs()?.modelFileId).toBeUndefined();
    // Positive control on the same population: when the param IS supplied the
    // AIR does carry it, so the assertion above is about the param and not about
    // `modelFileId` being unreadable here.
    const supplied = await run([SAFETENSOR, GGUF], { modelFileId: String(GGUF.id) });
    expect(supplied.status).toBe(200);
    expect(lastAirArgs()?.modelFileId).toBe(String(GGUF.id));
    expect(urlFileId(supplied.body)).toBe(String(GGUF.id));
  });

  it('names the default file whichever file was pinned, so consumers can recognise a pin to it', async () => {
    const pinnedDefault = await run([SAFETENSOR, GGUF], { modelFileId: String(SAFETENSOR.id) });
    expect(pinnedDefault.body.defaultFileId).toBe(SAFETENSOR.id);
    const pinnedOther = await run([SAFETENSOR, GGUF], { modelFileId: String(GGUF.id) });
    expect(pinnedOther.body.defaultFileId).toBe(SAFETENSOR.id);
  });
});

describe('GET /api/v1/model-versions/mini/[id] — the epoch url of a taken-down or deleted model', () => {
  // The epoch url is the orchestrator's own link to the weights, outside the download route, so a
  // taken-down or deleted model's is withheld from everyone but moderators; the rest stays.
  type Row = Partial<typeof versionRow>;
  const takenDown = {
    availability: 'Private',
    modelStatus: 'Published',
    modelMode: 'TakenDown',
  } as Row;
  const deleted = { availability: 'Private', modelStatus: 'Deleted', modelMode: null } as Row;

  it.each([
    ['an anonymous caller', 'taken down', undefined, takenDown],
    ['its owner', 'taken down', { id: OWNER_ID }, takenDown],
    ['its owner', 'deleted', { id: OWNER_ID }, deleted],
  ])('is withheld from %s when %s, and the rest kept', async (_who, _state, user, row) => {
    currentUser.value = user;
    const { status, body } = await run([TRAINING_FILE], {}, row);

    expect(status).toBe(200);
    expect(body.downloadUrls).toEqual([]);
    expect(body.fileName).toBe(TRAINING_FILE.name);
    expect(body.air).toEqual(expect.any(String));
  });

  it('is still given to a moderator', async () => {
    currentUser.value = { id: 1, isModerator: true };
    const { body } = await run([TRAINING_FILE], {}, takenDown);

    expect(body.downloadUrls).toEqual([EPOCH_URL]);
  });

  // The rows above are mocked, so this is what ties them to the real query.
  it('reads the model status and mode in the version query', async () => {
    await run([TRAINING_FILE], {}, takenDown);
    const versionSql = (mockQueryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');

    expect(versionSql).toMatch(/\bm\.mode as "modelMode"/);
    expect(versionSql).toMatch(/\bm\.status as "modelStatus"/);
  });
});

describe('GET /api/v1/model-versions/mini/[id] — the training-results/epoch path', () => {
  /**
   * REGRESSION for the visibility gate being applied too early. A Private
   * version's training-results file is non-Public by construction, and its
   * `downloadUrl` is the orchestrator's `epoch.model_url` — it never reaches
   * `/api/download/models/[modelVersionId]`, so the gate's entire justification
   * is absent here. Gating it turns a working epoch url into
   * `404 Missing model file` for every non-owner caller (including those holding
   * an EntityAccess grant).
   */
  it('an anonymous caller still gets the epoch url for a Private version', async () => {
    const { status, body } = await run([TRAINING_FILE], {}, { availability: 'Private' });
    expect(status).toBe(200);
    // The LAST epoch, not the first.
    expect(body.downloadUrls[0]).toBe(EPOCH_URL);
    expect(body.downloadUrls[0]).not.toBe(EARLIER_EPOCH_URL);
    expect(body.fileName).toBe(TRAINING_FILE.name);
    expect(body.hashes.SHA256).toBe(TRAINING_FILE.hashes.SHA256);
  });

  // Asked for by id, a file the caller may not see is answered as one that does not exist.
  it('an authenticated non-owner asking for the training file by id gets the unknown-file 404', async () => {
    currentUser.value = { id: OTHER_USER_ID };
    const { status, body } = await run(
      [TRAINING_FILE, SAFETENSOR],
      { modelFileId: String(TRAINING_FILE.id) },
      { availability: 'Private' }
    );
    expect(status).toBe(404);
    expect(body).toEqual({
      error: `Model file ${TRAINING_FILE.id} not found in version ${VERSION_ID}`,
    });
  });

  it('the epoch url is the orchestrator url, NOT a download-route url', async () => {
    // The discriminator between the two branches: if the gate ever pushes this
    // file down the download-route path again, the url shape changes even when
    // the response is still a 200.
    const { body } = await run([TRAINING_FILE], {}, { availability: 'Private' });
    expect(body.downloadUrls[0]).not.toContain('/api/download/models/');
    expect(body.downloadUrls[0]).toContain('/jobs/job-abc-123/assets/');
  });

  it('a PUBLIC training-results file on a Public version gets a download-route url, not an epoch url', async () => {
    // Pins the `Private &&` half of the branch condition on a file that IS
    // visible: without it, "training results present" alone would be enough to
    // emit an orchestrator url.
    const { status, body } = await run([PUBLIC_TRAINING_FILE]);
    expect(status).toBe(200);
    expect(body.downloadUrls[0]).not.toContain('/jobs/');
    expect(urlFileId(body)).toBe(String(PUBLIC_TRAINING_FILE.id));
  });

  /**
   * The branch selects which KIND of resource the response addresses — an
   * orchestrator epoch artifact or a civitai ModelFile — and that choice fixes
   * the AIR, an identifier that is logged, cached and handed to the
   * orchestrator. A stored per-user preference must not move it: preference
   * answers "which variant do I want", not "which resource is this". (It would
   * also make `?epoch=N` silently a no-op for a caller whose preference happened
   * to steer them off the epoch branch.)
   *
   * So the branch is decided with the DEFAULT preferences, and the caller's
   * preferences are applied only once the download-route arm has been chosen —
   * which the next two cases pin.
   */
  it('the BRANCH is preference-INDEPENDENT — same branch, same AIR, for every caller', async () => {
    // The population is chosen so that preferences WOULD move the pick if they
    // were consulted: TRAINING_FILE wins under the defaults, GGUF wins under
    // GGUF preferences, and only TRAINING_FILE carries training results.
    expect(getPrimaryFile([TRAINING_FILE, GGUF])?.id).toBe(TRAINING_FILE.id);
    expect(getPrimaryFile([TRAINING_FILE, GGUF], { metadata: GGUF_PREFERENCES })?.id).toBe(GGUF.id);

    currentUser.value = { id: OTHER_USER_ID };
    const plain = await run([TRAINING_FILE, GGUF], {}, { availability: 'Private' });
    const plainAir = lastAirArgs();

    currentUser.value = { id: OTHER_USER_ID, filePreferences: GGUF_PREFERENCES };
    const preferring = await run([TRAINING_FILE, GGUF], {}, { availability: 'Private' });
    const preferringAir = lastAirArgs();

    expect(plain.status).toBe(200);
    expect(preferring.status).toBe(200);

    // Same branch: both get the orchestrator epoch url.
    expect(plain.body.downloadUrls[0]).toBe(EPOCH_URL);
    expect(preferring.body.downloadUrls[0]).toBe(EPOCH_URL);
    expect(preferring.body.downloadUrls[0]).not.toContain('/api/download/models/');

    // Same resource described.
    expect(preferring.body.fileName).toBe(plain.body.fileName);
    expect(preferring.body.hashes.SHA256).toBe(plain.body.hashes.SHA256);

    // Same AIR — the whole point. Positive control first, so a pair of
    // `undefined`s cannot satisfy the equality below.
    expect(plainAir).toBeDefined();
    expect(plainAir?.source).toBe('orchestrator');
    expect(preferringAir?.source).toBe('orchestrator');
    expect(preferringAir).toEqual(plainAir);
  });

  it('preferences DO still choose the file on the download-route arm of a Private version', async () => {
    // Same Private version, but the default-preference pick carries no training
    // results, so the branch is the download route — and there the caller's
    // preferences are applied exactly as before, with the url still naming the
    // file whose hash was advertised.
    expect(getPrimaryFile([SAFETENSOR, GGUF])?.id).toBe(SAFETENSOR.id);

    currentUser.value = { id: OTHER_USER_ID, filePreferences: GGUF_PREFERENCES };
    const { status, body } = await run([SAFETENSOR, GGUF], {}, { availability: 'Private' });
    expect(status).toBe(200);
    expect(body.fileName).toBe(GGUF.name);
    expect(body.hashes.SHA256).toBe(GGUF.hashes.SHA256);
    expect(urlFileId(body)).toBe(String(GGUF.id));
    expect(lastAirArgs()?.source).toBe('civitai');
  });

  it('a Private version whose primary file has NO training results stays on the GATED download route', async () => {
    // Pins the `trainingResults` half of `useEpochUrl`. Dropping that conjunct
    // makes `useEpochUrl` true for ANY Private version, which then takes
    // `targetFile = requestedFile` — the UNGATED pick — and, with no training
    // results to follow, falls through to the download-route arm advertising a
    // non-Public file's hash/name/size to a non-owner and emitting a url the
    // download route answers 404 for.
    currentUser.value = { id: OTHER_USER_ID };
    const { status, body } = await run(
      [PRIVATE_MODEL, SAFETENSOR, GGUF],
      {},
      { availability: 'Private' }
    );
    expect(status).toBe(200);
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(body.hashes.SHA256).toBe(SAFETENSOR.hashes.SHA256);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
    expect(body.downloadUrls[0]).not.toContain('/jobs/');
  });

  it('a version with NO visible file still 404s — the gate has no ungated fallback', async () => {
    // The download-route path must fail closed. A fallback to the ungated pick
    // would advertise a non-public file's hash/name/size and emit a url the
    // download route answers 404 for.
    const { status, body } = await run([PRIVATE_MODEL]);
    expect(status).toBe(404);
    expect(body).not.toHaveProperty('hashes');
    expect(body).not.toHaveProperty('downloadUrls');
  });

  it('a NON-Private version with a training-results file still uses the download route, and is still gated', async () => {
    // The epoch branch is `Private && trainingResults`. On a Public version the
    // file goes down the download-route path, so the gate still applies and the
    // non-public training file must not be advertised to a non-owner.
    const { body } = await run([TRAINING_FILE, SAFETENSOR]);
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
  });
});

describe('GET /api/v1/model-versions/mini/[id] — the generation file', () => {
  it('never advertises a replaced file, even the best-scoring one', async () => {
    const replaced = {
      ...PRIVATE_MODEL,
      id: 707,
      visibility: 'Public',
      name: 'replaced-pruned.safetensors',
      replacedAt: new Date('2026-01-01T00:00:00Z'),
    };
    const { body } = await run([replaced, SAFETENSOR]);
    expect(body.fileName).toBe(SAFETENSOR.name);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
  });

  it('hands the orchestrator the AIR type the cache bust invalidates', async () => {
    const files = [PRIVATE_MODEL, PUBLIC_DIFFUSION];
    const { status } = await run(files);
    expect(status).toBe(200);
    const miniType = lastAirArgs()?.type;

    modelVersionToAir({
      id: VERSION_ID,
      baseModel: versionRow.baseModel,
      model: { id: versionRow.modelId, type: 'Checkpoint' },
      files,
    });

    expect(miniType).toBe('diffusionmodel');
    expect(lastAirArgs()?.type).toBe(miniType);
  });
});

describe('evictable', () => {
  it.each([
    [0, true],
    [ModelVersionFlag.NotEvictable, false],
    [ModelVersionFlag.NotEvictable | ModelVersionFlag.GenerationDisabled, false],
    [ModelVersionFlag.GenerationDisabled | ModelVersionFlag.NotDerivative, true],
  ])('versionFlags %i -> evictable %s', async (versionFlags, evictable) => {
    const { status, body } = await run([SAFETENSOR], {}, { versionFlags });
    expect(status).toBe(200);
    expect(body.evictable).toBe(evictable);
  });

  it('is the same whichever file the caller asks about', async () => {
    const versionFlags = ModelVersionFlag.NotEvictable;
    const byDefault = await run([SAFETENSOR, GGUF], {}, { versionFlags });
    const byFileId = await run(
      [SAFETENSOR, GGUF],
      { modelFileId: String(GGUF.id) },
      { versionFlags }
    );
    expect(byFileId.body.fileName).toBe(GGUF.name);
    expect(byDefault.body.evictable).toBe(false);
    expect(byFileId.body.evictable).toBe(false);
  });

  // Promotion pins a version WITHOUT writing NotEvictable, so the pin lifts when the auction job
  // drops the version from CoveredCheckpoint. Setting the flag instead would outlive the promotion.
  it('a promoted version is not evictable, and becomes evictable again once not promoted', async () => {
    const promoted = await run([SAFETENSOR], {}, { versionFlags: 0, isPromoted: true });
    const demoted = await run([SAFETENSOR], {}, { versionFlags: 0, isPromoted: false });
    expect(promoted.body.evictable).toBe(false);
    expect(demoted.body.evictable).toBe(true);
  });
});

describe('additionalResourceCharge', () => {
  // The orchestrator charges the additional-resource fee off this field, so the version's
  // flags have to reach the charge decision, not just the response.
  it('hands the version flags to the charge decision', async () => {
    const versionFlags =
      ModelVersionFlag.NoAdditionalResourceFee | ModelVersionFlag.GenerationDisabled;
    const { status } = await run([SAFETENSOR], {}, { versionFlags });
    expect(status).toBe(200);
    expect(mockGetShouldChargeForResources).toHaveBeenCalledWith([
      {
        modelType: versionRow.type,
        modelId: versionRow.modelId,
        fileSizeKB: SAFETENSOR.sizeKB,
        versionFlags,
      },
    ]);
    expect(mockGetShouldChargeForResources).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('reports the charge decision for the version (%s)', async (charge) => {
    mockGetShouldChargeForResources.mockResolvedValue({ [versionRow.modelId]: charge });
    const { body } = await run([SAFETENSOR]);
    expect((body as Body & { additionalResourceCharge?: boolean }).additionalResourceCharge).toBe(
      charge
    );
  });
});

describe('payoutEnabled and tipsEnabled', () => {
  const payouts = async (overrides: Partial<typeof versionRow>) => {
    const { body } = await run([SAFETENSOR], {}, overrides);
    const { payoutEnabled, tipsEnabled } = body as Body & {
      payoutEnabled: boolean;
      tipsEnabled: boolean;
    };
    return { payoutEnabled, tipsEnabled };
  };

  it('an ordinary version gets both', async () => {
    expect(await payouts({})).toEqual({ payoutEnabled: true, tipsEnabled: true });
  });

  it('a licensing fee turns off compensation but NOT tips', async () => {
    expect(await payouts({ licensingFee: 5 as never })).toEqual({
      payoutEnabled: false,
      tipsEnabled: true,
    });
  });

  it('an owner with DisablePayout gets neither', async () => {
    expect(await payouts({ userFlags: 1 })).toEqual({ payoutEnabled: false, tipsEnabled: false });
  });

  it('DisablePayout wins over a licensing fee', async () => {
    expect(await payouts({ userFlags: 1, licensingFee: 5 as never })).toEqual({
      payoutEnabled: false,
      tipsEnabled: false,
    });
  });

  it('a system-owned (-1) version gets no tips', async () => {
    expect((await payouts({ modelUserId: -1 })).tipsEnabled).toBe(false);
  });
});

describe('non-commercial base models: no fee, no comp, no tips', () => {
  const NON_COMMERCIAL = [
    'Flux.2 Klein 9B',
    'Flux.2 Klein 9B-base',
    'Flux.3 Klein',
    'Flux.3 Klein-base',
    'Ideogram 4.0',
    'Flux.1 Krea',
    'Flux.1 Kontext',
    'Flux.2 D',
    'Stable Cascade',
  ];
  type Fee = { role: string; amount: number; recipientModelVersionId: number };
  const charged = async (overrides: Partial<typeof versionRow>) => {
    const { body } = await run([SAFETENSOR], {}, overrides);
    const { fees, payoutEnabled, tipsEnabled } = body as Body & {
      fees: Fee[];
      payoutEnabled: boolean;
      tipsEnabled: boolean;
    };
    return { fees, payoutEnabled, tipsEnabled };
  };
  const OWN_FEE = { licensingFee: 5 as never, licensingFeeType: 'PerImageBuzz' as never };
  const ROOT_FEE = { ...OWN_FEE, isLicensingRoot: true };
  const SOURCE_FEE = {
    licensingSourceVersionId: 900 as never,
    sourceLicensingFee: 3 as never,
    sourceLicensingFeeRecipientUserId: 31 as never,
  };

  const VARIANTS = {
    'no fee': {},
    'own fee': OWN_FEE,
    'licensing-root fee': ROOT_FEE,
    'lineage fee': { ...SOURCE_FEE, sourceBaseModel: 'SDXL 1.0' as never },
  };
  it.each(
    NON_COMMERCIAL.flatMap((baseModel) =>
      Object.entries(VARIANTS).map(([variant, fee]) => [baseModel, variant, fee] as const)
    )
  )('a %s version with %s sends no fee and turns comp and tips off', async (baseModel, _, fee) => {
    expect(await charged({ baseModel, ...fee })).toEqual({
      fees: [],
      payoutEnabled: false,
      tipsEnabled: false,
    });
  });

  it('a commercial licensing root that charges its fee still opts out of creator comp', async () => {
    expect(await charged({ baseModel: 'SDXL 1.0', ...ROOT_FEE })).toEqual({
      fees: [
        expect.objectContaining({
          role: 'baseModel',
          amount: 5,
          recipientModelVersionId: VERSION_ID,
        }),
      ],
      payoutEnabled: false,
      tipsEnabled: true,
    });
  });

  it('treats a Qwen 2.1 version as commercial', async () => {
    const { fees, tipsEnabled } = await charged({ baseModel: 'Qwen 2.1', ...OWN_FEE });
    expect(fees).toEqual([expect.objectContaining({ amount: 5 })]);
    expect(tipsEnabled).toBe(true);
  });

  it('a Flux.1 D version still charges its own fee and keeps tips (control)', async () => {
    const { fees, tipsEnabled } = await charged({ baseModel: 'Flux.1 D', ...OWN_FEE });
    expect(fees).toEqual([expect.objectContaining({ amount: 5 })]);
    expect(tipsEnabled).toBe(true);
  });

  it('a Flux.1 D version without a fee keeps creator comp and tips (control)', async () => {
    expect(await charged({ baseModel: 'Flux.1 D' })).toEqual({
      fees: [],
      payoutEnabled: true,
      tipsEnabled: true,
    });
  });

  it('a commercial version without a fee keeps creator comp and tips', async () => {
    expect(await charged({ baseModel: 'SDXL 1.0' })).toEqual({
      fees: [],
      payoutEnabled: true,
      tipsEnabled: true,
    });
  });

  it('drops a lineage fee owed to a non-commercial source version', async () => {
    const { fees } = await charged({
      baseModel: 'SDXL 1.0',
      ...SOURCE_FEE,
      ...OWN_FEE,
      sourceBaseModel: 'Flux.2 Klein 9B' as never,
    });
    expect(fees.map((f) => f.role)).toEqual(['version']);
  });

  it('a Flux.2 Klein 4B version keeps its fee, comp and tips (control)', async () => {
    expect(await charged({ baseModel: 'Flux.2 Klein 4B', ...OWN_FEE })).toEqual({
      fees: [
        expect.objectContaining({
          role: 'version',
          amount: 5,
          recipientModelVersionId: VERSION_ID,
        }),
      ],
      payoutEnabled: false,
      tipsEnabled: true,
    });
    expect(await charged({ baseModel: 'Flux.2 Klein 4B' })).toEqual({
      fees: [],
      payoutEnabled: true,
      tipsEnabled: true,
    });
    expect(
      (
        await charged({
          baseModel: 'SDXL 1.0',
          ...SOURCE_FEE,
          sourceBaseModel: 'SDXL 1.0' as never,
        })
      ).fees
    ).toEqual([
      expect.objectContaining({ role: 'baseModel', amount: 3, recipientModelVersionId: 900 }),
    ]);
  });
});

describe('percent-of-compute fees carry their markup', () => {
  type Fee = { role: string; type: string; amount: number; markup?: number };
  const feesFor = async (overrides: Partial<typeof versionRow>) => {
    const { body } = await run([SAFETENSOR], {}, { baseModel: 'SDXL 1.0', ...overrides });
    return (body as Body & { fees: Fee[] }).fees;
  };

  it('sends the percent as the amount and the markup beside it', async () => {
    expect(
      await feesFor({
        licensingFee: 35 as never,
        licensingFeeType: 'PercentOfCompute' as never,
        licensingFeeMarkup: 10 as never,
      })
    ).toEqual([
      expect.objectContaining({
        role: 'version',
        type: 'percentOfCompute',
        amount: 35,
        markup: 10,
      }),
    ]);
  });

  it('a per-image fee never carries a markup, whatever the column holds', async () => {
    const fees = await feesFor({
      licensingFee: 5 as never,
      licensingFeeType: 'PerImageBuzz' as never,
      licensingFeeMarkup: 10 as never,
    });
    expect(fees.map((f) => [f.type, f.amount, f.markup])).toEqual([['perImageBuzz', 5, undefined]]);
  });

  it('a licensing-root percent fee carries its own markup', async () => {
    const fees = await feesFor({
      isLicensingRoot: true as never,
      licensingFee: 35 as never,
      licensingFeeType: 'PercentOfCompute' as never,
      licensingFeeMarkup: 10 as never,
      sourceLicensingFeeMarkup: 99 as never,
    });
    expect(fees.map((f) => [f.role, f.type, f.amount, f.markup])).toEqual([
      ['baseModel', 'percentOfCompute', 35, 10],
    ]);
  });

  it('a lineage percent fee carries its source version markup', async () => {
    const fees = await feesFor({
      licensingSourceVersionId: 900 as never,
      sourceLicensingFee: 35 as never,
      sourceLicensingFeeType: 'PercentOfCompute' as never,
      sourceLicensingFeeMarkup: 10 as never,
      sourceLicensingFeeRecipientUserId: 31 as never,
      sourceBaseModel: 'SDXL 1.0' as never,
    });
    expect(fees.map((f) => [f.role, f.type, f.amount, f.markup])).toEqual([
      ['baseModel', 'percentOfCompute', 35, 10],
    ]);
  });
});

describe('GET /api/v1/model-versions/mini/[id] — a mature training dataset', () => {
  const DATASET = {
    id: 404,
    type: 'Training Data',
    visibility: 'Public',
    url: 'https://example.invalid/data.zip',
    metadata: { nsfwLevel: 4, fullyRated: true },
    sizeKB: 1024,
    name: 'data.zip',
    hashes: {},
  };
  // Call 3 = the listing check's read of the dataset row.
  const fetchDataset = (host: string) => {
    mockQueryRaw.mockReset();
    const pending = run([SAFETENSOR, DATASET], { modelFileId: String(DATASET.id) }, {}, host);
    mockQueryRaw.mockResolvedValueOnce([
      {
        id: DATASET.id,
        nsfwLevel: 4,
        fullyRated: true,
        restricted: false,
        virusScanResult: 'Success',
      },
    ]);
    return pending;
  };

  it('is not offered on a host that is not red-capable', async () => {
    const { status, body } = await fetchDataset('civitai.com');
    expect(status).toBe(404);
    expect(body).not.toHaveProperty('hashes');
  });

  it('is offered on a red-capable host', async () => {
    const { status, body } = await fetchDataset('civitai.red');
    expect(status).toBe(200);
    expect(body.fileType).toBe(DATASET.type);
  });

  it.each([
    ['its owner', { id: OWNER_ID }],
    ['a moderator', { id: 1, isModerator: true }],
  ])('is still offered to %s on a host that is not red-capable', async (_, user) => {
    currentUser.value = user;
    const { status, body } = await fetchDataset('civitai.com');
    expect(status).toBe(200);
    expect(body.fileType).toBe(DATASET.type);
  });
});

describe('content-hash download url (download-hash-urls flag)', () => {
  const hashPath = (c = 'a', prefix = '/api') => `${prefix}/download/sha256/${c.repeat(64)}`;
  /** The hash url's path, after checking it is on the same origin as the id url. */
  const firstPath = (body: Body) => {
    const [hash, id] = body.downloadUrls.map((u) => new URL(u));
    expect(hash.origin).toBe(id.origin);
    return hash.pathname;
  };

  it('flag off: the id url alone, exactly as before', async () => {
    const { body } = await run([SAFETENSOR], { modelFileId: String(SAFETENSOR.id) });

    expect(body.downloadUrls).toHaveLength(1);
    expect(urlFileId(body)).toBe(String(SAFETENSOR.id));
  });

  it('flag on: the lower-case sha256 url first, the id url as the fallback', async () => {
    mockIsFlipt.mockImplementation(async (flag: string) => flag === 'download-hash-urls');

    const { body } = await run([SAFETENSOR], { modelFileId: String(SAFETENSOR.id) });

    expect(body.downloadUrls).toHaveLength(2);
    expect(firstPath(body)).toBe(hashPath());
    expect(new URL(body.downloadUrls[1]).searchParams.get('fileId')).toBe(String(SAFETENSOR.id));
    expect(body.hashes).toEqual(SAFETENSOR.hashes);
  });

  it('rolls out per file: the flag is asked about the file the response describes', async () => {
    mockIsFlipt.mockImplementation(async (_flag: string, entityId: string) => entityId === '202');

    expect((await run([SAFETENSOR, GGUF], { modelFileId: '101' })).body.downloadUrls).toHaveLength(
      1
    );
    expect(firstPath((await run([SAFETENSOR, GGUF], { modelFileId: '202' })).body)).toBe(
      hashPath('b')
    );
    expect(mockIsFlipt).toHaveBeenCalledWith('download-hash-urls', '202');
  });

  it("flag on, no file named: hashes the file the response describes, chosen by the caller's preferences", async () => {
    mockIsFlipt.mockImplementation(async (flag: string) => flag === 'download-hash-urls');
    currentUser.value = { id: OTHER_USER_ID, filePreferences: GGUF_PREFERENCES };

    const { body } = await run([SAFETENSOR, GGUF]);

    expect(body.fileName).toBe(GGUF.name);
    expect(firstPath(body)).toBe(hashPath('b'));
    expect(mockIsFlipt).toHaveBeenCalledWith('download-hash-urls', String(GGUF.id));
  });

  it('flag on, api host: both urls drop /api/ for the api host', async () => {
    mockIsFlipt.mockImplementation(async (flag: string) => flag === 'download-hash-urls');

    const { body } = await run([SAFETENSOR], { modelFileId: '101' }, {}, 'api.civitai.com');

    expect(firstPath(body)).toBe(hashPath('a', ''));
    expect(new URL(body.downloadUrls[1]).pathname).not.toContain('/api/');
  });

  it('flag on: a placeholder all-zero sha256 keeps the id url alone', async () => {
    mockIsFlipt.mockImplementation(async (flag: string) => flag === 'download-hash-urls');

    const { body } = await run([{ ...SAFETENSOR, hashes: { SHA256: '0'.repeat(64) } }], {
      modelFileId: '101',
    });

    expect(body.downloadUrls).toHaveLength(1);
  });

  it.each([
    ['a non-public file seen by its owner', [PRIVATE_MODEL], {}, true],
    ['a generation-only version', [SAFETENSOR], { usageControl: 'Generation' }, false],
    ['a private version seen by its owner', [SAFETENSOR], { availability: 'Private' }, true],
    ['an unpublished version seen by its owner', [SAFETENSOR], { status: 'Draft' }, true],
    ['an unpublished model seen by its owner', [SAFETENSOR], { modelStatus: 'Unpublished' }, true],
    ['a private model seen by its owner', [SAFETENSOR], { modelAvailability: 'Private' }, true],
    ['a POI model seen by its owner', [SAFETENSOR], { poi: true }, true],
    ['an archived model', [SAFETENSOR], { modelMode: 'Archived' }, false],
    ['a taken-down model', [SAFETENSOR], { modelMode: 'TakenDown' }, false],
    [
      'a file that failed its pickle scan',
      [{ ...SAFETENSOR, pickleScanResult: 'Danger' }],
      {},
      false,
    ],
    [
      'a file that failed its virus scan',
      [{ ...SAFETENSOR, virusScanResult: 'Danger' }],
      {},
      false,
    ],
  ] as const)(
    'flag on: %s keeps the id url alone, since the hash route would not serve it',
    async (_, files, versionOverrides, asOwner) => {
      mockIsFlipt.mockImplementation(async (flag: string) => flag === 'download-hash-urls');
      currentUser.value = asOwner ? { id: OWNER_ID } : { id: OTHER_USER_ID, isModerator: true };

      const { status, body } = await run(
        [...files],
        { modelFileId: String(files[0].id) },
        versionOverrides as Partial<typeof versionRow>
      );

      expect(status).toBe(200);
      expect(body.downloadUrls).toHaveLength(1);
      expect(urlFileId(body)).toBe(String(files[0].id));
    }
  );

  it("reads every column the hash route's terms need", async () => {
    await run([SAFETENSOR], { modelFileId: '101' });
    const statements = mockQueryRaw.mock.calls.map(([strings]) =>
      (strings as TemplateStringsArray).join('?')
    );
    const selectOf = (from: string) =>
      statements.find((sql) => sql.includes(from))?.split(new RegExp(`FROM\\s+${from}`))[0] ?? '';
    const versionSelect = selectOf('"ModelVersion"');
    const filesSelect = selectOf('"ModelFile"');

    expect(versionSelect).toMatch(/\bm\.availability\s+as\s+"modelAvailability"/i);
    expect(versionSelect).toMatch(/\bm\.poi\b/);
    expect(filesSelect).toMatch(/\bmf\."pickleScanResult"/);
    expect(filesSelect).toMatch(/\bmf\."virusScanResult"/);
  });

  it('flag on: a file with no sha256 keeps the id url alone', async () => {
    mockIsFlipt.mockImplementation(async (flag: string) => flag === 'download-hash-urls');

    const { body } = await run([{ ...SAFETENSOR, hashes: {} }], { modelFileId: '101' });

    expect(body.downloadUrls).toHaveLength(1);
  });

  it('flag on: the private training-epoch url is untouched', async () => {
    mockIsFlipt.mockImplementation(async (flag: string) => flag === 'download-hash-urls');
    currentUser.value = { id: OWNER_ID };

    const { body } = await run(
      [TRAINING_FILE],
      { modelFileId: String(TRAINING_FILE.id) },
      { availability: 'Private' }
    );

    expect(body.downloadUrls).toEqual([EPOCH_URL]);
  });

  // A public training file on a private version still takes the epoch arm, so only the epoch
  // guards keep the hash url off it: the trainingResults check and the private-version term.
  it('flag on: a public training file on a private version gets the epoch url alone', async () => {
    mockIsFlipt.mockImplementation(async (flag: string) => flag === 'download-hash-urls');
    currentUser.value = { id: OWNER_ID };

    const { body } = await run(
      [PUBLIC_TRAINING_FILE],
      { modelFileId: String(PUBLIC_TRAINING_FILE.id) },
      { availability: 'Private' }
    );

    expect(body.downloadUrls).toEqual([EPOCH_URL]);
  });
});

describe('GET /api/v1/model-versions/mini/[id] — a stored epoch blob url is signed again', () => {
  const BLOB_ID = '7FB5XC5NQWH0NCJRB6C5XVSY0.safetensors';
  const blobUrl = (exp: string) =>
    `https://orchestration-new.civitai.com/v2/consumer/blobs/${BLOB_ID}?sig=stored&exp=${exp}`;
  const EXPIRED = blobUrl('2026-11-04T11:06:26Z');
  const FRESH = `https://orchestration-new.civitai.com/v2/consumer/blobs/${BLOB_ID}?sig=fresh&exp=2099-01-01T00:00:00Z`;
  /** The archived Training Data placeholder a model scan names by id: its url is the dataset zip. */
  const placeholder = (modelUrl: string) => ({
    ...TRAINING_FILE,
    id: 3350379,
    type: 'Training Data',
    url: 'https://backblaze.example/training-images.zip',
    name: 'training_data.zip',
    metadata: {
      ...TRAINING_FILE.metadata,
      trainingResults: { version: 2, epochs: [{ epochNumber: 5, modelUrl }] },
    },
  });
  // Call 3 = the listing check's read of the Training Data row.
  const runPlaceholder = (modelUrl: string) => {
    mockQueryRaw.mockReset();
    const pending = run(
      [SAFETENSOR, placeholder(modelUrl)],
      { modelFileId: '3350379' },
      { availability: 'Private' }
    );
    mockQueryRaw.mockResolvedValueOnce([
      {
        id: 3350379,
        nsfwLevel: 1,
        fullyRated: true,
        restricted: false,
        virusScanResult: 'Success',
      },
    ]);
    return pending;
  };

  const CACHE_KEY = `packed:caches:epoch-blob-resigned-url:${OWNER_ID}:${BLOB_ID}`;
  const cacheControl = (res: NextApiResponse) =>
    (res.setHeader as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
      ([name]) => name === 'Cache-Control'
    )?.[1];

  beforeEach(() => {
    currentUser.value = { id: OWNER_ID };
    mockRefreshBlobs.mockResolvedValue([{ blobId: BLOB_ID, status: 'refreshed', url: FRESH }]);
    mockGetOrchestratorToken.mockImplementation(async (userId: number) => `owner-token-${userId}`);
    redisMock.redis.packed.get.mockResolvedValue(null);
  });

  it('serves a freshly signed url, never the stored one, for the file a scan names', async () => {
    const { status, body } = await runPlaceholder(EXPIRED);

    expect(status).toBe(200);
    expect(body.downloadUrls).toEqual([FRESH]);
    expect(mockRefreshBlobs).toHaveBeenCalledTimes(1);
    expect(mockRefreshBlobs).toHaveBeenCalledWith({
      token: `owner-token-${OWNER_ID}`,
      blobIds: [BLOB_ID],
      signal: expect.any(AbortSignal),
    });
  });

  it('marks a freshly signed url private and uncacheable', async () => {
    const { res } = await runPlaceholder(EXPIRED);

    expect(cacheControl(res)).toBe('private, no-store');
  });

  it.each([
    ['the refresh says nothing', { blobId: BLOB_ID, status: 'unknown' }],
    ['the blob is missing', { blobId: BLOB_ID, status: 'gone', reason: 'missing' }],
  ])('sets no cache header when it keeps the stored url (%s)', async (_, result) => {
    mockRefreshBlobs.mockResolvedValue([result]);

    const { res, body } = await runPlaceholder(blobUrl('2099-01-01T00:00:00Z'));

    expect(body.downloadUrls).toEqual([blobUrl('2099-01-01T00:00:00Z')]);
    expect(cacheControl(res)).toBeUndefined();
  });

  it('keeps a freshly signed url for five minutes, per owner and blob', async () => {
    await runPlaceholder(EXPIRED);

    expect(redisMock.redis.packed.get).toHaveBeenCalledWith(CACHE_KEY);
    expect(redisMock.redis.packed.set).toHaveBeenCalledWith(CACHE_KEY, FRESH, { EX: 300 });
  });

  it('serves a cached signature without asking the orchestrator', async () => {
    redisMock.redis.packed.get.mockResolvedValue(FRESH);

    const { res, body } = await runPlaceholder(EXPIRED);

    expect(body.downloadUrls).toEqual([FRESH]);
    expect(cacheControl(res)).toBe('private, no-store');
    expect(mockRefreshBlobs).not.toHaveBeenCalled();
    expect(mockGetOrchestratorToken).not.toHaveBeenCalled();
  });

  it('signs again when the cached signature is about to expire', async () => {
    redisMock.redis.packed.get.mockResolvedValue(
      blobUrl(new Date(Date.now() + 60_000).toISOString())
    );

    const { body } = await runPlaceholder(EXPIRED);

    expect(body.downloadUrls).toEqual([FRESH]);
    expect(mockRefreshBlobs).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['blocked', { blobId: BLOB_ID, status: 'gone', reason: 'blocked' }, 404],
    ['missing', { blobId: BLOB_ID, status: 'gone', reason: 'missing' }, 404],
    ['unknown', { blobId: BLOB_ID, status: 'unknown' }, 200],
  ])('caches no %s answer, so the blob is asked about again', async (_, result, expected) => {
    mockRefreshBlobs.mockResolvedValue([result]);

    const { status } = await runPlaceholder(EXPIRED);

    expect(status).toBe(expected);
    const writes = redisMock.redis.packed.set.mock.calls.filter(([key]) => key === CACHE_KEY);
    expect(writes).toEqual([]);
  });

  it.each([
    ['the owner', { id: OWNER_ID }, false],
    ['a moderator', { id: 1, isModerator: true }, true],
  ])('only a moderator skips the per-pod token cache (%s)', async (_, user, bypassCache) => {
    currentUser.value = user;

    await runPlaceholder(EXPIRED);

    expect(mockGetOrchestratorToken).toHaveBeenCalledWith(OWNER_ID, undefined, { bypassCache });
  });

  it.each([
    ['the refresh rejects', () => mockRefreshBlobs.mockRejectedValue(new Error('down'))],
    ['the token mint throws', () => mockGetOrchestratorToken.mockRejectedValue(new Error('no'))],
    ['the cache read rejects', () => redisMock.redis.packed.get.mockRejectedValue(new Error('x'))],
  ])('serves the stored url when %s', async (label, fail) => {
    fail();

    const { status, body } = await runPlaceholder(EXPIRED);

    expect(status).toBe(200);
    // A failed cache read is only a miss: the url is still signed again.
    expect(body.downloadUrls).toEqual([label === 'the cache read rejects' ? FRESH : EXPIRED]);
  });

  it('serves the stored url when the refresh hangs, and aborts it', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      mockRefreshBlobs.mockImplementation((args: { signal: AbortSignal }) => {
        signal = args.signal;
        return new Promise(() => undefined);
      });

      const pending = runPlaceholder(EXPIRED);
      await vi.advanceTimersByTimeAsync(3000);
      const { status, body } = await pending;

      expect(status).toBe(200);
      expect(body.downloadUrls).toEqual([EXPIRED]);
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('signs again a stored url that has not expired yet', async () => {
    const { body } = await runPlaceholder(blobUrl('2099-01-01T00:00:00Z'));

    expect(body.downloadUrls).toEqual([FRESH]);
  });

  it('answers 404 for a blocked blob even while the stored url is valid', async () => {
    mockRefreshBlobs.mockResolvedValue([{ blobId: BLOB_ID, status: 'gone', reason: 'blocked' }]);

    const { status } = await runPlaceholder(blobUrl('2099-01-01T00:00:00Z'));

    expect(status).toBe(404);
  });

  it('serves a stored url that is still valid when the orchestrator cannot find the blob', async () => {
    mockRefreshBlobs.mockResolvedValue([{ blobId: BLOB_ID, status: 'gone', reason: 'missing' }]);
    const valid = blobUrl('2099-01-01T00:00:00Z');

    const { status, body } = await runPlaceholder(valid);

    expect(status).toBe(200);
    expect(body.downloadUrls).toEqual([valid]);
  });

  it('answers 404 when the orchestrator says the blob is gone and the stored url has expired', async () => {
    mockRefreshBlobs.mockResolvedValue([{ blobId: BLOB_ID, status: 'gone', reason: 'missing' }]);

    const { status, body } = await runPlaceholder(EXPIRED);

    expect(status).toBe(404);
    expect(body).not.toHaveProperty('downloadUrls');
  });

  it('serves the stored url when the refresh says nothing about the blob', async () => {
    mockRefreshBlobs.mockResolvedValue([{ blobId: BLOB_ID, status: 'unknown' }]);

    const { status, body } = await runPlaceholder(EXPIRED);

    expect(status).toBe(200);
    expect(body.downloadUrls).toEqual([EXPIRED]);
  });

  it.each([
    ['an anonymous caller', undefined],
    ['a signed-in stranger', { id: OTHER_USER_ID }],
  ])('neither serves nor signs it for %s asking by id', async (_, user) => {
    currentUser.value = user;

    const { status, body } = await runPlaceholder(EXPIRED);

    expect(status).toBe(404);
    expect(body).not.toHaveProperty('downloadUrls');
    expect(mockRefreshBlobs).not.toHaveBeenCalled();
  });

  it('signs it again for the orchestrator service token with the gate off', async () => {
    currentUser.value = undefined;
    serviceToken.value = true;

    const { body } = await runPlaceholder(EXPIRED);

    expect(body.downloadUrls).toEqual([FRESH]);
    expect(mockRefreshBlobs).toHaveBeenCalledTimes(1);
    expect(mockRefreshBlobs).toHaveBeenCalledWith(
      expect.objectContaining({ token: `owner-token-${OWNER_ID}` })
    );
  });

  it('is not signed for a taken-down model, whose url is withheld', async () => {
    mockQueryRaw.mockReset();
    const pending = run(
      [SAFETENSOR, placeholder(EXPIRED)],
      { modelFileId: '3350379' },
      { availability: 'Private', modelMode: 'TakenDown' }
    );
    mockQueryRaw.mockResolvedValueOnce([
      {
        id: 3350379,
        nsfwLevel: 1,
        fullyRated: true,
        restricted: false,
        virusScanResult: 'Success',
      },
    ]);
    const { body } = await pending;

    expect(body.downloadUrls).toEqual([]);
    expect(mockRefreshBlobs).not.toHaveBeenCalled();
  });

  it('leaves a job-asset epoch url alone, without asking the orchestrator', async () => {
    const { body } = await run([TRAINING_FILE], {}, { availability: 'Private' });

    expect(body.downloadUrls).toEqual([EPOCH_URL]);
    expect(mockRefreshBlobs).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/model-versions/mini/[id] — fileName is the download name', () => {
  // A Textual Inversion downloads under its first trained word, not the uploaded name
  // (civitai/civitai#10113), and files[].name on /api/v1/model-versions/[id] says so.
  const TI_FILE = {
    ...SAFETENSOR,
    name: 'easynegative_upload.safetensors',
    overrideName: null,
  };
  const tiVersion = { type: 'TextualInversion', trainedWords: ['easynegative'] };

  it('a Textual Inversion is named by its trained word, as the download route names it', async () => {
    const { status, body } = await run([TI_FILE], {}, tiVersion as Partial<typeof versionRow>);
    expect(status).toBe(200);
    expect(body.fileName).toBe('easynegative.safetensors');
    expect(body.fileName).toBe(
      getDownloadFilename({
        model: { name: versionRow.modelName, type: 'TextualInversion' },
        modelVersion: { name: versionRow.versionName, trainedWords: ['easynegative'] },
        file: TI_FILE,
        versionFiles: [TI_FILE],
      })
    );
  });

  it("a creator's rename wins, as it does on the download route", async () => {
    const renamed = { ...SAFETENSOR, overrideName: 'my-model.safetensors' };
    const { body } = await run([renamed, GGUF]);
    expect(body.fileName).toBe('my-model.safetensors');
  });

  it('a file sharing its name with a sibling gets the name the download route gives it', async () => {
    // Same uploaded name on both: the download route names each against every file on the version.
    const first = { ...SAFETENSOR, name: 'shared.safetensors' };
    const second = { ...GGUF, name: 'shared.safetensors' };
    const { body } = await run([first, second], { modelFileId: String(second.id) });
    const expected = getDownloadFilename({
      model: { name: versionRow.modelName, type: 'Checkpoint' },
      modelVersion: { name: versionRow.versionName },
      file: second,
      versionFiles: [first, second],
    });
    // Positive control: the sibling really moved it off the shared name.
    expect(expected).not.toBe(second.name);
    expect(body.fileName).toBe(expected);
  });

  // The orchestrator reads only the extension of `fileName`, to infer the format when `format` is
  // null. Every branch that renames must keep the stored file's extension, or such a file loses it.
  const extOf = (name: string) => name.slice(name.lastIndexOf('.'));
  const noFormat = { format: undefined } as unknown as typeof SAFETENSOR.metadata;
  it.each([
    [
      'a Textual Inversion (trained word)',
      { ...SAFETENSOR, metadata: noFormat, name: 'my_upload.pt' },
      tiVersion,
    ],
    [
      "a creator's rename",
      {
        ...SAFETENSOR,
        metadata: noFormat,
        name: 'upload.gguf',
        overrideName: sanitizeOverrideName('Renamed by creator', 'upload.gguf'),
      },
      {},
    ],
    [
      'a trainer blob name',
      { ...SAFETENSOR, metadata: noFormat, name: '01HZX5V3K8Q9R2T4W6Y8A0C2E4.safetensors' },
      { type: 'LORA' },
    ],
    ['a generic uploaded name', { ...SAFETENSOR, metadata: noFormat, name: 'model.ckpt' }, {}],
  ])('%s keeps the stored extension', async (_label, file, version) => {
    const { status, body } = await run([file], {}, version as Partial<typeof versionRow>);
    expect(status).toBe(200);
    // Positive control: this branch really renamed the file.
    expect(body.fileName).not.toBe(file.name);
    expect(extOf(body.fileName)).toBe(extOf(file.name));
  });

  it('a training-data zip keeps .zip', async () => {
    const dataset = {
      id: 404,
      type: 'Training Data',
      visibility: 'Public',
      url: 'https://example.invalid/data.zip',
      metadata: { nsfwLevel: 1, fullyRated: true },
      sizeKB: 1024,
      name: 'data.zip',
      hashes: {},
    };
    currentUser.value = { id: OWNER_ID };
    const pending = run([SAFETENSOR, dataset], { modelFileId: String(dataset.id) });
    mockQueryRaw.mockResolvedValueOnce([
      {
        id: dataset.id,
        nsfwLevel: 1,
        fullyRated: true,
        restricted: false,
        virusScanResult: 'Success',
      },
    ]);
    const { status, body } = await pending;
    expect(status).toBe(200);
    expect(body.fileName).not.toBe(dataset.name);
    expect(extOf(body.fileName)).toBe('.zip');
  });
});
