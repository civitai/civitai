import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRAINING_RUN_WITHHELD_CODE } from '@civitai/shared/training-options';
import type * as EpochArchiveService from '~/server/services/training-studio-epoch-archive.service';
import type * as EndpointHelpers from '~/server/utils/endpoint-helpers';

/** The Studio's download-all endpoint: the Studio tells a withheld run from any other 403 by the
 *  `code` only this endpoint puts on the wire. */

const service = vi.hoisted(() => ({ archive: vi.fn() }));
vi.mock('~/server/services/training-studio-epoch-archive.service', async (importOriginal) => {
  const actual = await importOriginal<typeof EpochArchiveService>();
  return {
    STUDIO_EPOCH_ARCHIVE_RATE_LIMIT: actual.STUDIO_EPOCH_ARCHIVE_RATE_LIMIT,
    TrainingRunWithheldError: actual.TrainingRunWithheldError,
    archiveForSessionUser: service.archive,
  };
});
vi.mock('~/server/utils/rate-limit-bucket', () => ({ claimRateLimitAttempt: vi.fn() }));
vi.mock('~/server/utils/training-studio-access', () => ({
  allowTrainingStudio: vi.fn(async () => true),
}));
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  handleEndpointError: (await importOriginal<typeof EndpointHelpers>()).handleEndpointError,
  AuthedEndpoint:
    (handler: (req: unknown, res: unknown, user: { id: number }) => unknown) =>
    (req: unknown, res: unknown) =>
      handler(req, res, { id: 7 }),
}));

import handler from '~/pages/api/training-studio/epoch-archive';
import { TrainingRunWithheldError } from '~/server/services/training-studio-epoch-archive.service';

const body = {
  workflowId: 'wf-1',
  parts: [
    {
      archiveName: 'run-checkpoints.zip',
      entries: [{ blobId: 'ckpt-1', fileName: 'run-e1.safetensors' }],
    },
  ],
};

async function call() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      this.body = data;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
  };
  await (handler as unknown as (req: unknown, r: typeof res) => Promise<unknown>)(
    { method: 'POST', query: {}, body },
    res
  );
  return res;
}

describe('/api/training-studio/epoch-archive', () => {
  beforeEach(() => service.archive.mockReset());

  it('answers a withheld run 403 with the withheld code', async () => {
    service.archive.mockRejectedValueOnce(new TrainingRunWithheldError());
    const res = await call();
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: TRAINING_RUN_WITHHELD_CODE });
  });

  it('answers any other refusal without the withheld code', async () => {
    service.archive.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Something else' })
    );
    const res = await call();
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toMatchObject({ code: TRAINING_RUN_WITHHELD_CODE });
  });
});
