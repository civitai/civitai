import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decideMinor } from '~/server/utils/tag-rules';
import {
  classifyImageScanFailure,
  ImageScanFailureClass,
} from '~/server/services/image-scan-failure';

const pipeline = vi.hoisted(() => ({
  applyIngestionSideEffects: vi.fn(),
  buildAndInsertScanTags: vi.fn(),
  extractFailedSteps: vi.fn(),
  loadImageForScan: vi.fn(),
  logPerceptualHashMatch: vi.fn(),
  markImageScanError: vi.fn(),
  readJobFailureReason: vi.fn(),
  resolveScanOutcome: vi.fn(),
  sendIngestionSignal: vi.fn(),
}));
const { mockRecordAudit, mockSettleJobQueue, mockFanOut, mockRecordFlag } = vi.hoisted(() => ({
  mockRecordAudit: vi.fn(),
  mockSettleJobQueue: vi.fn(),
  mockFanOut: vi.fn(),
  mockRecordFlag: vi.fn(),
}));

// The pipeline imports the whole ingestion stack, and its stages run for real in
// image-scan-result.test.ts, so this suite pins only what this service passes them.
vi.mock('~/server/services/image-scan-pipeline', () => pipeline);
const mockBustPosts = vi.hoisted(() => vi.fn(async (_postId: number) => undefined));
vi.mock('~/server/services/post.service', () => ({ bustCachesForPosts: mockBustPosts }));
vi.mock('~/server/services/orchestrator/orchestrator.service', () => ({
  computePerceptualHash: (hash?: string) => (hash ? BigInt(`0x${hash}`) : undefined),
}));
vi.mock('~/server/services/scanner-audit.service', () => ({
  recordImageScanningResult: mockRecordAudit,
}));
vi.mock('~/server/services/job-queue.service', () => ({
  settleImageScanJobQueue: mockSettleJobQueue,
}));
vi.mock('~/server/utils/webhook-debounce', () => ({ fanOutArticleImageUpdates: mockFanOut }));
vi.mock('~/server/services/scan-label-flag.service', () => ({
  recordScanLabelFlag: mockRecordFlag,
}));

import {
  AGE_OOD_PROBABILITY_LIMIT,
  IMAGE_SCANNING_LOG,
  isImageScanningWorkflow,
  parseImageScanningSteps,
  processImageScanningWorkflow,
} from '~/server/services/image-scanning-result.service';

const scanStep = {
  $type: 'imageScanning',
  name: 'scan',
  status: 'succeeded',
  output: {
    nsfwLevel: 'pg13',
    tagging: { ran: true, tags: [{ tag: 'solo', category: 'general', score: 0.9 }] },
    jointAgeClassification: { detections: [], minorDetected: false },
    csam: null,
  },
};
const failedScanStep = { ...scanStep, status: 'failed', output: undefined };
const hashStep = { $type: 'mediaHash', output: { hashes: { perceptual: '0A' } } };
const image = { id: 7, userId: 3, meta: { prompt: 'a prompt' } };

const deliver = (status: string, steps: unknown[]) =>
  processImageScanningWorkflow({
    workflowId: 'wf',
    status,
    steps,
    imageId: 7,
    articleImageScanning: true,
    startedAt: 'start',
    completedAt: 'end',
  });

// Every failure must be recorded exactly once: a second write bumps retryCount again and
// overwrites the failure type the retry ceiling is chosen from.
const expectOneScanError = (failure: Record<string, unknown>) => {
  expect(pipeline.markImageScanError).toHaveBeenCalledTimes(1);
  expect(pipeline.markImageScanError).toHaveBeenCalledWith(expect.objectContaining(failure));
  expect(pipeline.sendIngestionSignal).toHaveBeenCalledTimes(1);
  expect(pipeline.sendIngestionSignal).toHaveBeenCalledWith({
    imageId: 7,
    userId: 3,
    ingestion: 'Error',
    log: IMAGE_SCANNING_LOG,
  });
  expect(mockFanOut).toHaveBeenCalledWith(7);
  expect(pipeline.buildAndInsertScanTags).not.toHaveBeenCalled();
};

