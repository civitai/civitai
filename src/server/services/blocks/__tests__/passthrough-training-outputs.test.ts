import { describe, expect, it, vi } from 'vitest';
import type {
  Blob,
  ImageResourceTrainingOutput,
  TrainingOutput,
  Workflow,
} from '@civitai/orchestration-client';
import type * as CoverageSource from '~/server/services/generation/coverage-source';

/**
 * A pass-through `training` / `imageResourceTraining` step (civitai-app-starters#541).
 *
 * 🔴 THE NEGATIVE PROPERTY IS THE POINT: the trained checkpoint must reach the
 * block on NO channel — not `imageUrls`, not `stepOutputs`, not
 * `AppWorkflow.images` — while the epoch SAMPLE images still reach `imageUrls`.
 * Each checkpoint url / name below is distinct from every sample url, so a
 * `not.toContain` cannot pass by the two coinciding.
 */

vi.mock('~/server/services/generation/coverage-source', async (importOriginal) => ({
  ...(await importOriginal<typeof CoverageSource>()),
  nextCoverageEnabled: async () => false,
}));

import { BLOCK_STEP_NAME, projectAppWorkflow, snapshotFromWorkflow } from '../workflow.service';

/** Every browsing level, so no fixture output is above the ceiling. */
const TEST_OUTPUT_CEILING = { maxBrowsingLevel: 31, serving: false, mint: null };

const CKPT_1 = 'https://blobs.example/ckpt-epoch-1.safetensors';
const CKPT_2 = 'https://blobs.example/ckpt-epoch-2.safetensors';
const CKPT_3_PENDING = 'https://blobs.example/ckpt-epoch-3-pending.safetensors';
const SAMPLE_1A = 'https://blobs.example/sample-1a.jpeg';
const SAMPLE_1B = 'https://blobs.example/sample-1b.jpeg';
const SAMPLE_2A = 'https://blobs.example/sample-2a.jpeg';

// A checkpoint blob arrives as `type: 'model'`, which the client's `Blob` union does not list.
function blob(url: string, available = true, type: Blob['type'] | 'model' = 'image'): Blob {
  return {
    type,
    id: url.split('/').pop() as string,
    available,
    url,
    ...(type === 'image' ? { nsfwLevel: 'pg' } : {}),
    urlExpiresAt: '2026-10-06T00:00:00Z',
    jobId: 'job_1',
    nsfwLevel: 'pg',
  } as Blob;
}

/** A realistic AI-Toolkit `TrainingOutput`: two finished epochs and one still uploading. */
function trainingOutput(): TrainingOutput {
  return {
    moderationStatus: 'approved',
    epochs: [
      {
        epochNumber: 1,
        model: blob(CKPT_1, true, 'model'),
        samples: [blob(SAMPLE_1A), blob(SAMPLE_1B)],
      },
      { epochNumber: 2, model: blob(CKPT_2, true, 'model'), samples: [blob(SAMPLE_2A)] },
      { epochNumber: 3, model: blob(CKPT_3_PENDING, false, 'model'), samples: [] },
    ],
  };
}

const LEGACY_CKPT_URL = 'https://blobs.example/legacy-epoch-5.safetensors?sig=abc';
const LEGACY_CKPT_NAME = 'legacy-lora_epoch_5.safetensors';
// The main app renders `sampleImages` entries as image urls (`TrainingSelectFile`).
const LEGACY_SAMPLE_URL = 'https://blobs.example/legacy-epoch-5-sample-0.jpeg';

/** A realistic legacy `ImageResourceTrainingOutput`: checkpoints are PLAIN STRINGS. */
function imageResourceTrainingOutput(): ImageResourceTrainingOutput {
  return {
    moderationStatus: 'approved',
    epochs: [
      {
        epochNumber: 5,
        blobName: LEGACY_CKPT_NAME,
        blobSize: 228_458_712,
        // '' is a failed sample's slot (see `sampleSlotUrl`), not an image.
        sampleImages: ['', LEGACY_SAMPLE_URL],
        blobUrl: LEGACY_CKPT_URL,
      },
      // Not uploaded yet: no url, so no epoch to hand the wizard.
      {
        epochNumber: 6,
        blobName: 'legacy-lora_epoch_6.safetensors',
        sampleImages: [],
        blobUrl: '',
      },
    ],
    sampleImagesPrompts: ['a photo of sks dog'],
    storedAsAssets: false,
    eta: 0,
  };
}

