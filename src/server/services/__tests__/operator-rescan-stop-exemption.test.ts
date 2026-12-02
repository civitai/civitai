import { beforeEach, describe, expect, it, vi } from 'vitest';
import { submitWorkflow } from '@civitai/orchestration-client';
import type * as FliptClient from '~/server/flipt/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { rescanImageById } from '~/server/services/image-rescan.service';
import { ingestImageById } from '~/server/services/image.service';

/**
 * A moderator's rescan reaches the orchestrator past the unmeasured-video resubmit stop: the
 * operator flag survives rescanImageById -> ingestImageById -> ingestImage ->
 * createImageIngestionRequest. Only the orchestrator submit (and its probe) is faked.
 */

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async (flag: string) => flag === 'video-scan-spread-frames'),
}));

const VIDEO_ID = 9101;

beforeEach(() => {
  vi.mocked(submitWorkflow)
    .mockReset()
    .mockResolvedValue({
      data: { id: 'wf-1' },
      response: { status: 200, headers: new Headers() },
    } as never);
  // The image row, then its tags.
  vi.mocked(dbMock.dbWrite.$queryRaw)
    .mockReset()
    .mockResolvedValueOnce([
      {
        id: VIDEO_ID,
        url: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/clip.mp4',
        type: 'video',
        width: 640,
        height: 360,
        prompt: null,
      },
    ] as never)
    .mockResolvedValue([] as never);
  // No reported length, three failed attempts: the resubmit stop applies to anyone else.
  vi.mocked(dbMock.dbWrite.image.findUnique).mockResolvedValue({
    metadata: {},
    scanJobs: { retryCount: 3 },
  } as never);
});

const submittedExtractions = () =>
  (
    vi.mocked(submitWorkflow).mock.calls[0][0] as unknown as {
      body: { steps: { $type: string; name: string }[] };
    }
  ).body.steps
    .filter((step) => step.$type === 'videoFrameExtraction')
    .map((step) => step.name);

describe("a moderator's rescan of an unmeasured video at retry 3", () => {
  it('reaches the orchestrator with full coverage', async () => {
    await rescanImageById({ id: VIDEO_ID, csamReview: true });

    expect(submitWorkflow).toHaveBeenCalledTimes(1);
    expect(submittedExtractions()).toEqual([
      'videoFrames',
      'videoFramesSpread',
      'videoFramesCoverage',
    ]);
  });

  it('CONTROL: the same ingest without the moderator is not submitted', async () => {
    await ingestImageById({ id: VIDEO_ID });

    expect(submitWorkflow).not.toHaveBeenCalled();
  });
});