describe('processImageScanningWorkflow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pipeline.loadImageForScan.mockResolvedValue(image);
    pipeline.resolveScanOutcome.mockResolvedValue({
      ingestion: 'Scanned',
      blockedFor: null,
      reviewKey: null,
    });
    pipeline.markImageScanError.mockResolvedValue({ userId: 3, failureClass: 'unknown' });
    pipeline.extractFailedSteps.mockReturnValue(['scan']);
    pipeline.readJobFailureReason.mockResolvedValue('Failed to create container');
  });

  const refusedStep = { ...scanStep, output: { ...scanStep.output, blockedReason: 'refused' } };

  it('records a scan the orchestrator refused as a label for moderators', async () => {
    await deliver('succeeded', [refusedStep, hashStep]);

    expect(mockRecordFlag).toHaveBeenCalledTimes(1);
    expect(mockRecordFlag).toHaveBeenCalledWith({
      imageId: 7,
      source: 'orchestrator-scan',
      reason: 'refused',
      workflowId: 'wf',
      flaggedAt: expect.any(Date),
      snapshot: expect.objectContaining({ nsfwLevel: 'pg13', tags: { solo: 0.9 } }),
    });
  });

  it('records no label for a scan the orchestrator passed', async () => {
    await deliver('succeeded', [scanStep, hashStep]);

    expect(mockRecordFlag).not.toHaveBeenCalled();
  });

  it("decides a refused image's outcome exactly as it would without the refusal", async () => {
    const decide = async (steps: unknown[]) => {
      vi.clearAllMocks();
      pipeline.loadImageForScan.mockResolvedValue(image);
      pipeline.resolveScanOutcome.mockResolvedValue({
        ingestion: 'Scanned',
        blockedFor: null,
        reviewKey: null,
      });
      await deliver('succeeded', steps);
      return {
        outcome: pipeline.resolveScanOutcome.mock.calls,
        tags: pipeline.buildAndInsertScanTags.mock.calls,
        sideEffects: pipeline.applyIngestionSideEffects.mock.calls,
        signal: pipeline.sendIngestionSignal.mock.calls,
      };
    };

    const passed = await decide([scanStep, hashStep]);
    const refused = await decide([refusedStep, hashStep]);

    expect(refused.outcome).toHaveLength(1);
    expect(refused).toEqual(passed);
  });

  it('writes the scan through the shared pipeline without a hard block', async () => {
    await deliver('succeeded', [scanStep, hashStep]);

    expect(pipeline.logPerceptualHashMatch).toHaveBeenCalledWith({
      imageId: 7,
      pHash: 10n,
      log: IMAGE_SCANNING_LOG,
    });
    expect(pipeline.buildAndInsertScanTags).toHaveBeenCalledWith({
      imageId: 7,
      wdTags: { solo: 0.9 },
      ratingLevel: 'pg13',
      prompt: 'a prompt',
    });
    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith({
      image,
      pHash: 10n,
      workflowId: 'wf',
      prompt: 'a prompt',
      negativePrompt: undefined,
      ageFrames: expect.any(Array),
      flagFrames: [{ flags: [], realistic: null }],
      log: IMAGE_SCANNING_LOG,
    });
    // The caller's own outcome, whose `refused` decides park or drop.
    expect(mockSettleJobQueue).toHaveBeenCalledWith(
      7,
      await vi.mocked(pipeline.resolveScanOutcome).mock.results[0].value
    );
    expect(mockRecordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: 'wf',
        imageId: 7,
        startedAt: 'start',
        completedAt: 'end',
        scan: expect.objectContaining({ nsfwLevel: 'pg13', csam: null }),
      })
    );
    expect(pipeline.applyIngestionSideEffects).toHaveBeenCalledWith({
      image,
      outcome: expect.objectContaining({ ingestion: 'Scanned' }),
    });
    expect(mockFanOut).toHaveBeenCalledWith(7);
    expect(pipeline.markImageScanError).not.toHaveBeenCalled();
    expect(pipeline.sendIngestionSignal).toHaveBeenCalledTimes(1);
    expect(pipeline.sendIngestionSignal).toHaveBeenCalledWith({
      imageId: 7,
      userId: 3,
      ingestion: 'Scanned',
      blockedFor: null,
      log: IMAGE_SCANNING_LOG,
    });
  });

  it("hands the outcome's minor decision to the scan audit, and none without an audit", async () => {
    const minorDecision = { record: { route: 'md_r1' }, tagRuleMinor: true };
    pipeline.resolveScanOutcome.mockResolvedValue({
      ingestion: 'Scanned',
      blockedFor: null,
      reviewKey: null,
      audit: { minorDecision },
    });
    await deliver('succeeded', [scanStep, hashStep]);
    expect(mockRecordAudit).toHaveBeenCalledWith(expect.objectContaining({ minorDecision }));

    vi.clearAllMocks();
    pipeline.loadImageForScan.mockResolvedValue(image);
    pipeline.resolveScanOutcome.mockResolvedValue({
      ingestion: 'Scanned',
      blockedFor: null,
      reviewKey: null,
    });
    await deliver('succeeded', [scanStep, hashStep]);
    expect(mockRecordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ minorDecision: undefined })
    );
  });

  it('signals the outcome the pipeline resolved, blocked included', async () => {
    pipeline.resolveScanOutcome.mockResolvedValue({
      ingestion: 'Blocked',
      blockedFor: 'moderated',
      reviewKey: null,
    });
    await deliver('succeeded', [scanStep]);

    expect(pipeline.sendIngestionSignal).toHaveBeenCalledWith({
      imageId: 7,
      userId: 3,
      ingestion: 'Blocked',
      blockedFor: 'moderated',
      log: IMAGE_SCANNING_LOG,
    });
  });

  it.each([
    ['failed', 'workflow-failed'],
    ['expired', 'expired'],
    ['canceled', 'canceled'],
  ])('marks a %s workflow as one %s error', async (status, failureType) => {
    const steps = [failedScanStep];
    await deliver(status, steps);

    expect(pipeline.extractFailedSteps).toHaveBeenCalledWith(steps);
    expect(pipeline.readJobFailureReason).toHaveBeenCalledWith('wf');
    expect(pipeline.markImageScanError).toHaveBeenCalledWith({
      workflowId: 'wf',
      imageId: 7,
      status,
      failureType,
      failedSteps: ['scan'],
      reason: 'Failed to create container',
    });
    expectOneScanError({ failureType });
  });

  it('marks a succeeded workflow without tags as one unusable-result error', async () => {
    await deliver('succeeded', [
      { ...scanStep, output: { ...scanStep.output, tagging: { status: 'skipped', ran: false } } },
    ]);

    expectOneScanError({
      failureType: 'unusable-result',
      reason: expect.stringContaining('Tagging did not run'),
    });
    expect(pipeline.loadImageForScan).not.toHaveBeenCalled();
  });

  it('marks a processing failure as one processing-failed error', async () => {
    pipeline.buildAndInsertScanTags.mockRejectedValueOnce(new Error('tag insert failed'));
    await deliver('succeeded', [scanStep]);

    expect(pipeline.markImageScanError).toHaveBeenCalledTimes(1);
    expect(pipeline.markImageScanError).toHaveBeenCalledWith(
      expect.objectContaining({ failureType: 'processing-failed', reason: 'tag insert failed' })
    );
    expect(pipeline.sendIngestionSignal).toHaveBeenCalledTimes(1);
    expect(mockRecordAudit).not.toHaveBeenCalled();
  });

  it('signals the state the error write stored, not Error', async () => {
    pipeline.markImageScanError.mockResolvedValue({
      userId: 3,
      ingestion: 'Blocked',
      blockedFor: 'moderated',
      failureClass: 'unknown',
    });
    await deliver('failed', [failedScanStep]);

    expect(pipeline.sendIngestionSignal).toHaveBeenCalledTimes(1);
    expect(pipeline.sendIngestionSignal).toHaveBeenCalledWith({
      imageId: 7,
      userId: 3,
      ingestion: 'Blocked',
      blockedFor: 'moderated',
      log: IMAGE_SCANNING_LOG,
    });
  });

  it.each([
    ['succeeded', [scanStep]],
    ['failed', [failedScanStep]],
  ])('leaves articles alone when article scanning is off (%s)', async (status, steps) => {
    await processImageScanningWorkflow({
      workflowId: 'wf',
      status,
      steps,
      imageId: 7,
      articleImageScanning: false,
    });
    expect(mockFanOut).not.toHaveBeenCalled();
  });

  it('lets a deleted image through for the route to acknowledge', async () => {
    pipeline.loadImageForScan.mockRejectedValueOnce(new Error('image not found: 7'));
    await expect(deliver('succeeded', [scanStep])).rejects.toThrow('image not found');
    expect(pipeline.markImageScanError).not.toHaveBeenCalled();
  });

  it("still refreshes the image's post showcase when an earlier side effect fails", async () => {
    pipeline.loadImageForScan.mockResolvedValue({ ...image, postId: 50 });
    mockSettleJobQueue.mockRejectedValueOnce(new Error('queue down'));

    await deliver('succeeded', [scanStep]);

    expect(mockBustPosts).toHaveBeenCalledWith(50);
  });

  it('leaves the showcase to the side effects when none fails, and busts nothing on no post', async () => {
    pipeline.loadImageForScan.mockResolvedValue({ ...image, postId: 50 });
    await deliver('succeeded', [scanStep]);
    expect(mockBustPosts).not.toHaveBeenCalled();

    pipeline.loadImageForScan.mockResolvedValue(image);
    mockSettleJobQueue.mockRejectedValueOnce(new Error('queue down'));
    await deliver('succeeded', [scanStep]);
    expect(mockBustPosts).not.toHaveBeenCalled();
  });

  it('keeps the verdict when a side effect fails', async () => {
    mockSettleJobQueue.mockRejectedValueOnce(new Error('queue down'));
    await deliver('succeeded', [scanStep]);

    expect(pipeline.markImageScanError).not.toHaveBeenCalled();
    expect(pipeline.sendIngestionSignal).toHaveBeenCalledWith(
      expect.objectContaining({ ingestion: 'Scanned' })
    );
  });

  const withRating = (rating: unknown) => [
    { ...scanStep, output: { ...scanStep.output, ratingV2: rating } },
    hashStep,
  ];

  // The verdict UPDATE writes them; its SQL runs for real in image-nsfw-axes.sql.behavior.test.ts.
  it('hands the axes of a rated scan to the verdict write', async () => {
    await deliver('succeeded', withRating(ratingV2()));

    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: 'wf',
        axes: { sexual: 3, violence: 1, rater: 'radio-alpha', raterVersion: 'c0ffee' },
      })
    );
  });

  it('hands no axes to the verdict write for a scan without them', async () => {
    await deliver('succeeded', withRating(undefined));
    expect(pipeline.resolveScanOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ axes: undefined })
    );
  });

  it('leaves every other stage the same whether or not the scan has axes', async () => {
    const stages = [
      pipeline.buildAndInsertScanTags,
      pipeline.applyIngestionSideEffects,
      pipeline.sendIngestionSignal,
      pipeline.markImageScanError,
    ];
    const run = async (rating: unknown) => {
      for (const stage of stages) stage.mockClear();
      await deliver('succeeded', withRating(rating));
      return stages.map((stage) => stage.mock.calls);
    };

    const unrated = await run(undefined);
    const rated = await run(ratingV2());
    expect(rated).toEqual(unrated);
  });
});