function workflow(
  $type: string,
  output: unknown,
  extra: { name?: string; metadata?: Record<string, unknown> } = {}
): Workflow {
  return {
    id: 'wf_train_1',
    status: 'succeeded',
    createdAt: '2026-10-05T00:00:00Z',
    cost: { total: 500 },
    ...(extra.metadata ? { metadata: extra.metadata } : {}),
    steps: [{ $type, name: extra.name ?? BLOCK_STEP_NAME, output }],
  } as unknown as Workflow;
}

describe('pass-through `training` step — the checkpoint never rides out', () => {
  it('puts ONLY the epoch samples on imageUrls', () => {
    const snap = snapshotFromWorkflow(workflow('training', trainingOutput()), TEST_OUTPUT_CEILING);
    expect(snap.imageUrls).toEqual([SAMPLE_1A, SAMPLE_1B, SAMPLE_2A]);
  });

  it('carries no checkpoint url anywhere in the snapshot, the pending one included', () => {
    const wire = JSON.stringify(
      snapshotFromWorkflow(workflow('training', trainingOutput()), TEST_OUTPUT_CEILING)
    );
    for (const url of [CKPT_1, CKPT_2, CKPT_3_PENDING]) expect(wire).not.toContain(url);
  });

  it('keeps the rest of the epoch in stepOutputs, minus `model`', () => {
    const snap = snapshotFromWorkflow(workflow('training', trainingOutput()), TEST_OUTPUT_CEILING);
    expect(snap.stepOutputs).toEqual([
      {
        $type: 'training',
        output: {
          moderationStatus: 'approved',
          epochs: [
            { epochNumber: 1, samples: [] },
            { epochNumber: 2, samples: [] },
            { epochNumber: 3, samples: [] },
          ],
        },
      },
    ]);
  });

  it('keeps the checkpoint out of AppWorkflow.images (the publish path)', () => {
    const projected = projectAppWorkflow(
      workflow('training', trainingOutput()),
      TEST_OUTPUT_CEILING
    );
    expect(projected.images.map((i) => i.url)).toEqual([SAMPLE_1A, SAMPLE_1B, SAMPLE_2A]);
    expect(JSON.stringify(projected)).not.toContain('.safetensors');
  });
});

describe('pass-through `imageResourceTraining` step — the plain-string checkpoint', () => {
  it('drops the checkpoint, restricts the never-rated sample urls, and forwards the rest', () => {
    const snap = snapshotFromWorkflow(
      workflow('imageResourceTraining', imageResourceTrainingOutput()),
      TEST_OUTPUT_CEILING
    );
    const wire = JSON.stringify(snap);
    expect(wire).not.toContain(LEGACY_CKPT_URL);
    expect(wire).not.toContain(LEGACY_CKPT_NAME);
    expect(snap.stepOutputs).toEqual([
      {
        $type: 'imageResourceTraining',
        output: {
          moderationStatus: 'approved',
          epochs: [{ epochNumber: 5, blobSize: 228_458_712 }, { epochNumber: 6 }],
          sampleImagesPrompts: ['a photo of sks dog'],
          storedAsAssets: false,
          eta: 0,
        },
      },
    ]);
    expect(snap.outputs).toStrictEqual([{ restricted: true, reason: 'unrated' }]);
    expect(wire).not.toContain(LEGACY_SAMPLE_URL);
  });

  it('never surfaces the never-rated samples or the checkpoint on AppWorkflow.images (the publish path)', () => {
    const projected = projectAppWorkflow(
      workflow('imageResourceTraining', imageResourceTrainingOutput()),
      TEST_OUTPUT_CEILING
    );
    expect(projected.images).toEqual([]);
    expect(JSON.stringify(projected)).not.toContain(LEGACY_CKPT_URL);
  });
});

