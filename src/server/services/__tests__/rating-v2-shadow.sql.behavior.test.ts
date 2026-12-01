import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The real UPDATE a rating-v2 shadow callback runs, against the real nsfwAxes migration. Only the
// orchestrator's workflow read-back (the network) is replaced.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));
const { mockGetWorkflow } = vi.hoisted(() => ({ mockGetWorkflow: vi.fn() }));

vi.mock('@civitai/orchestration-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestrationClient>()),
  getWorkflow: mockGetWorkflow,
}));

import type * as OrchestrationClient from '@civitai/orchestration-client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { ratingV2ShadowWebhookCounter } from '~/server/prom/rating-v2-shadow.metrics';
import { packNsfwAxes, unpackNsfwAxes, type NsfwAxes } from '../image-nsfw-axes';
import { processRatingV2ShadowCallback } from '../rating-v2-shadow.service';

const migration = readFileSync(
  join(
    process.cwd(),
    'packages/civitai-db-schema/prisma/migrations/20270105130000_image_nsfw_axes/migration.sql'
  ),
  'utf8'
);

const ID = 7;
const NSFW_LEVEL = 4;
const SCAN_JOBS = { workflowId: 'wf-main', scans: { imageScanning: 1 } };

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    CREATE TABLE "Image" (id int PRIMARY KEY, "nsfwLevel" int NOT NULL DEFAULT 0, "scanJobs" jsonb);
  `);
  await holder.db.exec(migration);
});

const inc = vi.spyOn(ratingV2ShadowWebhookCounter, 'inc');

beforeEach(async () => {
  vi.clearAllMocks();
  loggingMock.logToAxiom.mockResolvedValue(undefined);
  dbMock.dbWrite.$executeRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const flat = Prisma.sql(strings, ...(values as never[]));
    const { affectedRows } = await holder.db.query(flat.text, flat.values as unknown[]);
    return affectedRows ?? 0;
  }) as never);
  await holder.db.exec(`TRUNCATE "Image"`);
});

const stored = (over: Partial<NsfwAxes>) =>
  packNsfwAxes({
    sexual: null,
    violence: null,
    language: null,
    sexualHighWater: null,
    moderator: false,
    ...over,
  });

const seed = (nsfwAxes: number | null) =>
  holder.db.query(
    `INSERT INTO "Image" (id, "nsfwLevel", "scanJobs", "nsfwAxes") VALUES ($1, $2, $3, $4)`,
    [ID, NSFW_LEVEL, JSON.stringify(SCAN_JOBS), nsfwAxes]
  );

const row = async () =>
  (
    await holder.db.query<{ nsfwLevel: number; scanJobs: unknown; nsfwAxes: number | null }>(
      `SELECT "nsfwLevel", "scanJobs", "nsfwAxes" FROM "Image" WHERE id = $1`,
      [ID]
    )
  ).rows[0];

const ratingV2 = (sexual: string, violence = 'V0') => ({
  status: 'ok',
  modelRef: 'radio-alpha',
  checkpointSha256: 'c0ffee',
  sexual: { label: sexual },
  violence: { label: violence },
});

type Workflow = {
  tags?: string[];
  metadata?: Record<string, unknown>;
  steps?: Record<string, unknown>[];
};
const workflow = ({ output, ...over }: Workflow & { output?: unknown } = {}): Workflow => ({
  tags: ['rating-v2-shadow'],
  metadata: { imageId: ID },
  steps: [{ $type: 'imageScanning', status: 'succeeded', metadata: { imageId: ID }, output }],
  ...over,
});
const rated = (sexual = 'S2', violence = 'V1') =>
  workflow({ output: { ratingV2: ratingV2(sexual, violence) } });

// The provenance line each stored write logs; every other outcome logs none.
const writeLogs = () =>
  loggingMock.logToAxiom.mock.calls.filter(
    ([event]) => (event as { message?: unknown }).message === 'rating axes stored'
  );

const deliver = (data: Workflow | undefined) => {
  mockGetWorkflow.mockResolvedValue({ data });
  return processRatingV2ShadowCallback('wf-shadow');
};

describe('rating-v2 shadow callback — the write', () => {
  it('writes the axes and nothing else: nsfwLevel and scanJobs keep their values', async () => {
    await seed(stored({ sexual: 1, violence: 3, sexualHighWater: 3 }));

    expect(await deliver(rated())).toBe('written');

    const after = await row();
    expect(unpackNsfwAxes(after.nsfwAxes)).toEqual({
      sexual: 2,
      violence: 1,
      language: null,
      sexualHighWater: 3,
      moderator: false,
    });
    expect(after.nsfwLevel).toBe(NSFW_LEVEL);
    expect(after.scanJobs).toEqual(SCAN_JOBS);
    expect(inc).toHaveBeenCalledWith({ result: 'written' });
    expect(writeLogs()).toEqual([
      [
        {
          name: 'image-nsfw-axes',
          type: 'info',
          message: 'rating axes stored',
          imageId: ID,
          workflowId: 'wf-shadow',
          details: { modelRef: 'radio-alpha', checkpointSha256: 'c0ffee' },
        },
        'webhooks',
      ],
    ]);
  });

  it('raises the sexual high-water to the new level, and sets it on a row with no axes', async () => {
    await seed(null);
    await deliver(rated('S3'));
    expect(unpackNsfwAxes((await row()).nsfwAxes)?.sexualHighWater).toBe(3);

    await deliver(rated('S1'));
    expect(unpackNsfwAxes((await row()).nsfwAxes)).toMatchObject({
      sexual: 1,
      sexualHighWater: 3,
    });
  });

  it('keeps a moderator-set value whole', async () => {
    const moderator = stored({ sexual: 0, violence: 0, sexualHighWater: 1, moderator: true });
    await seed(moderator);

    await deliver(rated('S4', 'V4'));

    expect((await row()).nsfwAxes).toBe(moderator);
  });

  it('acknowledges a deleted image without writing', async () => {
    expect(await deliver(rated())).toBe('deleted_skip');
    expect(inc).toHaveBeenCalledWith({ result: 'deleted_skip' });
    expect(writeLogs()).toEqual([]);
  });
});

describe('rating-v2 shadow callback — no usable rating', () => {
  it.each([
    ['no output', undefined],
    ['no ratingV2', {}],
    ['a failed rating', { ratingV2: { ...ratingV2('S0'), status: 'error' } }],
    ['a malformed label', { ratingV2: ratingV2('S9') }],
    ['no sexual axis', { ratingV2: { ...ratingV2('S0'), sexual: undefined } }],
  ])('%s: writes nothing and counts no_rating', async (_, output) => {
    const before = stored({ sexual: 3, violence: 2, sexualHighWater: 3 });
    await seed(before);

    expect(await deliver(workflow({ output }))).toBe('no_rating');

    expect((await row()).nsfwAxes).toBe(before);
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    expect(inc).toHaveBeenCalledWith({ result: 'no_rating' });
    expect(writeLogs()).toEqual([]);
  });
});

describe('rating-v2 shadow callback — not a shadow scan of this image', () => {
  const step = (over: Record<string, unknown>) => [
    {
      $type: 'imageScanning',
      status: 'succeeded',
      metadata: { imageId: ID },
      output: { ratingV2: ratingV2('S4') },
      ...over,
    },
  ];
  it.each<[string, Workflow]>([
    ['no tags', { ...rated(), tags: undefined }],
    ['another tag', { ...rated(), tags: ['image-scan'] }],
    ['a step for another image', workflow({ steps: step({ metadata: { imageId: ID + 1 } }) })],
    ['a step with no imageId', workflow({ steps: step({ metadata: {} }) })],
    [
      'a string imageId on the workflow and its step',
      workflow({
        metadata: { imageId: String(ID) },
        steps: step({ metadata: { imageId: String(ID) } }),
      }),
    ],
    ['no imageId', { ...rated(), metadata: {} }],
    ['another step type', workflow({ steps: step({ $type: 'mediaHash' }) })],
    ['two steps', workflow({ steps: [...step({}), ...step({})] })],
  ])('%s: writes nothing', async (_, data) => {
    await seed(null);

    expect(await deliver(data)).toBe('mismatch');

    expect((await row()).nsfwAxes).toBeNull();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    expect(writeLogs()).toEqual([]);
  });

  it('writes nothing for a scan that did not succeed', async () => {
    await seed(null);
    expect(await deliver(workflow({ steps: step({ status: 'failed' }) }))).toBe('not_succeeded');
    expect((await row()).nsfwAxes).toBeNull();
  });
});

describe('rating-v2 shadow callback — failures', () => {
  it('throws on a failed read-back, so the orchestrator retries, and counts it', async () => {
    await expect(deliver(undefined)).rejects.toThrow('could not find workflow');
    expect(inc).toHaveBeenCalledWith({ result: 'error' });
  });

  it('acknowledges an unapplied nsfwAxes migration instead of retrying forever', async () => {
    dbMock.dbWrite.$executeRaw.mockRejectedValue(
      Object.assign(new Error('column "nsfwAxes" of relation "Image" does not exist'), {
        code: '42703',
      })
    );
    expect(await deliver(rated())).toBe('error');
    expect(inc).toHaveBeenCalledWith({ result: 'error' });
  });
});