const detection = (ageBand: string, isMinor: boolean) => ({
  ageBand,
  isMinor,
  under18Probability: isMinor ? 0.8 : 0.1,
});

const scanOutput = (overrides: Record<string, unknown> = {}) => ({
  nsfwLevel: 'r',
  score: 0.8,
  topK: [],
  aiRecognition: { label: 'AI', score: 0.9 },
  animeRecognition: { label: 'real', score: 0.7 },
  tagging: {
    status: 'ran',
    ran: true,
    tags: [
      { tag: 'solo', category: 'general', score: 0.9 },
      { tag: 'lowres', category: 'meta', score: 0.8 },
      { tag: 'worst quality', category: 'quality', score: 0.8 },
      { tag: 'original', category: 'copyright', score: 0.8 },
      { tag: 'hatsune miku', category: 'character', score: 0.8 },
      { tag: 'questionable', category: 'rating', score: 0.8 },
    ],
  },
  jointAgeClassification: {
    status: 'ran',
    ran: true,
    detections: [detection('21-24', false)],
    minorDetected: false,
  },
  csam: false,
  ...overrides,
});

const parserHashStep = {
  $type: 'mediaHash',
  output: { hashes: { perceptual: '6F51B11C49611E0E' } },
};
const parserScanStep = (output: unknown) => ({ $type: 'imageScanning', output });
const frames = (...outputs: unknown[]) => ({
  $type: 'repeat',
  output: { steps: outputs.map(parserScanStep) },
});

