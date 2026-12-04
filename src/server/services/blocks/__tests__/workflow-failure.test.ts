import { describe, expect, it } from 'vitest';
import type { Workflow } from '@civitai/orchestration-client';
import {
  BLOCK_STEP_NAME,
  snapshotFromWorkflow,
  WORKFLOW_METADATA_BLOCK_STEPS_KEY,
} from '~/server/services/blocks/workflow.service';

/**
 * A workflow that fails in the orchestrator tells the app why: the snapshot's `error`
 * is the failing step's message when it is plain prose, and `errorCode` names the class.
 * Before this, a failed pass-through `videoGen` came back `failed` with no `error`.
 *
 * Fixtures follow where the orchestrator puts a step's message: `output.message` on
 * `videoGen` (with `externalTOSViolation` for a provider refusal), `output.errors` on
 * `imageGen`. Every snapshot the submit and the poll return is built by
 * `snapshotFromWorkflow`, so the two shapes below differ only in what the orchestrator
 * returns at each point.
 */

const TEST_OUTPUT_CEILING = { maxBrowsingLevel: 31, serving: false, mint: null };

const NO_PROVIDER =
  'No provider supports this job: no worker can load one or more of its resources or meet its requirements';
const GENERIC = 'The generation failed on Civitai (no reason was given)';

function workflow(steps: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) {
  return {
    id: 'wf-1',
    status: 'failed',
    createdAt: '2026-12-03T00:00:00Z',
    steps,
    ...over,
  } as unknown as Workflow;
}

/** A pass-through step, as the single-step submit names it. */
function passThroughVideo(status: string, output: Record<string, unknown> | undefined) {
  return {
    $type: 'videoGen',
    name: BLOCK_STEP_NAME,
    status,
    ...(output ? { output } : {}),
  };
}

const snapshot = (wf: Workflow) => snapshotFromWorkflow(wf, TEST_OUTPUT_CEILING);

describe('a failed workflow carries its step message to the app', () => {
  it.each([
    // The submit reply: the orchestrator failed the job before any provider was tried.
    ['submit reply', workflow([passThroughVideo('failed', { message: NO_PROVIDER })])],
    // A poll: the same failure read back later, with timestamps and a video slot.
    [
      'poll',
      workflow(
        [
          {
            ...passThroughVideo('failed', {
              video: { id: 'v', available: false, url: null },
              message: NO_PROVIDER,
            }),
            startedAt: '2026-12-03T00:00:00Z',
            completedAt: '2026-12-03T00:00:01Z',
          },
        ],
        { completedAt: '2026-12-03T00:00:01Z' }
      ),
    ],
  ])('a no-provider failure (%s) reaches `error` with `no_provider`', (_, wf) => {
    const result = snapshot(wf);
    expect(result.status).toBe('failed');
    expect(result.error).toBe(NO_PROVIDER);
    expect(result.errorCode).toBe('no_provider');
  });

  it('withholds a message that names an internal id, and says no reason was given', () => {
    const result = snapshot(
      workflow([
        {
          $type: 'imageGen',
          name: BLOCK_STEP_NAME,
          status: 'failed',
          output: { images: [], errors: ['Worker 4f8a2c9e1b7d4e6fa3c5b8d2e1f0a9c7 lost the job'] },
        },
      ])
    );
    expect(result.error).toBe(GENERIC);
    expect(result.errorCode).toBe('step_failed');
  });

  it.each([
    ['metadata.error', { error: 'Response status code does not indicate success: 503.' }],
    ['metadata.errors', { errors: ['Failed to load the model on the assigned worker.'] }],
  ])("never forwards a step's `%s`, which can hold the worker's raw error", (_, metadata) => {
    const result = snapshot(
      workflow(
        [
          {
            $type: 'chatCompletion',
            name: 'chat',
            status: 'failed',
            metadata: { ...metadata, error_code: 'job_failed' },
          },
        ],
        { metadata: { [WORKFLOW_METADATA_BLOCK_STEPS_KEY]: [{ name: 'chat' }] } }
      )
    );
    expect(result.error).toBe(GENERIC);
    expect(result.errorCode).toBe('step_failed');
    // The step's own `steps[].error` withholds it too.
    expect(result.steps).toEqual([expect.not.objectContaining({ error: expect.anything() })]);
    expect(result.steps?.[0].name).toBe('chat');
  });

  it('reads `output.errors`, and a message no row names is `step_failed`', () => {
    const result = snapshot(
      workflow([
        {
          $type: 'imageGen',
          name: BLOCK_STEP_NAME,
          status: 'failed',
          output: { images: [], errors: ['The source image could not be read.'] },
        },
      ])
    );
    expect(result.error).toBe('The source image could not be read.');
    expect(result.errorCode).toBe('step_failed');
  });

  it('an expired workflow is `timed_out`', () => {
    const result = snapshot(
      workflow([passThroughVideo('expired', undefined)], { status: 'expired' })
    );
    expect(result.status).toBe('expired');
    expect(result.error).toBe(GENERIC);
    expect(result.errorCode).toBe('timed_out');
  });

  it('a provider content refusal is `content_refused` and keeps its prose', () => {
    const result = snapshot(
      workflow([
        passThroughVideo('failed', {
          externalTOSViolation: true,
          message: 'The request was rejected by the provider content policy.',
        }),
      ])
    );
    expect(result.error).toBe('The request was rejected by the provider content policy.');
    expect(result.errorCode).toBe('content_refused');
  });

  it("a `kind:'workflow'` submit keeps each step's own error beside the workflow's", () => {
    const result = snapshot(
      workflow(
        [
          { $type: 'imageGen', name: 'gen', status: 'succeeded', output: { images: [] } },
          {
            $type: 'videoGen',
            name: 'clip',
            status: 'failed',
            output: { message: NO_PROVIDER },
          },
          { $type: 'echo', name: 'after', status: 'canceled' },
        ],
        {
          metadata: {
            [WORKFLOW_METADATA_BLOCK_STEPS_KEY]: [
              { name: 'gen' },
              { name: 'clip' },
              { name: 'after' },
            ],
          },
        }
      )
    );
    expect(result.error).toBe(NO_PROVIDER);
    expect(result.errorCode).toBe('no_provider');
    expect(result.steps?.map((s) => [s.name, s.error])).toEqual([
      ['gen', undefined],
      ['clip', NO_PROVIDER],
      ['after', undefined],
    ]);
  });

  it('a succeeded or canceled workflow has no `error`', () => {
    for (const status of ['succeeded', 'canceled']) {
      const result = snapshot(
        workflow([passThroughVideo(status, { message: 'not an error' })], { status })
      );
      expect(result.status).toBe(status);
      expect(result).not.toHaveProperty('error');
      expect(result).not.toHaveProperty('errorCode');
    }
  });
});