describe('trainedEpochs', () => {
  it('lists the training epochs whose checkpoint is available, skipping the pending one', () => {
    const snap = snapshotFromWorkflow(workflow('training', trainingOutput()), TEST_OUTPUT_CEILING);
    expect(snap.trainedEpochs).toEqual([
      { $type: 'training', epochNumber: 1 },
      { $type: 'training', epochNumber: 2 },
    ]);
  });

  it('lists the imageResourceTraining epochs that have a checkpoint url', () => {
    const snap = snapshotFromWorkflow(
      workflow('imageResourceTraining', imageResourceTrainingOutput()),
      TEST_OUTPUT_CEILING
    );
    expect(snap.trainedEpochs).toEqual([{ $type: 'imageResourceTraining', epochNumber: 5 }]);
  });

  it('is OMITTED for a training step with no ready checkpoint yet', () => {
    const snap = snapshotFromWorkflow(
      workflow('training', {
        moderationStatus: 'approved',
        epochs: [{ epochNumber: 1, model: blob(CKPT_3_PENDING, false, 'model'), samples: [] }],
      }),
      TEST_OUTPUT_CEILING
    );
    expect(snap).not.toHaveProperty('trainedEpochs');
  });

  // A non-training `$type` with the SAME output shape: the rule is keyed on the
  // `$type`, so its `model` blob still takes the generic route — the control
  // that shows the training rule is not a general strip.
  it('is OMITTED, and nothing is dropped, for a non-training $type with the same shape', () => {
    const snap = snapshotFromWorkflow(
      workflow('imageBackgroundRemoval', trainingOutput()),
      TEST_OUTPUT_CEILING
    );
    expect(snap).not.toHaveProperty('trainedEpochs');
    // Every position is kept; a `model` blob is not a media type, so it carries no url.
    expect(snap.outputs).toHaveLength(5);
    expect(snap.outputs?.filter((o) => 'restricted' in o)).toStrictEqual([
      { restricted: true, reason: 'unrecognised_url' },
      { restricted: true, reason: 'unrecognised_url' },
    ]);
    expect(snap.imageUrls).toEqual([SAMPLE_1A, SAMPLE_1B, SAMPLE_2A]);
  });

  it('is OMITTED for a training step this bridge did not submit', () => {
    const snap = snapshotFromWorkflow(
      workflow('training', trainingOutput(), { name: 'other' }),
      TEST_OUTPUT_CEILING
    );
    expect(snap).not.toHaveProperty('trainedEpochs');
    expect(snap.imageUrls).toBeUndefined();
  });

  it.each(['evaluating', 'underReview', 'UnderReview', 'rejected', undefined])(
    'is OMITTED, and no sample surfaces, when the run moderationStatus is %s',
    (moderationStatus) => {
      const snap = snapshotFromWorkflow(
        workflow('training', { ...trainingOutput(), moderationStatus }),
        TEST_OUTPUT_CEILING
      );
      expect(snap).not.toHaveProperty('trainedEpochs');
      expect(snap.imageUrls ?? []).toEqual([]);
      const wire = JSON.stringify(snap);
      for (const url of [SAMPLE_1A, SAMPLE_1B, SAMPLE_2A]) expect(wire).not.toContain(url);
      expect(wire).not.toContain('.safetensors');
    }
  );

  it('surfaces no legacy sample url on an imageResourceTraining run under review', () => {
    const snap = snapshotFromWorkflow(
      workflow('imageResourceTraining', {
        ...imageResourceTrainingOutput(),
        moderationStatus: 'underReview',
      }),
      TEST_OUTPUT_CEILING
    );
    expect(JSON.stringify(snap)).not.toContain(LEGACY_SAMPLE_URL);
  });

  it('treats the manager-API casing `Approved` as approved', () => {
    const snap = snapshotFromWorkflow(
      workflow('training', { ...trainingOutput(), moderationStatus: 'Approved' }),
      TEST_OUTPUT_CEILING
    );
    expect(snap.imageUrls).toEqual([SAMPLE_1A, SAMPLE_1B, SAMPLE_2A]);
    expect(snap.trainedEpochs).toHaveLength(2);
  });

  it.each([
    ['Training', trainingOutput, [SAMPLE_1A, SAMPLE_1B, SAMPLE_2A, CKPT_1]],
    ['TRAINING', trainingOutput, [SAMPLE_1A, SAMPLE_1B, SAMPLE_2A, CKPT_1]],
    ['ImageResourceTraining', imageResourceTrainingOutput, [LEGACY_SAMPLE_URL, LEGACY_CKPT_URL]],
  ] as const)(
    'holds a `%s` run under review whatever the `$type` casing',
    ($type, output, urls) => {
      const snap = snapshotFromWorkflow(
        workflow($type, { ...output(), moderationStatus: 'underReview' }),
        TEST_OUTPUT_CEILING
      );
      const wire = JSON.stringify(snap);
      for (const url of urls) expect(wire).not.toContain(url);
    }
  );

  it('forwards no epoch trace url, approved or not', () => {
    const TRACE = 'https://blobs.example/trace-epoch-1.log';
    for (const [$type, output] of [
      ['training', trainingOutput()],
      ['imageResourceTraining', imageResourceTrainingOutput()],
    ] as const) {
      const withTrace = {
        ...output,
        epochs: output.epochs.map((e) => ({ ...e, traceUrl: TRACE })),
      };
      const snap = snapshotFromWorkflow(workflow($type, withTrace), TEST_OUTPUT_CEILING);
      expect(JSON.stringify(snap)).not.toContain(TRACE);
    }
  });

  it('accumulates across two training steps rather than keeping the last', () => {
    const wf = workflow('training', trainingOutput());
    (wf.steps as unknown[]).push({
      $type: 'imageResourceTraining',
      name: BLOCK_STEP_NAME,
      output: imageResourceTrainingOutput(),
    });
    expect(snapshotFromWorkflow(wf, TEST_OUTPUT_CEILING).trainedEpochs).toEqual([
      { $type: 'training', epochNumber: 1 },
      { $type: 'training', epochNumber: 2 },
      { $type: 'imageResourceTraining', epochNumber: 5 },
    ]);
  });
});