const untaggedFrame = scanOutput({ tagging: { status: 'skipped', ran: false, tags: [] } });
const unratedFrame = scanOutput({ nsfwLevel: 'na' });

describe('parseImageScanningSteps', () => {
  it('reads an image scan, keeping only general tags', () => {
    expect(parseImageScanningSteps([parserScanStep(scanOutput()), parserHashStep], 'wf')).toEqual({
      nsfwLevel: 'r',
      tags: { solo: 0.9 },
      csam: false,
      ageDetections: [detection('21-24', false)],
      minorDetected: false,
      ageFrames: [{ state: 'ran', skipReason: null, minor: false, child: false, personCount: 0 }],
      flagFrames: [{ flags: [], realistic: true }],
      blockedReason: null,
      aiRecognition: { label: 'AI', score: 0.9 },
      animeRecognition: { label: 'real', score: 0.7 },
      perceptualHash: '6F51B11C49611E0E',
    });
  });

  describe('reads the age verdict', () => {
    const noHuman = { ran: true, status: 'ran', label: 'no_human' };
    const human = { ran: true, status: 'ran', label: 'human' };
    const ran = (fields: Record<string, unknown> = {}) => ({
      status: 'ran',
      ran: true,
      detections: [],
      minorDetected: false,
      ...fields,
    });
    const verdictOf = (age: unknown, humanRecognition?: unknown) =>
      parseImageScanningSteps(
        [parserScanStep(scanOutput({ jointAgeClassification: age, humanRecognition }))],
        'wf'
      ).ageFrames;

    it.each([
      ['a minor flag', ran({ minorDetected: true }), undefined, 'ran', true, false],
      ['a child flag', ran({ childDetected: true }), undefined, 'ran', false, true],
      [
        'a flag on a failed run',
        { ran: false, error: 'x', minorDetected: true },
        undefined,
        'ran',
        true,
        false,
      ],
      [
        'clear detections',
        ran({ detections: [detection('21-24', false)] }),
        undefined,
        'ran',
        false,
        false,
      ],
      ...(
        [
          ['an out-of-domain detection', { isOod: true }],
          [
            'an ood probability over the limit',
            { oodProbability: AGE_OOD_PROBABILITY_LIMIT + 0.01 },
          ],
          ['a detection warning', { warning: 'fixture_warning' }],
        ] as const
      ).map(([name, fields]) => [
        `${name}, otherwise clear`,
        ran({
          detections: [detection('21-24', false), { ...detection('25-29', false), ...fields }],
        }),
        noHuman,
        'unknown',
        false,
        false,
      ]),
      [
        'an ood probability at the limit',
        ran({
          detections: [{ ...detection('21-24', false), oodProbability: AGE_OOD_PROBABILITY_LIMIT }],
        }),
        undefined,
        'ran',
        false,
        false,
      ],
      [
        'a minor flag on an out-of-domain detection',
        ran({ minorDetected: true, detections: [{ ...detection('13-17', true), isOod: true }] }),
        undefined,
        'ran',
        true,
        false,
      ],
      ['no detections, no human seen', ran(), noHuman, 'ran', false, false],
      ['no detections, a human seen', ran(), human, 'unknown', false, false],
      ['no detections, no recognizer', ran(), undefined, 'unknown', false, false],
      ['an error', ran({ error: 'boom' }), noHuman, 'unknown', false, false],
      ['no classifier', undefined, noHuman, 'unknown', false, false],
      [
        'a no-person skip the recognizer agrees with',
        { status: 'skipped', ran: false, skipReason: 'no_human_detection', detections: [] },
        noHuman,
        'no-person',
        false,
        false,
      ],
      [
        'a no-person skip with no recognizer',
        { status: 'skipped', ran: false, skipReason: 'no_human_detection', detections: [] },
        undefined,
        'unknown',
        false,
        false,
      ],
    ])('%s', (_, age, recognizer, state, minor, child) => {
      expect(verdictOf(age, recognizer)).toEqual([
        expect.objectContaining({ state, minor, child }),
      ]);
    });

    it('keeps the skip reason of an unknown verdict', () => {
      expect(
        verdictOf({ status: 'skipped', ran: false, skipReason: 'too_small', detections: [] })
      ).toEqual([expect.objectContaining({ state: 'unknown', skipReason: 'too_small' })]);
    });

    // Decision (Mod Lead, scan-age-verdict pre-flip): change only with Mod Lead sign-off.
    it('reads an unflagged out-of-domain minor-band detection as unknown, so a minor tag still marks it', () => {
      const ageFrames = verdictOf(
        ran({ detections: [{ ...detection('13-17', false), isOod: true }] })
      );
      expect(ageFrames).toEqual([expect.objectContaining({ state: 'unknown', minor: false })]);
      expect(
        decideMinor({
          on: true,
          ageFrames,
          explicitTagHit: false,
          tagRule: { minor: true, review: false },
          checkedLevel: 1,
          isVideo: false,
          standingClearRuling: false,
        })
      ).toMatchObject({ minor: true, record: { tagFallback: true } });
    });

    it('keeps one verdict per video frame', () => {
      const scan = parseImageScanningSteps(
        [
          frames(
            scanOutput(),
            scanOutput({ jointAgeClassification: ran({ minorDetected: true }) })
          ),
        ],
        'wf'
      );
      expect(scan.ageFrames.map((f) => [f.state, f.minor])).toEqual([
        ['ran', false],
        ['ran', true],
      ]);
    });
  });

  describe('reads the flags of each frame', () => {
    const flagsOf = (output: Record<string, unknown>) =>
      parseImageScanningSteps([parserScanStep(scanOutput(output))], 'wf').flagFrames;
    const age = (fields: Record<string, unknown>) => ({
      jointAgeClassification: { status: 'ran', ran: true, detections: [], ...fields },
    });

    it.each([
      ['csam', { csam: true }],
      ['minor', age({ minorDetected: true })],
      ['child', age({ minorDetected: false, childDetected: true })],
    ])('%s alone', (flag, output) => {
      expect(flagsOf(output)).toEqual([{ flags: [flag], realistic: true }]);
    });

    it.each([
      ['real', { label: 'real', score: 0.7 }, true],
      ['Real', { label: 'Real', score: 0.7 }, true],
      ['anime', { label: 'anime', score: 0.7 }, false],
      ['no reading', undefined, null],
      ['an empty label', { label: '', score: 0 }, null],
    ])('realism: %s', (_, animeRecognition, realistic) => {
      expect(flagsOf({ animeRecognition })).toEqual([{ flags: [], realistic }]);
    });

    it('keeps one entry per video frame, in order', () => {
      const scan = parseImageScanningSteps(
        [
          frames(
            scanOutput(),
            scanOutput({ csam: true, animeRecognition: { label: 'anime', score: 0.9 } })
          ),
        ],
        'wf'
      );
      expect(scan.flagFrames).toEqual([
        { flags: [], realistic: true },
        { flags: ['csam'], realistic: false },
      ]);
    });
  });

  const riskyFrame = scanOutput({
    nsfwLevel: 'x',
    csam: true,
    blockedReason: 'refused',
    aiRecognition: { label: 'AI', score: 0.9 },
    animeRecognition: { label: 'anime', score: 0.95 },
    tagging: { ran: true, tags: [{ tag: 'solo', category: 'general', score: 0.7 }] },
    jointAgeClassification: {
      ran: true,
      detections: [detection('13-15', true)],
      minorDetected: true,
    },
  });
  const safeFrame = scanOutput({
    nsfwLevel: 'pg',
    csam: null,
    aiRecognition: { label: 'Real', score: 0.6 },
    animeRecognition: { label: 'real', score: 0.55 },
    tagging: { ran: true, tags: [{ tag: 'solo', category: 'general', score: 0.6 }] },
    jointAgeClassification: {
      ran: true,
      detections: [detection('21-24', false)],
      minorDetected: false,
    },
  });

  // Both orders, so a frame can only ever raise what the video reports.
  it.each([
    ['riskiest frame first', [riskyFrame, safeFrame]],
    ['riskiest frame last', [safeFrame, riskyFrame]],
  ])('combines video frames by their highest values (%s)', (_, frameOutputs) => {
    const scan = parseImageScanningSteps(
      [{ $type: 'videoFrameExtraction', output: { frames: [] } }, frames(...frameOutputs)],
      'wf'
    );

    expect(scan).toMatchObject({
      nsfwLevel: 'x',
      tags: { solo: 0.7 },
      csam: true,
      minorDetected: true,
      blockedReason: 'refused',
      aiRecognition: { label: 'AI', score: 0.9 },
      animeRecognition: { label: 'anime', score: 0.95 },
    });
    expect(scan.ageDetections).toHaveLength(2);
    expect(scan.ageDetections).toEqual(
      expect.arrayContaining([detection('13-15', true), detection('21-24', false)])
    );
  });

  it('reads a refused scan, and an empty reason as a pass', () => {
    const reasonOf = (blockedReason: unknown) =>
      parseImageScanningSteps([parserScanStep(scanOutput({ blockedReason }))], 'wf').blockedReason;
    expect(reasonOf('refused')).toBe('refused');
    expect(reasonOf(null)).toBeNull();
    expect(reasonOf(undefined)).toBeNull();
    expect(reasonOf('')).toBeNull();
  });

  it('reports csam as absent only when no frame reported it', () => {
    const csamOf = (...values: unknown[]) =>
      parseImageScanningSteps([frames(...values.map((csam) => scanOutput({ csam })))], 'wf').csam;
    expect(csamOf(null, null)).toBeNull();
    expect(csamOf(null, false)).toBe(false);
    expect(csamOf(false, true, null)).toBe(true);
    expect(csamOf(true, false)).toBe(true);
  });

  it.each([
    ['tagging did not run', [parserScanStep(untaggedFrame)], 'Tagging did not run'],
    ['the rating is unavailable', [parserScanStep(unratedFrame)], 'media rating unavailable'],
    [
      'the rating is one this app does not know',
      [parserScanStep(scanOutput({ nsfwLevel: 'nc17' }))],
      'media rating unavailable (nc17)',
    ],
    ['one frame was not tagged', [frames(scanOutput(), untaggedFrame)], 'Tagging did not run'],
    ['one frame has no rating', [frames(scanOutput(), unratedFrame)], 'media rating unavailable'],
    [
      'the scan step has no output',
      [{ $type: 'imageScanning', status: 'failed' }],
      'Missing imageScanning output',
    ],
    [
      'a frame has no output',
      [
        {
          $type: 'repeat',
          output: { steps: [parserScanStep(scanOutput()), { $type: 'imageScanning' }] },
        },
      ],
      'Missing imageScanning output',
    ],
    ['no frames were extracted', [frames()], 'Missing imageScanning output'],
  ])('throws when %s', (_, steps, message) => {
    expect(() => parseImageScanningSteps(steps, 'wf')).toThrow(message);
  });

  // A permanent class stops retries after one attempt; none of these is a bad file.
  it.each([[[parserScanStep(untaggedFrame)]], [[parserScanStep(unratedFrame)]], [[frames()]]])(
    'throws an error the retry classifier keeps retrying',
    (steps) => {
      let reason = '';
      try {
        parseImageScanningSteps(steps, 'wf');
      } catch (error) {
        reason = (error as Error).message;
      }
      expect(reason).not.toBe('');
      expect(
        classifyImageScanFailure({ reason, failureType: 'unusable-result', failedSteps: [] })
      ).not.toBe(ImageScanFailureClass.Permanent);
    }
  );
});

