import { TRPCError } from '@trpc/server';
import { describe, expect, it, vi } from 'vitest';
import { TRAINING_RUN_WITHHELD_CODE } from '@civitai/shared/training-options';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import {
  archiveForSessionUser,
  claimArchiveAttempts,
  createStudioEpochArchive,
  isWithheldVia,
  STUDIO_EPOCH_ARCHIVE_RATE_LIMIT,
  TrainingRunWithheldError,
  withheldRefusalBody,
} from '~/server/services/training-studio-epoch-archive.service';
import { studioEpochArchiveSchema } from '~/server/schema/training-studio-epoch-archive.schema';

/**
 * The archive step runs on the site's orchestrator credential, which can archive any blob, so the
 * only limit is here: the caller's own training run, and only the checkpoints it produced.
 */

const epoch = (n: number, id: string, available = true) => ({
  epochNumber: n,
  model: { id, available },
  samples: [{ id: `sample-${n}.jpeg`, available: true }],
});
const trainingRun = {
  tags: ['civitai', 'training'],
  steps: [
    {
      $type: 'training',
      output: { epochs: [epoch(1, 'ckpt-1.safetensors'), epoch(2, 'ckpt-2.safetensors')] },
    },
  ],
};
const part = (...blobIds: string[]) => ({
  archiveName: 'run-checkpoints.zip',
  entries: blobIds.map((blobId) => ({ blobId, fileName: `${blobId}` })),
});

function setup(workflow: object | undefined, withheld = false) {
  const archive = vi.fn(async ({ archiveName }: { archiveName?: string }) => ({
    url: `https://orchestration/${archiveName}`,
    entryCount: 1,
  }));
  const readWorkflow = vi.fn(async () => workflow);
  const isWithheld = vi.fn(async () => withheld);
  const run = (parts: ReturnType<typeof part>[], isModerator = false) =>
    createStudioEpochArchive(
      { userId: 7, workflowId: 'wf-1', parts, isModerator },
      { readWorkflow, isWithheld, archive: archive as never }
    );
  return { archive, readWorkflow, isWithheld, run };
}

