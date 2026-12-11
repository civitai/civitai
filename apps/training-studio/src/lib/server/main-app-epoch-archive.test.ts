import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArchiveRejectedError,
  NothingToArchiveError,
  RunNotFoundError,
} from '$lib/orchestrator-core';
import { TRAINING_RUN_WITHHELD_CODE } from '@civitai/shared/training-options';
import { archiveRefusal, MainAppRefusalError, mainAppEpochArchive } from './main-app-epoch-archive';
import { RunWithheldError } from './withheld';

const parts = [
  {
    archiveName: 'run-checkpoints.zip',
    entries: [{ blobId: 'ckpt-1', fileName: 'run-e1.safetensors' }],
  },
];

function answer(status: number, body: unknown) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('mainAppEpochArchive', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks the main app to zip the run as the caller, never with the user's orchestrator token", async () => {
    const fetch = answer(200, [{ url: 'https://o/zip', archiveName: 'run-checkpoints.zip' }]);
    const archive = mainAppEpochArchive('civ-token=x')!;
    await expect(archive('wf-1', parts)).resolves.toEqual([
      { url: 'https://o/zip', archiveName: 'run-checkpoints.zip' },
    ]);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://civitai.com/api/training-studio/epoch-archive');
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { cookie: 'civ-token=x' },
    });
    expect(JSON.parse(init.body as string)).toEqual({ workflowId: 'wf-1', parts });
  });

  it("maps the main app's refusals to the route's errors", async () => {
    answer(400, { error: 'Only checkpoints this training run produced can be archived.' });
    await expect(mainAppEpochArchive('')!('wf-1', parts)).rejects.toBeInstanceOf(
      ArchiveRejectedError
    );
    answer(404, { error: 'Training not found' });
    await expect(mainAppEpochArchive('')!('wf-1', parts)).rejects.toBeInstanceOf(RunNotFoundError);
    answer(403, {
      error: "This training's files aren't available.",
      code: TRAINING_RUN_WITHHELD_CODE,
    });
    await expect(mainAppEpochArchive('')!('wf-1', parts)).rejects.toBeInstanceOf(RunWithheldError);
    // An outage is a retryable failure, never a refusal, a missing run or a withheld one.
    for (const status of [500, 502, 503]) {
      answer(status, {});
      const err = await mainAppEpochArchive('')!('wf-1', parts).catch((e: unknown) => e);
      expect(err, String(status)).toBeInstanceOf(Error);
      for (const refusal of [ArchiveRejectedError, RunNotFoundError, RunWithheldError])
        expect(err, String(status)).not.toBeInstanceOf(refusal);
    }
  });

  it("shows an access gate's or the rate limit's own message, never 'withheld'", async () => {
    const cases: Array<[number, object, string]> = [
      [403, { error: 'Please verify your email first' }, 'Please verify your email first'],
      // handleEndpointError's pass-through 4xx carries only `message`.
      [403, { message: 'Your account is muted' }, 'Your account is muted'],
      [
        429,
        { error: "You're doing that too much", message: "You're doing that too much" },
        "You're doing that too much",
      ],
    ];
    for (const [status, body, message] of cases) {
      answer(status, body);
      const err = await mainAppEpochArchive('')!('wf-1', parts).catch((e: unknown) => e);
      expect(err, message).toBeInstanceOf(MainAppRefusalError);
      expect(err, message).toMatchObject({ status, message });
      expect(err, message).not.toBeInstanceOf(RunWithheldError);
    }
  });

  it('has nothing to send in the dev-login preview, which has no session', () => {
    expect(mainAppEpochArchive(null)).toBeNull();
  });
});

describe('archiveRefusal', () => {
  it('answers each refusal with its status and the user-facing message', () => {
    expect(
      archiveRefusal(new MainAppRefusalError(403, 'Please verify your email first'), 'weights')
    ).toEqual({ status: 403, message: 'Please verify your email first' });
    expect(
      archiveRefusal(new MainAppRefusalError(429, "You're doing that too much"), 'weights')
    ).toEqual({ status: 429, message: "You're doing that too much" });
    expect(archiveRefusal(new RunWithheldError(), 'weights')).toEqual({
      status: 403,
      message: 'This training is not available.',
    });
    expect(archiveRefusal(new RunNotFoundError('x'), 'weights')).toMatchObject({ status: 404 });
    expect(archiveRefusal(new NothingToArchiveError(), 'weights')).toMatchObject({ status: 409 });
    expect(archiveRefusal(new ArchiveRejectedError('x'), 'weights')).toMatchObject({ status: 400 });
  });

  it('leaves an outage to the retryable 502', () => {
    expect(archiveRefusal(new Error('archive failed: status 503'), 'weights')).toBeNull();
  });
});