// The AppWorkflow LIST row (`useAppWorkflows`) carries the same field, so a block
// listing its runs can hand an approved one to the publish wizard without
// polling each workflow.
describe('trainedEpochs on AppWorkflow rows', () => {
  it('lists the ready epochs of an approved `training` run', () => {
    expect(
      projectAppWorkflow(workflow('training', trainingOutput()), TEST_OUTPUT_CEILING).trainedEpochs
    ).toEqual([
      { $type: 'training', epochNumber: 1 },
      { $type: 'training', epochNumber: 2 },
    ]);
  });

  it('lists the ready epochs of an approved `imageResourceTraining` run', () => {
    expect(
      projectAppWorkflow(
        workflow('imageResourceTraining', imageResourceTrainingOutput()),
        TEST_OUTPUT_CEILING
      ).trainedEpochs
    ).toEqual([{ $type: 'imageResourceTraining', epochNumber: 5 }]);
  });

  it('accumulates across two training steps rather than keeping the last', () => {
    const wf = workflow('training', trainingOutput());
    (wf.steps as unknown[]).push({
      $type: 'imageResourceTraining',
      name: BLOCK_STEP_NAME,
      output: imageResourceTrainingOutput(),
    });
    expect(projectAppWorkflow(wf, TEST_OUTPUT_CEILING).trainedEpochs).toEqual([
      { $type: 'training', epochNumber: 1 },
      { $type: 'training', epochNumber: 2 },
      { $type: 'imageResourceTraining', epochNumber: 5 },
    ]);
  });

  it.each(['evaluating', 'underReview', 'rejected', undefined])(
    'is OMITTED, with no sample image, when the run moderationStatus is %s',
    (moderationStatus) => {
      const projected = projectAppWorkflow(
        workflow('training', { ...trainingOutput(), moderationStatus }),
        TEST_OUTPUT_CEILING
      );
      expect(projected).not.toHaveProperty('trainedEpochs');
      expect(projected.images).toEqual([]);
      const wire = JSON.stringify(projected);
      for (const url of [SAMPLE_1A, SAMPLE_1B, SAMPLE_2A]) expect(wire).not.toContain(url);
    }
  );

  it('is OMITTED for a training step this bridge did not submit', () => {
    expect(
      projectAppWorkflow(
        workflow('training', trainingOutput(), { name: 'other' }),
        TEST_OUTPUT_CEILING
      )
    ).not.toHaveProperty('trainedEpochs');
  });

  // Same output shape, non-training `$type`: the row keeps exactly its prior keys.
  it('is OMITTED for a non-training row, which keeps exactly its prior keys', () => {
    const projected = projectAppWorkflow(
      workflow('imageBackgroundRemoval', trainingOutput()),
      TEST_OUTPUT_CEILING
    );
    // `outputs` is the per-output list every row with an available output carries.
    expect(Object.keys(projected).sort()).toEqual(
      ['cost', 'createdAt', 'images', 'outputs', 'status', 'workflowId'].sort()
    );
  });
});