describe('parseImageScanningSteps on a very short video', () => {
  // Shaped as submitted: each extraction is named, and its repeat iterates that step's frames.
  const extraction = (name: string, output?: unknown) => ({
    $type: 'videoFrameExtraction',
    name,
    ...(output === undefined ? {} : { output }),
  });
  const repeatOver = (name: string, ...outputs: unknown[]) => ({
    $type: 'repeat',
    input: { for: { $ref: name, path: 'output.frames', as: 'frame' } },
    output: { steps: outputs.map(parserScanStep) },
  });
  const reasonFor = (steps: unknown[]) => {
    try {
      parseImageScanningSteps(steps, 'wf');
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };
  const riskyFrame = scanOutput({ nsfwLevel: 'x' });
  const fastPassFound = [
    extraction('videoFrames', { frames: [] }),
    repeatOver('videoFrames'),
    extraction('videoFramesSpread', { frames: ['a', 'b', 'c', 'd'].map((url) => ({ url })) }),
    repeatOver('videoFramesSpread', scanOutput(), riskyFrame, scanOutput(), scanOutput()),
  ];

  it('scans the frames one pass found when the other finished with none', () => {
    expect(parseImageScanningSteps(fastPassFound, 'wf')).toMatchObject({ nsfwLevel: 'x' });
  });

  it('keeps retrying when an extraction has not finished', () => {
    const steps = [extraction('videoFrames'), repeatOver('videoFrames'), ...fastPassFound.slice(2)];
    const reason = reasonFor(steps);
    expect(reason).toContain('Missing imageScanning output');
    expect(
      classifyImageScanFailure({ reason, failureType: 'unusable-result', failedSteps: [] })
    ).not.toBe(ImageScanFailureClass.Permanent);
  });

  it('keeps retrying when a pass found frames but its scans did not come back', () => {
    const steps = [...fastPassFound.slice(0, 3), repeatOver('videoFramesSpread')];
    expect(reasonFor(steps)).toContain('Missing imageScanning output');
  });

  it('reads every extraction finishing with no frames as unscannable, so it is not retried', () => {
    const reason = reasonFor([
      extraction('videoFrames', { frames: [] }),
      repeatOver('videoFrames'),
      extraction('videoFramesSpread', { frames: [] }),
      repeatOver('videoFramesSpread'),
    ]);
    expect(reason).toContain('Unscannable video');
    expect(
      classifyImageScanFailure({ reason, failureType: 'unusable-result', failedSteps: [] })
    ).toBe(ImageScanFailureClass.Permanent);
  });
});

// The fields of the orchestrator's ImageScanningRatingV2 that are stored.
const ratingV2 = (overrides: Record<string, unknown> = {}) => ({
  status: 'ok',
  modelRef: 'radio-alpha',
  checkpointSha256: 'c0ffee',
  sexual: { label: 'S3', score: 0.7, scores: { S3: 0.7 } },
  violence: { label: 'V1', score: 0.6, scores: { V1: 0.6 } },
  ...overrides,
});
const ratedFrame = (rating: unknown) => scanOutput({ ratingV2: rating });
const axesOf = (steps: unknown[]) => parseImageScanningSteps(steps, 'wf').axes;

describe('parseImageScanningSteps rating axes', () => {
  it('reads the axes and the rater checkpoint from ratingV2', () => {
    expect(axesOf([parserScanStep(ratedFrame(ratingV2()))])).toEqual({
      sexual: 3,
      violence: 1,
      rater: 'radio-alpha',
      raterVersion: 'c0ffee',
    });
  });

  // An image the rater did not rate must stay unrated, not read as the lowest level.
  it.each([
    ['absent', undefined],
    ['not ok', ratingV2({ status: 'error' })],
    ['an out-of-range label', ratingV2({ sexual: { label: 'S5', score: 1 } })],
    ['a label of the other axis', ratingV2({ violence: { label: 'S1', score: 1 } })],
    ['a missing axis', ratingV2({ sexual: undefined })],
    ['no checkpoint', ratingV2({ checkpointSha256: '' })],
  ])('has no axes when ratingV2 is %s, and the scan still parses', (_, rating) => {
    const scan = parseImageScanningSteps([parserScanStep(ratedFrame(rating))], 'wf');
    expect(scan.axes).toBeUndefined();
    expect(scan.nsfwLevel).toBe('r');
  });

  it('gives a video the highest level per axis across frames', () => {
    const steps = [
      frames(
        ratedFrame(
          ratingV2({ sexual: { label: 'S1', score: 1 }, violence: { label: 'V0', score: 1 } })
        ),
        ratedFrame(
          ratingV2({ sexual: { label: 'S4', score: 1 }, violence: { label: 'V0', score: 1 } })
        ),
        ratedFrame(
          ratingV2({ sexual: { label: 'S2', score: 1 }, violence: { label: 'V3', score: 1 } })
        )
      ),
    ];
    expect(axesOf(steps)).toMatchObject({ sexual: 4, violence: 3 });
  });

  it.each([
    ['a frame is unrated', ratedFrame(undefined)],
    ['frames come from different checkpoints', ratedFrame(ratingV2({ checkpointSha256: 'beef' }))],
    ['frames come from different raters', ratedFrame(ratingV2({ modelRef: 'other-rater' }))],
  ])('gives a video no axes when %s', (_, other) => {
    expect(axesOf([frames(ratedFrame(ratingV2()), other)])).toBeUndefined();
  });
});

describe('isImageScanningWorkflow', () => {
  it.each([
    ['a finished image scan', [parserScanStep(scanOutput()), parserHashStep], true],
    ['a failed image scan with no output', [{ $type: 'imageScanning', status: 'failed' }], true],
    ['a finished video scan', [frames(scanOutput())], true],
    [
      'a video scan that never produced frames',
      [{ $type: 'repeat', input: { template: { $type: 'imageScanning' } } }],
      true,
    ],
    [
      'a legacy image scan',
      [{ $type: 'wdTagging' }, { $type: 'mediaRating' }, parserHashStep],
      false,
    ],
    [
      'a legacy video scan',
      [
        { $type: 'repeat', input: { template: { $type: 'wdTagging' } } },
        { $type: 'repeat', input: { template: { $type: 'mediaRating' } } },
      ],
      false,
    ],
  ])('%s → %s', (_, steps, expected) => {
    expect(isImageScanningWorkflow(steps)).toBe(expected);
  });
});
