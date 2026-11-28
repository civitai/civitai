import { NsfwLevel } from '@civitai/orchestration-client';
import { describe, expect, it } from 'vitest';
import { AVATAR_WORKFLOW } from '~/shared/constants/avatar-styles.constants';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import {
  resolvePostableOutput,
  toServerWorkflowData,
} from '~/server/services/orchestrator/postable-output';

type Output = Record<string, unknown>;

/** One succeeded step whose output `b` is shaped by `output`, made by `workflow`. */
function workflowWith({
  output = {},
  workflow = 'txt2img',
  stepType = 'imageGen',
  stepMetadata = {},
  allowMatureContent = true,
  extraSteps = [],
}: {
  output?: Output;
  workflow?: string;
  stepType?: string;
  stepMetadata?: Record<string, unknown>;
  allowMatureContent?: boolean;
  extraSteps?: Record<string, unknown>[];
}) {
  return {
    id: 'wf-1',
    status: 'succeeded',
    allowMatureContent,
    metadata: { params: { workflow }, resources: [] },
    steps: [
      {
        $type: stepType,
        name: 'a',
        status: 'succeeded',
        metadata: { params: {}, ...stepMetadata },
        output: [
          {
            type: stepType === 'videoGen' ? 'video' : 'image',
            id: 'b',
            url: 'https://orchestration.civitai.com/v2/consumer/blobs/b',
            available: true,
            nsfwLevel: NsfwLevel.PG,
            width: 512,
            height: 768,
            ...output,
          },
        ],
      },
      ...extraSteps,
    ],
  } as never;
}

const resolve = (args: Parameters<typeof workflowWith>[0], domain: ColorDomain = 'blue') =>
  resolvePostableOutput(toServerWorkflowData(workflowWith(args), domain), 'b');

describe('resolvePostableOutput', () => {
  it('returns a landed, rated, unblocked image or video of a generator workflow', () => {
    const image = resolve({});
    expect(image.ok && image.output.blob.url).toBe(
      'https://orchestration.civitai.com/v2/consumer/blobs/b'
    );
    const video = resolve({ stepType: 'videoGen', workflow: 'txt2vid' });
    expect(video.ok && video.output.blob.type).toBe('video');
  });

  // Lane 4's states: each was postable through `canUse('post')` alone.
  it.each([
    ['blocked by the orchestrator', { output: { blockedReason: 'NSFWLevel' } }, 'blue'],
    ['not available', { output: { available: false } }, 'blue'],
    [
      'mature, mature content off (canUpgrade)',
      { output: { nsfwLevel: NsfwLevel.X }, allowMatureContent: false },
      'blue',
    ],
    [
      'mature on the green domain (siteRestricted)',
      { output: { nsfwLevel: NsfwLevel.R } },
      'green',
    ],
    ['hidden by its owner', { stepMetadata: { output: { b: { hidden: true } } } }, 'blue'],
    [
      'an intermediate step (suppressOutput)',
      {
        stepMetadata: { suppressOutput: true },
        extraSteps: [{ $type: 'imageGen', name: 'z', status: 'succeeded', output: [] }],
      },
      'blue',
    ],
    ['from a workflow whose outputs cannot be posted', { workflow: AVATAR_WORKFLOW }, 'blue'],
  ] as const)('refuses an output %s', (_, args, domain) => {
    const result = resolve(args as never, domain as ColorDomain);
    expect(result).toMatchObject({ ok: false, cause: 'not-postable' });
  });

  // An audio step can emit a VideoBlob (a song with its cover), so the blob type alone lets it by.
  it('refuses an audio output, even one carried in a video blob', () => {
    for (const type of ['audio', 'video']) {
      const result = resolve({ stepType: 'aceStepAudio', workflow: 'txt2music', output: { type } });
      expect(result).toMatchObject({ ok: false, cause: 'not-postable' });
    }
  });

  it('holds an output that is not rated yet', () => {
    expect(resolve({ output: { nsfwLevel: undefined } })).toMatchObject({
      ok: false,
      cause: 'pending-rating',
    });
  });

  it('leaves a workflow with no config to the browser path', () => {
    expect(resolve({ workflow: 'textToImage' })).toMatchObject({
      ok: false,
      cause: 'unsupported-workflow',
    });
  });

  it('does not find an id the workflow does not have', () => {
    const result = resolvePostableOutput(toServerWorkflowData(workflowWith({}), 'blue'), 'other');
    expect(result).toMatchObject({ ok: false, cause: 'not-found' });
  });
});