describe('createStudioEpochArchive', () => {
  it("zips the caller's own run's checkpoints, read with the caller's token", async () => {
    const { archive, readWorkflow, run } = setup(trainingRun);
    const result = await run([part('ckpt-1.safetensors', 'ckpt-2.safetensors')]);

    expect(readWorkflow).toHaveBeenCalledWith(7, 'wf-1');
    expect(archive).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledWith({
      archiveName: 'run-checkpoints.zip',
      entries: [
        { blobId: 'ckpt-1.safetensors', fileName: 'ckpt-1.safetensors' },
        { blobId: 'ckpt-2.safetensors', fileName: 'ckpt-2.safetensors' },
      ],
    });
    expect(result).toEqual([
      {
        url: 'https://orchestration/run-checkpoints.zip',
        entryCount: 1,
        archiveName: 'run-checkpoints.zip',
      },
    ]);
  });

  it('answers a run the caller does not own as missing, before any archive', async () => {
    const { archive, run } = setup(undefined);
    await expect(run([part('ckpt-1.safetensors')])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(archive).not.toHaveBeenCalled();
  });

  it('refuses a workflow that is not a training run', async () => {
    // Same output shape, so only the training check can refuse it.
    const { archive, run } = setup({ ...trainingRun, tags: ['civitai', 'gen'] });
    await expect(run([part('ckpt-1.safetensors')])).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const notTrainingStep = setup({
      tags: ['training'],
      steps: [{ ...trainingRun.steps[0], $type: 'textToImage' }],
    });
    await expect(notTrainingStep.run([part('ckpt-1.safetensors')])).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(archive).not.toHaveBeenCalled();
    expect(notTrainingStep.archive).not.toHaveBeenCalled();
  });

  it('refuses a checkpoint repeated within or across parts', async () => {
    for (const parts of [
      [part('ckpt-1.safetensors', 'ckpt-1.safetensors')],
      [part('ckpt-1.safetensors'), part('ckpt-1.safetensors')],
    ]) {
      const { archive, run } = setup(trainingRun);
      await expect(run(parts)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(archive).not.toHaveBeenCalled();
    }
  });

  it('refuses any blob the run did not produce as a checkpoint', async () => {
    const run = { ...trainingRun };
    run.steps = [
      {
        $type: 'training',
        output: {
          epochs: [epoch(1, 'ckpt-1.safetensors'), epoch(2, 'ckpt-2.safetensors', false)],
        },
      },
    ];
    for (const foreign of ['someone-elses.safetensors', 'sample-1.jpeg', 'ckpt-2.safetensors']) {
      const { archive, run: archiveRun } = setup(run);
      await expect(
        archiveRun([part('ckpt-1.safetensors'), part(foreign)]),
        foreign
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      // Refused before the first part is built, not partway through.
      expect(archive, foreign).not.toHaveBeenCalled();
    }
  });
});

describe('a withheld run', () => {
  it('refuses a taken-down, deleted or weights-locked run its checkpoints', async () => {
    const { archive, isWithheld, run } = setup(trainingRun, true);
    // The endpoint answers only this error with the withheld code the Studio keys on.
    const err = await run([part('ckpt-1.safetensors')]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrainingRunWithheldError);
    expect(err).toMatchObject({ code: 'FORBIDDEN' });
    expect(isWithheld).toHaveBeenCalledWith(7, 'wf-1', false);
    expect(archive).not.toHaveBeenCalled();
  });

  it("asks a moderator's check with the moderator flag, and still refuses what it withholds", async () => {
    const { archive, isWithheld, run } = setup(trainingRun, true);
    const err = await run([part('ckpt-1.safetensors')], true).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrainingRunWithheldError);
    expect(err).toMatchObject({ code: 'FORBIDDEN' });
    expect(isWithheld).toHaveBeenCalledWith(7, 'wf-1', true);
    expect(archive).not.toHaveBeenCalled();
  });
});

describe('the endpoint for the session user', () => {
  const deps = () => ({
    readWorkflow: vi.fn(async () => trainingRun),
    isWithheld: vi.fn(async () => false),
    archive: vi.fn(async () => ({ url: 'u', entryCount: 1 })) as never,
  });
  const record = vi.fn(async () => undefined);
  const claim = vi.fn(async () => record);
  // A request that claims moderator status for itself.
  const input = {
    workflowId: 'wf-1',
    parts: [part('ckpt-1.safetensors'), part('ckpt-2.safetensors')],
    isModerator: true,
  } as never;

  it('takes moderator status from the session, never the request', async () => {
    const user = deps();
    await archiveForSessionUser({ id: 7 }, input, claim, user);
    expect(user.isWithheld).toHaveBeenCalledWith(7, 'wf-1', false);

    const mod = deps();
    await archiveForSessionUser({ id: 7, isModerator: true }, input, claim, mod);
    expect(mod.isWithheld).toHaveBeenCalledWith(7, 'wf-1', true);
  });

  it('claims one rate-limit attempt per part before any archive', async () => {
    claim.mockClear();
    const d = deps();
    await archiveForSessionUser({ id: 7 }, input, claim, d);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(claim.mock.invocationCallOrder[1]).toBeLessThan(
      (d.archive as unknown as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    );
  });
});

describe('an epoch the run never marked available', () => {
  it('is refused, though the shared rule would count it', async () => {
    const run = {
      tags: ['training'],
      steps: [
        { $type: 'training', output: { epochs: [{ epochNumber: 1, model: { id: 'ckpt-u' } }] } },
      ],
    };
    const { archive, run: archiveRun } = setup(run);
    await expect(archiveRun([part('ckpt-u')])).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(archive).not.toHaveBeenCalled();
  });
});

describe("the endpoint's withheld body", () => {
  it('carries the withheld code only for a withheld run', () => {
    expect(withheldRefusalBody(new TrainingRunWithheldError())).toMatchObject({
      code: TRAINING_RUN_WITHHELD_CODE,
    });
    // An access-gate or other FORBIDDEN goes through handleEndpointError, without the code.
    expect(withheldRefusalBody(new TRPCError({ code: 'FORBIDDEN', message: 'x' }))).toBeNull();
  });
});

describe('the default withheld check', () => {
  it('holds a moderator to the weights lock only, and anyone else to takedowns too', async () => {
    const withheldIds = vi.fn(async (_u: number, ids: string[]) => ids);
    const isWithheld = isWithheldVia(withheldIds as never);

    expect(await isWithheld(7, 'wf-1', true)).toBe(true);
    expect(withheldIds).toHaveBeenLastCalledWith(7, ['wf-1'], { lockedOnly: true });
    expect(await isWithheld(7, 'wf-1', false)).toBe(true);
    expect(withheldIds).toHaveBeenLastCalledWith(7, ['wf-1'], { lockedOnly: false });
  });
});

describe('the rate limit', () => {
  it('counts one attempt per part, and stops at the refused one', async () => {
    let left = 3;
    const recorded: number[] = [];
    const claim = vi.fn(async () => {
      if (left === 0) throw new Error('TOO_MANY_REQUESTS');
      left--;
      return async () => recorded.push(left);
    });
    await claimArchiveAttempts(2, claim);
    expect(recorded).toHaveLength(2);
    await expect(claimArchiveAttempts(10, claim)).rejects.toThrow('TOO_MANY_REQUESTS');
    expect(claim).toHaveBeenCalledTimes(4);
    expect(recorded).toHaveLength(3);
  });

  it('is a bucket claimRateLimitAttempt accepts', async () => {
    // A key that isn't the rules' own bucket throws before counting, failing every request.
    await expect(
      claimRateLimitAttempt({
        rules: STUDIO_EPOCH_ARCHIVE_RATE_LIMIT.rules,
        keyName: STUDIO_EPOCH_ARCHIVE_RATE_LIMIT.key,
        user: undefined,
        req: { headers: {} } as never,
      })
    ).resolves.toBeDefined();
  });
});

describe('studioEpochArchiveSchema', () => {
  it("refuses a workflow id outside the Studio's run-id charset", () => {
    for (const workflowId of ['wf/../x', 'wf 1', 'wf?x=1', ''])
      expect(
        studioEpochArchiveSchema.safeParse({ workflowId, parts: [part('ckpt-1.safetensors')] })
          .success,
        workflowId
      ).toBe(false);
  });

  it('takes a run and archive parts, never a step or another credential', () => {
    const parsed = studioEpochArchiveSchema.parse({
      workflowId: 'wf-1',
      parts: [part('ckpt-1.safetensors')],
      steps: [{ $type: 'textToImage' }],
      token: 'x',
    });
    expect(Object.keys(parsed).sort()).toEqual(['parts', 'workflowId']);
    expect(
      studioEpochArchiveSchema.safeParse({
        workflowId: 'wf-1',
        parts: [{ archiveName: 'a.zip', entries: [{ blobId: 'b', fileName: '../b' }] }],
      }).success
    ).toBe(false);
  });
});