describe('publishedModel', () => {
  const stamped = { modelId: 501, modelVersionId: 9001 };

  it('reports a published model on the snapshot and on AppWorkflow', () => {
    const wf = workflow('training', trainingOutput(), {
      metadata: { ...stamped, published: true },
    });
    const expected = { modelId: 501, modelVersionId: 9001, published: true };
    expect(snapshotFromWorkflow(wf, TEST_OUTPUT_CEILING).publishedModel).toEqual(expected);
    expect(projectAppWorkflow(wf, TEST_OUTPUT_CEILING).publishedModel).toEqual(expected);
  });

  it('reports a still-draft model (ids stamped, `published` absent) as published: false', () => {
    const wf = workflow('imageResourceTraining', imageResourceTrainingOutput(), {
      metadata: stamped,
    });
    const expected = { modelId: 501, modelVersionId: 9001, published: false };
    expect(snapshotFromWorkflow(wf, TEST_OUTPUT_CEILING).publishedModel).toEqual(expected);
    expect(projectAppWorkflow(wf, TEST_OUTPUT_CEILING).publishedModel).toEqual(expected);
  });

  it.each([
    ['a zero id', { modelId: 0, modelVersionId: 9001 }],
    ['a negative id', { modelId: 501, modelVersionId: -1 }],
    ['a fractional id', { modelId: 501.5, modelVersionId: 9001 }],
    ['a numeric string', { modelId: '501', modelVersionId: 9001 }],
    ['a missing version id', { modelId: 501, published: true }],
  ])('is OMITTED for %s', (_label, metadata) => {
    const wf = workflow('training', trainingOutput(), { metadata });
    expect(snapshotFromWorkflow(wf, TEST_OUTPUT_CEILING)).not.toHaveProperty('publishedModel');
    expect(projectAppWorkflow(wf, TEST_OUTPUT_CEILING)).not.toHaveProperty('publishedModel');
  });

  it('is OMITTED for a training step this bridge did not submit, ids stamped or not', () => {
    const wf = workflow('training', trainingOutput(), { name: 'other', metadata: stamped });
    expect(snapshotFromWorkflow(wf, TEST_OUTPUT_CEILING)).not.toHaveProperty('publishedModel');
    expect(projectAppWorkflow(wf, TEST_OUTPUT_CEILING)).not.toHaveProperty('publishedModel');
  });

  it('is OMITTED for a non-training workflow whose metadata happens to carry the ids', () => {
    const wf = workflow('imageBackgroundRemoval', { blobs: [] }, { metadata: stamped });
    expect(snapshotFromWorkflow(wf, TEST_OUTPUT_CEILING)).not.toHaveProperty('publishedModel');
    expect(Object.keys(projectAppWorkflow(wf, TEST_OUTPUT_CEILING)).sort()).toEqual(
      ['cost', 'createdAt', 'images', 'status', 'workflowId'].sort()
    );
  });
});
