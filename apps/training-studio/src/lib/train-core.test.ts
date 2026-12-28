import { trainingPreview } from './orchestrator-core';
import { describe, expect, it, vi } from 'vitest';
import { trainingWhatIf } from './orchestrator-core';
import { buildKohyaInput } from './kohya-training';
import { cardByType } from '$lib/data/trainingModels';
import { parseServiceStatus } from '$lib/service-status-core';
import {
  FILES_PROCESSING_MESSAGE,
  FILES_PROCESSING_PARTIAL_REASON,
  FilesProcessingError,
} from '$lib/files-processing';
import {
  continueTraining,
  continueTrainingWhatIf,
  countDatasetMature,
  KOHYA_UNAVAILABLE,
  DatasetUnreadableError,
  MatureRepriceError,
  submitTraining,
  submitTrainingBatch,
  TrainingBatchValidationError,
  TrainingSubmitError,
  TrainingTextRefusedError,
  trainingDataReady,
  type TrainingRunInput,
  type TrainingTextCheck,
  unavailableRunMessage,
} from './train-core';
import type { DatasetRating, StoredRating } from './dataset-rating';

const submitWorkflow = vi.fn();
const getWorkflow = vi.fn();
const getResource = vi.fn();
const headBlob = vi.fn();
// Hand-listed rather than spread over importOriginal: @civitai/orchestration-client's dist imports a directory,
// which Node's ESM loader refuses when the factory resolves the real module — the main app's
// suites mock this package the same way.
vi.mock('@civitai/orchestration-client', () => ({
  Air: {
    isAir: () => false,
    parseSafe: (air: string) => {
      const match = /^urn:air:([^:]+):([^:]+):([^:]+):([^@]+)(?:@(.+))?$/.exec(air);
      return match
        ? { ecosystem: match[1], type: match[2], source: match[3], id: match[4], version: match[5] }
        : undefined;
    },
    stringify: (p: Record<string, string>) =>
      `urn:air:${p.ecosystem}:${p.type}:${p.source}:${p.id}@${p.version}`,
  },
  getResource: (...args: unknown[]) => getResource(...args),
  getWorkflow: (...args: unknown[]) => getWorkflow(...args),
  updateWorkflow: vi.fn(),
  submitWorkflow: (...args: unknown[]) => submitWorkflow(...args),
  headBlob: (...args: unknown[]) => headBlob(...args),
}));

const client = {} as Parameters<typeof submitTraining>[0];
const checkText = async () => undefined;

const baseRun = (): TrainingRunInput => ({
  ecosystem: 'sdxl',
  steps: 2000,
  epochs: 10,
  unetLr: 5e-4,
  textEncoderLr: 5e-5,
  networkDim: 32,
  networkAlpha: 32,
  resolution: 1024,
  batchSize: 4,
  lrScheduler: 'cosine',
  optimizer: 'Adafactor',
  trigger: 'ohwx',
  items: [{ air: 'blob-1', caption: 'ohwx, 1girl' }],
  prompts: ['ohwx, a photo'],
  meta: { name: 'test' },
});

describe('extra ai-toolkit fields on the wire', () => {
  it('quotes and submits the same new settings, and returns ignored-field warnings', async () => {
    const run = {
      ...baseRun(),
      lrScheduler: 'constant',
      lrWarmupSteps: 250,
      captionDropoutRate: 0,
      rankDropout: 0.1,
      trainConv: true,
    };
    submitWorkflow.mockResolvedValueOnce({
      data: {
        cost: { total: 100 },
        steps: [{ warnings: [{ code: 'fieldIgnored', message: 'Setting is not supported.' }] }],
      },
    });
    expect(await trainingPreview(client, run)).toEqual({
      cost: 100,
      warnings: ['Setting is not supported.'],
    });
    const quoted = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-options' } });
    await submitTraining(client, run);
    const submitted = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    for (const field of [
      'lrWarmupSteps',
      'captionDropoutRate',
      'rankDropout',
      'trainConv',
    ] as const) {
      expect(quoted[field]).toBe(run[field]);
      expect(submitted[field]).toBe(run[field]);
    }
    expect(submitted).not.toHaveProperty('resolution');
  });

  it('normalizes Prodigy and locked text encoder rates identically in previews and submissions', async () => {
    for (const ecosystem of ['sdxl', 'minimaxh3']) {
      const run = {
        ...baseRun(),
        ecosystem,
        optimizer: 'Prodigy',
        unetLr: 0.0004,
        textEncoderLr: 0.00005,
      };
      submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 100 } } });
      await trainingPreview(client, run);
      const quoted = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-lr' } });
      await submitTraining(client, run);
      const submitted = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
      expect(quoted.lr).toBe(1);
      expect(quoted.textEncoderLr).toBe(ecosystem === 'sdxl' ? 1 : 0);
      expect(submitted).toMatchObject({
        lr: quoted.lr,
        textEncoderLr: quoted.textEncoderLr,
        trainTextEncoder: quoted.trainTextEncoder,
      });
    }
  });

  it('drops stale options after changing the model, scheduler or engine', async () => {
    for (const override of [{ ecosystem: 'yue2' }, { engine: 'flux2-dev' }]) {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-gated' } });
      await submitTraining(client, {
        ...baseRun(),
        ...override,
        lrWarmupSteps: 200,
        captionDropoutRate: 0.5,
        rankDropout: 0.1,
        trainConv: true,
      });
      const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
      expect(input).not.toHaveProperty('lrWarmupSteps');
      expect(input).not.toHaveProperty('captionDropoutRate');
      expect(input).not.toHaveProperty('trainConv');
      if (override.engine) expect(input).not.toHaveProperty('rankDropout');
    }
  });

  it('refuses invalid dropout and warmup values before spending Buzz', async () => {
    const calls = submitWorkflow.mock.calls.length;
    for (const options of [
      { rankDropout: 1 },
      { captionDropoutRate: -0.1 },
      { captionDropoutRate: 1.01 },
      { lrWarmupSteps: 2001 },
      { lrWarmupSteps: 0.5 },
    ]) {
      await expect(
        submitTrainingBatch(client, [{ ...baseRun(), lrScheduler: 'constant', ...options }], {
          checkText,
        })
      ).rejects.toBeInstanceOf(TrainingBatchValidationError);
    }
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('sends only the fields the run set', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-1' } });
    await submitTraining(client, {
      ...baseRun(),
      shuffleTokens: true,
      keepTokens: 1,
      noiseOffset: 0.1,
      flipAugmentation: false,
    });
    const body = submitWorkflow.mock.calls.at(-1)![0].body;
    const input = body.steps[0].input;
    expect(input).toMatchObject({
      shuffleTokens: true,
      keepTokens: 1,
      noiseOffset: 0.1,
      flipAugmentation: false,
    });
    expect('minSnrGamma' in input).toBe(false);
  });

  it('omits every extra field when the run carries none', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-2' } });
    await submitTraining(client, baseRun());
    const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    for (const key of [
      'shuffleTokens',
      'keepTokens',
      'minSnrGamma',
      'noiseOffset',
      'flipAugmentation',
    ])
      expect(key in input).toBe(false);
  });

  it('refuses a malformed extra field before anything is submitted', async () => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), keepTokens: 1.5 }], { checkText })
    ).rejects.toThrow(/keepTokens must be an integer/);
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), minSnrGamma: -1 }], { checkText })
    ).rejects.toThrow(/minSnrGamma must be a non-negative number/);
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), shuffleTokens: 'yes' as unknown as boolean }], {
        checkText,
      })
    ).rejects.toThrow(/shuffleTokens must be a boolean/);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });
});

describe('the trigger word check', () => {
  it("checks every run's trigger word before submitting any", async () => {
    const events: unknown[] = [];
    const check = async (input: unknown) => void events.push(input);
    const second = { ...baseRun(), trigger: 'other' };
    submitWorkflow
      .mockImplementationOnce(async () => (events.push('submit'), { data: { id: 'wf-3' } }))
      .mockImplementationOnce(async () => (events.push('submit'), { data: { id: 'wf-4' } }));
    await submitTrainingBatch(client, [baseRun(), second], { checkText: check });

    expect(events).toEqual([
      { triggerWord: baseRun().trigger },
      { triggerWord: 'other' },
      'submit',
      'submit',
    ]);
  });

  it('checks a trigger word repeated across a sweep once', async () => {
    const check = vi.fn(async () => undefined);
    submitWorkflow
      .mockResolvedValueOnce({ data: { id: 'wf-5' } })
      .mockResolvedValueOnce({ data: { id: 'wf-6' } });
    await submitTrainingBatch(client, [baseRun(), { ...baseRun(), steps: 999 }], {
      checkText: check,
    });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('a refused run stops the whole batch, so nothing is charged', async () => {
    const calls = submitWorkflow.mock.calls.length;
    const refuse = vi.fn(async (input: Parameters<TrainingTextCheck>[0]) => {
      if ('triggerWord' in input && input.triggerWord === 'bad')
        throw new TrainingTextRefusedError('blocked');
    });
    await expect(
      submitTrainingBatch(client, [baseRun(), { ...baseRun(), trigger: 'bad' }], {
        checkText: refuse,
      })
    ).rejects.toBeInstanceOf(TrainingTextRefusedError);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });
});

describe('the base model licence check', () => {
  const h3Image = (): TrainingRunInput => ({
    ...baseRun(),
    ecosystem: 'minimaxh3image',
    batchSize: 1,
    textEncoderLr: 0,
    lrScheduler: 'constant',
    optimizer: 'AdamW8Bit',
  });

  it('asks about a licensed model once, before submitting any run', async () => {
    const events: unknown[] = [];
    const check = async (input: unknown) => void events.push(input);
    submitWorkflow
      .mockImplementationOnce(async () => (events.push('submit'), { data: { id: 'wf-7' } }))
      .mockImplementationOnce(async () => (events.push('submit'), { data: { id: 'wf-8' } }));
    await submitTrainingBatch(client, [h3Image(), { ...h3Image(), steps: 999 }], {
      checkText: check,
    });
    expect(events).toEqual([
      { triggerWord: baseRun().trigger },
      { licenseEcosystem: 'minimaxh3image' },
      'submit',
      'submit',
    ]);
  });

  it('a licence not yet accepted stops the whole batch, so nothing is charged', async () => {
    const calls = submitWorkflow.mock.calls.length;
    const refuse = async (input: Parameters<TrainingTextCheck>[0]) => {
      if ('licenseEcosystem' in input) throw new TrainingTextRefusedError('Accept the licence.');
    };
    await expect(
      submitTrainingBatch(client, [baseRun(), h3Image()], { checkText: refuse })
    ).rejects.toBeInstanceOf(TrainingTextRefusedError);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });
});

describe('keep-training currencies', () => {
  const sourceRun = {
    data: {
      steps: [
        {
          $type: 'training',
          input: {
            engine: 'ai-toolkit',
            ecosystem: 'sdxl',
            epochs: 10,
            steps: 2000,
            lrScheduler: 'constant',
            lrWarmupSteps: 1500,
            rankDropout: 0.1,
            captionDropoutRate: 0,
            trainConv: true,
            resolution: 2048,
          },
          output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
        },
      ],
    },
  };
  const opts = { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 };

  it('charges the accounts the user picked, for both the quote and the submit', async () => {
    getWorkflow.mockResolvedValue(sourceRun);
    submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 1400 } } });
    await continueTrainingWhatIf(client, { ...opts, currencies: ['blue', 'green'] });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    await continueTraining(client, { ...opts, currencies: ['blue', 'green'] }, { checkText });
    const [quoted, submitted] = submitWorkflow.mock.calls.slice(-2);
    expect(quoted![0].body.currencies).toEqual(['blue', 'green']);
    expect(submitted![0].body.currencies).toEqual(['blue', 'green']);
    for (const call of [quoted, submitted]) {
      const input = call![0].body.steps[0].input;
      expect(input).toMatchObject({
        steps: 1000,
        lrWarmupSteps: 1000,
        rankDropout: 0.1,
        captionDropoutRate: 0,
        trainConv: true,
      });
      expect(input).not.toHaveProperty('resolution');
    }
  });

  it("checks the source run's trigger word again, and submits nothing when it is refused", async () => {
    getWorkflow.mockResolvedValue({
      data: {
        steps: [
          {
            ...sourceRun.data.steps[0],
            input: {
              ...sourceRun.data.steps[0].input,
              triggerWord: 'mystyle',
            },
          },
        ],
      },
    });
    const calls = submitWorkflow.mock.calls.length;
    const refuse = vi.fn(async () => {
      throw new TrainingTextRefusedError('blocked');
    });
    await expect(continueTraining(client, opts, { checkText: refuse })).rejects.toBeInstanceOf(
      TrainingTextRefusedError
    );
    expect(refuse).toHaveBeenCalledWith({ triggerWord: 'mystyle' });
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it("checks the licence of the source run's model again, and submits nothing when it is not accepted", async () => {
    getWorkflow.mockResolvedValue({
      data: {
        steps: [
          {
            ...sourceRun.data.steps[0],
            input: { ...sourceRun.data.steps[0].input, ecosystem: 'minimaxh3image' },
          },
        ],
      },
    });
    const calls = submitWorkflow.mock.calls.length;
    const refuse = vi.fn(async (input: Parameters<TrainingTextCheck>[0]) => {
      if ('licenseEcosystem' in input) throw new TrainingTextRefusedError('Accept the licence.');
    });
    await expect(continueTraining(client, opts, { checkText: refuse })).rejects.toBeInstanceOf(
      TrainingTextRefusedError
    );
    expect(refuse).toHaveBeenCalledWith({ licenseEcosystem: 'minimaxh3image' });
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('a paid-only choice is charged in the paid account only, for both the quote and the submit', async () => {
    getWorkflow.mockResolvedValue(sourceRun);
    submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 1400 } } });
    await continueTrainingWhatIf(client, { ...opts, currencies: ['green'] });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    await continueTraining(client, { ...opts, currencies: ['green'] }, { checkText });
    const [quoted, submitted] = submitWorkflow.mock.calls.slice(-2);
    expect(quoted![0].body.currencies).toEqual(['green']);
    expect(submitted![0].body.currencies).toEqual(['green']);
  });

  it('falls back to blue + yellow when none (or none valid) are sent', async () => {
    getWorkflow.mockResolvedValue(sourceRun);
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    await continueTraining(client, { ...opts, currencies: ['red'] }, { checkText });
    expect(submitWorkflow.mock.calls.at(-1)![0].body.currencies).toEqual(['blue', 'yellow']);
  });
});

describe('keep-training base model pin', () => {
  const illustrious = 'urn:air:sdxl:checkpoint:civitai:795765@889818';
  const source = (input: Record<string, unknown>) => ({
    data: {
      steps: [
        {
          $type: 'training',
          input: { engine: 'ai-toolkit', ecosystem: 'sdxl', epochs: 10, steps: 2000, ...input },
          output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
        },
      ],
    },
  });
  const opts = { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 };

  it("continues on the source run's pinned base, for both the quote and the submit", async () => {
    getWorkflow.mockResolvedValue(source({ model: illustrious }));
    submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 1400 } } });
    await continueTrainingWhatIf(client, opts);
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    await continueTraining(client, opts, { checkText });
    const [quoted, submitted] = submitWorkflow.mock.calls.slice(-2);
    expect(quoted![0].body.steps[0].input.model).toBe(illustrious);
    expect(submitted![0].body.steps[0].input.model).toBe(illustrious);
  });

  it('sends no model when the source run had no pin', async () => {
    getWorkflow.mockResolvedValue(source({}));
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    await continueTraining(client, opts, { checkText });
    expect('model' in submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input).toBe(false);
  });

  it("keeps an edit run's sample input images paired with its prompts", async () => {
    const samples = {
      prompts: ['ohwx, make it night'],
      sourceImages: ['https://orch.example/blobs/a.png'],
    };
    getWorkflow.mockResolvedValue(source({ ecosystem: 'flux2klein', samples }));
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    await continueTraining(client, opts, { checkText });
    expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.samples).toEqual(samples);
  });
});

describe('ACE-Step sample prompts', () => {
  const tagged =
    'koronba, <CAPTION>\nA fast chiptune track.\n</CAPTION>\n<LYRICS>\n[Verse]\nla la\n</LYRICS>\n<DURATION>\n86\n</DURATION>\n<LANGUAGE>\nja\n</LANGUAGE>';
  const run = (ecosystem: string, prompts: string[]) => ({
    ...baseRun(),
    ecosystem,
    modelVariant: ecosystem === 'ace_step_15_xl' ? 'base' : undefined,
    trigger: 'koronba',
    prompts,
  });

  it('sends the caption as the prompt and the other tags as overrides, on every ACE-Step model', async () => {
    for (const ecosystem of ['ace_step_15', 'ace_step_15_xl']) {
      submitWorkflow.mockResolvedValueOnce({ data: { id: `wf-${ecosystem}` } });
      await submitTraining(client, run(ecosystem, [tagged, 'koronba, ambient drone']));
      const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
      expect(input.samples.prompts).toEqual([
        'koronba, A fast chiptune track.',
        'koronba, ambient drone',
      ]);
      expect(input.samplesOverrides).toEqual([
        { lyrics: '[Verse]\nla la', duration: 86, language: 'ja' },
        {},
      ]);
    }
  });

  it('sends no overrides when no prompt is tagged, and leaves other audio models alone', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-plain' } });
    await submitTraining(client, run('ace_step_15_xl', ['koronba, ambient drone']));
    expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input).not.toHaveProperty(
      'samplesOverrides'
    );

    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-yue2' } });
    await submitTraining(client, run('yue2', [tagged]));
    const yue2 = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect(yue2).not.toHaveProperty('samplesOverrides');
    expect(yue2.samples.prompts).toEqual(['A fast chiptune track.\n[Lyrics]\n[Verse]\nla la']);
  });

  describe('keep training', () => {
    const source = (input: Record<string, unknown>) => ({
      data: {
        steps: [
          {
            $type: 'training',
            input: {
              engine: 'ai-toolkit',
              ecosystem: 'ace_step_15_xl',
              modelVariant: 'base',
              epochs: 10,
              steps: 2000,
              ...input,
            },
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    const opts = { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 };

    it('splits the tags out of a source run that sent them in the prompt', async () => {
      getWorkflow.mockResolvedValue(source({ samples: { prompts: [tagged] } }));
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(client, opts, { checkText });
      const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
      expect(input.samples).toEqual({ prompts: ['koronba, A fast chiptune track.'] });
      expect(input.samplesOverrides).toEqual([
        { lyrics: '[Verse]\nla la', duration: 86, language: 'ja' },
      ]);
    });

    it("keeps a source run's own overrides", async () => {
      const samples = { prompts: ['koronba, A fast chiptune track.'] };
      const samplesOverrides = [{ lyrics: 'hey', duration: 30 }];
      getWorkflow.mockResolvedValue(source({ samples, samplesOverrides }));
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(client, opts, { checkText });
      const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
      expect(input.samples).toEqual(samples);
      expect(input.samplesOverrides).toEqual(samplesOverrides);
    });
  });
});

describe('keep-training a published run', () => {
  it("starts unpublished, with no link to the source run's model", async () => {
    getWorkflow.mockResolvedValue({
      data: {
        metadata: {
          name: 'phaser',
          trigger: 'ohwx',
          matureCount: 0,
          published: true,
          modelId: 3057695,
          modelVersionId: 3478834,
        },
        steps: [
          {
            $type: 'training',
            input: { engine: 'ai-toolkit', ecosystem: 'sdxl', epochs: 10, steps: 2000 },
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    await continueTraining(
      client,
      { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 },
      { checkText }
    );
    const { metadata } = submitWorkflow.mock.calls.at(-1)![0].body;
    expect(metadata).not.toHaveProperty('published');
    expect(metadata).not.toHaveProperty('modelId');
    expect(metadata).not.toHaveProperty('modelVersionId');
    expect(metadata).toMatchObject({ name: 'phaser (further)', trigger: 'ohwx' });
  });
});

describe('keep-training checkpoint reference', () => {
  const source = (input: Record<string, unknown>) => ({
    data: {
      steps: [
        {
          $type: 'training',
          input: { engine: 'ai-toolkit', epochs: 10, steps: 2000, ...input },
          output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
        },
      ],
    },
  });
  const opts = { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 };

  it.each([
    ['mossImage', 'moss'],
    ['flux2klein', 'flux2'],
    ['flux3klein', 'flux3'],
    ['wan', 'wanvideo'],
    ['sdxl', 'sdxl'],
  ])(
    'names a %s checkpoint by the ecosystem the orchestrator checks it against',
    async (ecosystem, air) => {
      getWorkflow.mockResolvedValue(source({ ecosystem }));
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(client, opts, { checkText });
      expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.continueFrom).toBe(
        `urn:air:${air}:lora:orchestrator:blob@blob-10`
      );
    }
  );
});

describe('custom base model', () => {
  const custom = 'urn:air:sdxl:checkpoint:civitai:1@2';

  it('trains an SDXL run on the pasted base', async () => {
    getResource.mockResolvedValueOnce({ data: { air: custom, fileFormat: 'SafeTensor' } });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-custom' } });
    await submitTrainingBatch(client, [{ ...baseRun(), customModel: custom }], { checkText });
    expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.model).toBe(custom);
  });

  it('refuses a base the site removed before charging, asking about the version it resolved to', async () => {
    const calls = submitWorkflow.mock.calls.length;
    getResource.mockResolvedValueOnce({
      data: { air: 'urn:air:sdxl:checkpoint:civitai:1@2', fileFormat: 'SafeTensor' },
    });
    const customModelTrainable = vi.fn().mockResolvedValue(false);
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), customModel: custom }], {
        checkText,
        customModelTrainable,
      })
    ).rejects.toThrow(/runs\[0\]\.customModel: custom model could not be found/i);
    expect(customModelTrainable).toHaveBeenCalledWith(2);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('refuses a custom base on an ecosystem that would train on its official base instead', async () => {
    const calls = submitWorkflow.mock.calls.length;
    getResource.mockClear();
    await expect(
      submitTrainingBatch(
        client,
        [
          baseRun(),
          { ...baseRun(), ecosystem: 'mossImage', modelVariant: 'base', customModel: custom },
        ],
        { checkText }
      )
    ).rejects.toThrow(/runs\[1\]\.customModel/);
    expect(getResource).not.toHaveBeenCalled();
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it.each([
    {
      case: 'a version of another model',
      // The orchestrator resolves the version alone: 782602 is a Flux.1 LoRA of model 699409.
      resource: {
        status: 200,
        data: { air: 'urn:air:flux1:lora:civitai:699409@782602', fileFormat: 'safeTensor' },
      },
      message: 'Custom model could not be found.',
    },
    {
      case: 'no version at all',
      resource: { status: 404 },
      message: 'Custom model could not be found.',
    },
    {
      case: 'a LoRA',
      resource: {
        status: 200,
        data: { air: 'urn:air:sdxl:lora:civitai:133005@782602', fileFormat: 'safeTensor' },
      },
      message: 'Custom model is not a checkpoint.',
    },
  ])('refuses a custom base that names $case before charging', async ({ resource, message }) => {
    getResource.mockResolvedValueOnce({
      data: resource.data,
      response: { status: resource.status },
    });
    submitWorkflow.mockClear();
    await expect(
      submitTrainingBatch(
        client,
        [{ ...baseRun(), customModel: 'urn:air:sdxl:checkpoint:civitai:133005@782602' }],
        { checkText }
      )
    ).rejects.toThrow(message);
    expect(submitWorkflow).not.toHaveBeenCalled();
  });
});

describe('retired base', () => {
  const wan21 = cardByType('wan')!.versions.find((v) => v.modelVariant === '2.1')!;
  const hunyuan = cardByType('hunyuan')!.versions[0]!;
  const wanRun = (model: string): TrainingRunInput => ({
    ...baseRun(),
    ecosystem: 'wan',
    modelVariant: '2.1',
    model,
  });

  it('refuses a run on the Hunyuan base, which the orchestrator trains as Wan 2.1', async () => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(submitTrainingBatch(client, [wanRun(hunyuan.air)], { checkText })).rejects.toThrow(
      /runs\[0\]\.model/
    );
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('still submits a Wan 2.1 run', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-wan' } });
    await submitTrainingBatch(client, [wanRun(wan21.air)], { checkText });
    expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.model).toBe(wan21.air);
  });

  it('refuses an Ideogram 4 run that names no model, which would train on the ecosystem default', async () => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), ecosystem: 'ideogram4' }], { checkText })
    ).rejects.toThrow(/runs\[0\]\.ecosystem/);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('refuses to keep training an Ideogram 4 run, quote or submit', async () => {
    getWorkflow.mockResolvedValue({
      data: {
        steps: [
          {
            $type: 'training',
            input: { engine: 'ai-toolkit', ecosystem: 'ideogram4', epochs: 10, steps: 2000 },
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    const calls = submitWorkflow.mock.calls.length;
    const opts = { workflowId: 'wf-id4', fromEpoch: 10, addEpochs: 5 };
    await expect(continueTrainingWhatIf(client, opts)).rejects.toThrow(/no longer offered/);
    await expect(continueTraining(client, opts, { checkText })).rejects.toThrow(
      /no longer offered/
    );
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  const wanSource = (model: string) => ({
    data: {
      steps: [
        {
          $type: 'training',
          input: {
            engine: 'ai-toolkit',
            ecosystem: 'wan',
            modelVariant: '2.1',
            model,
            epochs: 10,
            steps: 2000,
          },
          output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
        },
      ],
    },
  });
  const wanOpts = { workflowId: 'wf-wan-src', fromEpoch: 10, addEpochs: 5 };

  it('refuses to keep training a Hunyuan run, whose ecosystem (wan) is still offered', async () => {
    getWorkflow.mockResolvedValue(wanSource(hunyuan.air));
    const calls = submitWorkflow.mock.calls.length;
    await expect(continueTrainingWhatIf(client, wanOpts)).rejects.toThrow(/no longer offered/);
    await expect(continueTraining(client, wanOpts, { checkText })).rejects.toThrow(
      /no longer offered/
    );
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('still keeps training a Wan 2.1 run', async () => {
    getWorkflow.mockResolvedValue(wanSource(wan21.air));
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-wan-next' } });
    await continueTraining(client, wanOpts, { checkText });
    expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.model).toBe(wan21.air);
  });
});

describe('sample input images', () => {
  const kleinRun = (): TrainingRunInput => ({
    ...baseRun(),
    ecosystem: 'flux2klein',
    modelVariant: '9b',
    prompts: ['ohwx, make it night', 'ohwx, add snow'],
  });
  const images = ['https://orch.example/blobs/a.png', 'https://orch.example/blobs/b.png'];

  it('sends them on the samples, beside the prompts they pair with', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-edit' } });
    await submitTrainingBatch(client, [{ ...kleinRun(), sourceImages: images }], { checkText });
    expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.samples).toEqual({
      prompts: ['ohwx, make it night', 'ohwx, add snow'],
      sourceImages: images,
    });
  });

  it('sends no sourceImages key on a text-only run', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-text' } });
    await submitTraining(client, kleinRun());
    const samples = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.samples;
    expect('sourceImages' in samples).toBe(false);
  });

  it('refuses images a run cannot use, or that do not pair one-to-one, before submitting', async () => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), sourceImages: [images[0]!] }], { checkText })
    ).rejects.toThrow(/runs\[0\]\.sourceImages are not supported for this model/);
    await expect(
      submitTrainingBatch(client, [{ ...kleinRun(), sourceImages: [images[0]!] }], { checkText })
    ).rejects.toThrow(/runs\[0\]\.sourceImages must have one image per sample prompt/);
    await expect(
      submitTrainingBatch(client, [{ ...kleinRun(), sourceImages: [images[0]!, ''] }], {
        checkText,
      })
    ).rejects.toThrow(/runs\[0\]\.sourceImages must be an array of image URLs/);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });
});

describe('edit LoRA pairs', () => {
  const pair = (n: string, instruction = 'add a smiley') => [
    { air: `blob-start-${n}`, caption: '', path: `control_1/pair_${n}.png` },
    { air: `blob-result-${n}`, caption: instruction, path: `main/pair_${n}.jpg` },
  ];
  const editRun = (): TrainingRunInput => ({
    ...baseRun(),
    ecosystem: 'flux2klein',
    modelVariant: '9b',
    editTraining: true,
    items: [...pair('0001'), ...pair('0002')],
  });

  it('sends the pairs as blobs placed by path, flagged as edit training', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-pairs' } });
    await submitTrainingBatch(client, [editRun()], { checkText });
    const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect(input.trainingData).toEqual({ type: 'blobs', items: editRun().items });
    expect(input.isEditTraining).toBe(true);
  });

  it('keeps a starting image shared by two pairs once per pair', async () => {
    const shared = [
      ...pair('0001'),
      { air: 'blob-start-0001', caption: '', path: 'control_1/pair_0002.png' },
      { air: 'blob-result-0002', caption: 'add a hat', path: 'main/pair_0002.png' },
    ];
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-shared' } });
    await submitTraining(client, { ...editRun(), items: shared });
    expect(
      submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.trainingData.items
    ).toHaveLength(4);
  });

  it('never flags a plain dataset as edit training', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-plain' } });
    await submitTraining(client, { ...editRun(), editTraining: undefined, items: baseRun().items });
    const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect('isEditTraining' in input).toBe(false);
  });

  it.each([
    ['on a model without edit training', { ecosystem: 'sdxl' }, /editTraining is not supported/],
    [
      'with a result missing its start',
      { items: [pair('0001')[1]!] },
      /pair pair_0001 is missing an image/,
    ],
    [
      'with a start missing its result',
      { items: [pair('0001')[0]!] },
      /pair pair_0001 is missing an image/,
    ],
    [
      'with a result missing its instruction',
      { items: pair('0001', ' ') },
      /caption must hold the instruction/,
    ],
    [
      'with a path outside the two folders',
      { items: [{ air: 'b', caption: 'x', path: 'control_2/pair_0001.png' }, ...pair('0001')] },
      /path must be control_1\/<name> or main\/<name>/,
    ],
    [
      'with paths on a plain dataset',
      { editTraining: false },
      /carry a path only for edit training/,
    ],
  ])('refuses pairs %s, before submitting', async (_label, over, error) => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(
      submitTrainingBatch(client, [{ ...editRun(), ...over } as TrainingRunInput], { checkText })
    ).rejects.toThrow(error);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('keeps training a pair dataset as an edit LoRA', async () => {
    getWorkflow.mockResolvedValue({
      data: {
        steps: [
          {
            $type: 'training',
            input: {
              engine: 'ai-toolkit',
              ecosystem: 'flux2klein',
              epochs: 10,
              steps: 2000,
              isEditTraining: true,
              trainingData: { type: 'blobs', items: pair('0001') },
            },
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    await continueTraining(
      client,
      { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 },
      { checkText }
    );
    const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect(input.isEditTraining).toBe(true);
    expect(input.trainingData.items).toEqual(pair('0001'));
  });
});

describe('Prodigy learning rate', () => {
  // Prodigy finds its own step size and expects lr 1; the orchestrator refuses lr >= 0.1 for
  // anything else. The main trainer couples the two the same way.
  it('sends lr 1 for a Prodigy run, whatever the run carries', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-prodigy' } });
    await submitTraining(client, { ...baseRun(), optimizer: 'Prodigy' });
    const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect(input).toMatchObject({ optimizerType: 'prodigy', lr: 1, textEncoderLr: 1 });
    expect(input.trainTextEncoder).toBe(true);
  });

  it('keeps the text encoder off for a Prodigy run that does not train it', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-prodigy-te-off' } });
    await submitTraining(client, { ...baseRun(), optimizer: 'Prodigy', textEncoderLr: 0 });
    const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect(input).toMatchObject({ lr: 1, textEncoderLr: 0, trainTextEncoder: false });
  });

  it('leaves the rate alone for other optimizers', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-adafactor' } });
    await submitTraining(client, baseRun());
    const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect(input).toMatchObject({ lr: 5e-4, textEncoderLr: 5e-5 });
  });

  it('refuses a Prodigy-level rate on another optimizer before anything is submitted', async () => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), unetLr: 1 }], { checkText })
    ).rejects.toThrow(/unetLr must be less than 0.1 for non-Prodigy optimizers/);
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), textEncoderLr: 0.1 }], { checkText })
    ).rejects.toThrow(/textEncoderLr must be less than 0.1 for non-Prodigy optimizers/);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });
});

describe('text encoder on a model that cannot train it', () => {
  const lastInput = () => submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
  const sourceRun = (ecosystem: string) => ({
    data: {
      steps: [
        {
          $type: 'training',
          input: {
            engine: 'ai-toolkit',
            ecosystem,
            epochs: 10,
            steps: 1500,
            textEncoderLr: 1e-4,
            trainTextEncoder: true,
          },
          output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
        },
      ],
    },
  });
  const continueOpts = { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 };

  // One ecosystem per class the in-app trainer locks; flux2klein also carries the Studio-only edit cards.
  describe.each([
    'anima',
    'krea2',
    'flux1',
    'flux2klein',
    'qwen',
    'zimageturbo',
    'boogu',
    'wan',
    'ltx2',
  ])('%s', (ecosystem) => {
    it('sends the text encoder off, whatever rate the run carries', async () => {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-locked' } });
      await submitTraining(client, { ...baseRun(), ecosystem, textEncoderLr: 1e-4 });
      expect(lastInput()).toMatchObject({ textEncoderLr: 0, trainTextEncoder: false });
    });

    it('keeps it off under Prodigy', async () => {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-locked-prodigy' } });
      await submitTraining(client, { ...baseRun(), ecosystem, optimizer: 'Prodigy' });
      expect(lastInput()).toMatchObject({ lr: 1, textEncoderLr: 0, trainTextEncoder: false });
    });

    it('accepts a stale Prodigy-level rate rather than refusing it', async () => {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-locked-stale' } });
      await submitTrainingBatch(client, [{ ...baseRun(), ecosystem, textEncoderLr: 1 }], {
        checkText,
      });
      expect(lastInput()).toMatchObject({ textEncoderLr: 0, trainTextEncoder: false });
    });

    it('turns it off when continuing a run submitted with it on', async () => {
      getWorkflow.mockResolvedValueOnce(sourceRun(ecosystem));
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-locked-next' } });
      await continueTraining(client, continueOpts, { checkText });
      expect(lastInput()).toMatchObject({ textEncoderLr: 0, trainTextEncoder: false });
    });
  });

  it.each(['mossImage', 'flux3klein'])(
    'leaves a default-off ecosystem the user turned on alone (%s)',
    async (ecosystem) => {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-default-off' } });
      await submitTraining(client, { ...baseRun(), ecosystem, textEncoderLr: 1e-4 });
      expect(lastInput()).toMatchObject({ textEncoderLr: 1e-4, trainTextEncoder: true });
    }
  );

  it('still trains the text encoder on a model that supports it', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-sdxl-te' } });
    await submitTraining(client, { ...baseRun(), textEncoderLr: 1e-4 });
    expect(lastInput()).toMatchObject({ textEncoderLr: 1e-4, trainTextEncoder: true });
  });

  it('keeps the text encoder on when continuing a model that supports it', async () => {
    getWorkflow.mockResolvedValueOnce(sourceRun('sdxl'));
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-sdxl-next' } });
    await continueTraining(client, continueOpts, { checkText });
    expect(lastInput()).toMatchObject({ textEncoderLr: 1e-4, trainTextEncoder: true });
  });
});

describe('mature charge: Blue first, never Green', () => {
  const nsfwHead = (level: string | null) => ({
    response: new Response(null, {
      status: 204,
      headers: level ? { 'X-NSFW-Level': level } : {},
    }),
  });
  const matureSource = (id: string, meta: Record<string, unknown> = {}) => ({
    data: {
      id,
      metadata: meta,
      steps: [
        {
          $type: 'training',
          input: {
            engine: 'ai-toolkit',
            ecosystem: 'sdxl',
            epochs: 10,
            steps: 2000,
            trainingData: {
              type: 'blobs',
              items: [
                { air: 'urn:air:other:blob:civitai:blob@safe-1', caption: 'a' },
                { air: 'urn:air:other:blob:civitai:blob@spicy-2', caption: 'b' },
              ],
            },
          },
          output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
        },
      ],
    },
  });
  const rateSpicy = (args: { path: { blobId: string } }) =>
    Promise.resolve(nsfwHead(args.path.blobId === 'spicy-2' ? 'R' : 'PG'));

  describe('fresh submit', () => {
    it('a non-mature run: manual, no unlock, and the currencies the user picked (unchanged)', async () => {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-a' } });
      await submitTraining(client, { ...baseRun(), currencies: ['blue', 'green'] });
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect(body.upgradeMode).toBe('manual');
      expect('allowMatureContent' in body).toBe(false);
      expect(body.currencies).toEqual(['blue', 'green']);
    });

    it('a non-mature run with no pick still falls back to blue + yellow', async () => {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-b' } });
      await submitTraining(client, baseRun());
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect(body.upgradeMode).toBe('manual');
      expect('allowMatureContent' in body).toBe(false);
      expect(body.currencies).toEqual(['blue', 'yellow']);
    });

    it('a paid-only mature run is charged in Yellow only — no Blue, never Green', async () => {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-c2' } });
      await submitTraining(client, { ...baseRun(), currencies: ['green'] }, {}, true);
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect('allowMatureContent' in body).toBe(false);
      expect(body.currencies).toEqual(['yellow']);
    });

    it('refuses a Green-paid sweep priced as not mature that the server rates mature, rating it once', async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      const before = submitWorkflow.mock.calls.length;
      const items = [
        { air: 'urn:air:other:blob:civitai:blob@safe-1', caption: 'a' },
        { air: 'urn:air:other:blob:civitai:blob@spicy-2', caption: 'b' },
      ];
      const err = await submitTrainingBatch(
        client,
        [
          { ...baseRun(), items, currencies: ['blue', 'green'] },
          { ...baseRun(), epochs: 12, items, currencies: ['blue', 'green'] },
        ],
        { checkText }
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MatureRepriceError);
      // So the Data step can mark the image the server counted, whatever its tile said.
      expect((err as MatureRepriceError).ratings).toEqual({
        verdicts: {},
        levels: { [items[0].air]: 'PG', [items[1].air]: 'R' },
      });
      expect(submitWorkflow.mock.calls.length).toBe(before);
      expect(headBlob).toHaveBeenCalledTimes(2);
      for (const [args] of headBlob.mock.calls) expect(args.query?.workflowId).toBeUndefined();
    });

    // An unreadable image on a Green charge is refused, not priced (civitai/civitai#10541).
    const unreadableSpicy = (args: { path: { blobId: string } }) =>
      args.path.blobId === 'spicy-2'
        ? Promise.resolve({ response: new Response(null, { status: 503 }) })
        : Promise.resolve(nsfwHead('PG'));
    const twoItems = [
      { air: 'urn:air:other:blob:civitai:blob@safe-1', caption: 'a' },
      { air: 'urn:air:other:blob:civitai:blob@spicy-2', caption: 'b' },
    ];

    it('refuses a Green run priced as not mature when an image cannot be read, charging nothing', async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(unreadableSpicy);
      const before = submitWorkflow.mock.calls.length;
      const refused = submitTrainingBatch(
        client,
        [{ ...baseRun(), items: twoItems, currencies: ['blue', 'green'] }],
        { checkText }
      );
      await expect(refused).rejects.toBeInstanceOf(DatasetUnreadableError);
      await expect(refused).rejects.toMatchObject({ unreadable: 1 });
      await expect(refused).rejects.not.toThrow(/mature/i);
      expect(submitWorkflow.mock.calls.length).toBe(before);
    });

    it('refuses the whole batch when one run of it has an unreadable image: no run is submitted', async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(unreadableSpicy);
      const before = submitWorkflow.mock.calls.length;
      await expect(
        submitTrainingBatch(
          client,
          [
            {
              ...baseRun(),
              items: [{ air: 'urn:air:other:blob:civitai:blob@safe-1', caption: 'a' }],
              currencies: ['blue', 'green'],
            },
            { ...baseRun(), items: twoItems, currencies: ['blue', 'green'] },
          ],
          { checkText }
        )
      ).rejects.toBeInstanceOf(DatasetUnreadableError);
      expect(submitWorkflow.mock.calls.length).toBe(before);
    });

    it('an unreadable image on a charge with no Green submits on the currencies picked', async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(unreadableSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-ny' } });
      const { workflowIds } = await submitTrainingBatch(
        client,
        [{ ...baseRun(), items: twoItems, currencies: ['blue', 'yellow'] }],
        { checkText }
      );
      expect(workflowIds).toEqual(['wf-ny']);
      expect(submitWorkflow.mock.calls.at(-1)![0].body.currencies).toEqual(['blue', 'yellow']);
    });

    it('an unreadable image on a run priced as mature submits out of Green', async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(unreadableSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-pm' } });
      await submitTrainingBatch(
        client,
        [
          {
            ...baseRun(),
            items: twoItems,
            currencies: ['blue', 'green'],
            meta: { name: 'm', matureCount: 1 },
          },
        ],
        { checkText }
      );
      expect(submitWorkflow.mock.calls.at(-1)![0].body.currencies).toEqual(['blue', 'yellow']);
    });
  });

  describe('train further', () => {
    const opts = { fromEpoch: 10, addEpochs: 5, currencies: ['blue', 'green'] };

    it('quotes a mature source with its mature count, on a manual body with no unlock', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-q1'));
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 900 } } });
      const quote = await continueTrainingWhatIf(client, { ...opts, workflowId: 'wf-q1' });
      expect(quote.matureCount).toBe(1);
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect(body.upgradeMode).toBe('manual');
      expect('allowMatureContent' in body).toBe(false);
    });

    it('a paid-only mature continuation is charged in Yellow only — no Blue, never Green', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-r3'));
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(
        client,
        { ...opts, workflowId: 'wf-r3', currencies: ['green'], quotedMatureCount: 1 },
        { checkText }
      );
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect('allowMatureContent' in body).toBe(false);
      expect(body.currencies).toEqual(['yellow']);
    });

    it('a non-mature source: manual, no unlock, currencies unchanged', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-n1'));
      headBlob.mockImplementation(() => Promise.resolve(nsfwHead('PG13')));
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(client, { ...opts, workflowId: 'wf-n1' }, { checkText });
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect(body.upgradeMode).toBe('manual');
      expect('allowMatureContent' in body).toBe(false);
      expect(body.currencies).toEqual(['blue', 'green']);
    });

    it('rates the dataset with a HEAD that never carries a workflowId', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-h1'));
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 900 } } });
      await continueTrainingWhatIf(client, { ...opts, workflowId: 'wf-h1' });
      expect(headBlob).toHaveBeenCalledTimes(2);
      for (const [args] of headBlob.mock.calls) {
        expect(JSON.stringify(args)).not.toMatch(/workflowId/i);
        expect(args.query?.workflowId).toBeUndefined();
      }
      expect(headBlob.mock.calls.map(([a]) => a.path.blobId).sort()).toEqual(['safe-1', 'spicy-2']);
    });

    it('counts a repeated mature image once when re-rating a run trained with repeats', async () => {
      const source = matureSource('wf-rep1');
      const spicy = 'urn:air:other:blob:civitai:blob@spicy-2';
      source.data.steps[0]!.input.trainingData.items = [
        { air: 'urn:air:other:blob:civitai:blob@safe-1', caption: 'a' },
        ...[1, 2, 3].map((k) => ({ air: spicy, caption: 'b', path: `repeat_0002_${k}.png` })),
      ];
      getWorkflow.mockResolvedValue(source);
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 900 } } });
      const quote = await continueTrainingWhatIf(client, { ...opts, workflowId: 'wf-rep1' });
      expect(quote.matureCount).toBe(1);
      expect(headBlob.mock.calls.map(([a]) => a.path.blobId).sort()).toEqual(['safe-1', 'spicy-2']);
    });

    it('rates a source once per page: the quote and the submit share the probe', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-c1'));
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 900 } } });
      await continueTrainingWhatIf(client, { ...opts, workflowId: 'wf-c1' });
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(
        client,
        { ...opts, workflowId: 'wf-c1', quotedMatureCount: 1 },
        { checkText }
      );
      expect(headBlob).toHaveBeenCalledTimes(2);
    });

    it('rates the dataset again after a probe with a failed HEAD', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-f1'));
      headBlob.mockReset();
      headBlob.mockRejectedValueOnce(new Error('network')).mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValue({ data: { cost: { total: 900 } } });
      await continueTrainingWhatIf(client, { ...opts, workflowId: 'wf-f1' });
      const again = await continueTrainingWhatIf(client, { ...opts, workflowId: 'wf-f1' });
      expect(again.matureCount).toBe(1);
      expect(headBlob).toHaveBeenCalledTimes(4);
      submitWorkflow.mockReset();
    });

    it("trusts a source's stamped mature count without probing, but probes when it says 0", async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      getWorkflow.mockResolvedValue(matureSource('wf-m1', { matureCount: 3 }));
      submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 900 } } });
      const stamped = await continueTrainingWhatIf(client, { ...opts, workflowId: 'wf-m1' });
      expect(stamped.matureCount).toBe(3);
      expect(headBlob).not.toHaveBeenCalled();

      getWorkflow.mockResolvedValue(matureSource('wf-m0', { matureCount: 0 }));
      submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 900 } } });
      const probed = await continueTrainingWhatIf(client, { ...opts, workflowId: 'wf-m0' });
      expect(probed.matureCount).toBe(1);
      expect(headBlob).toHaveBeenCalledTimes(2);
    });

    const unreadableSource = (args: { path: { blobId: string } }) =>
      args.path.blobId === 'spicy-2'
        ? Promise.resolve({ response: new Response(null, { status: 503 }) })
        : Promise.resolve(nsfwHead('PG'));

    it('refuses a Green continuation quoted as not mature when a source image cannot be read', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-u1'));
      headBlob.mockReset();
      headBlob.mockImplementation(unreadableSource);
      const before = submitWorkflow.mock.calls.length;
      const refused = continueTraining(client, { ...opts, workflowId: 'wf-u1' }, { checkText });
      await expect(refused).rejects.toBeInstanceOf(DatasetUnreadableError);
      await expect(refused).rejects.toMatchObject({ unreadable: 1 });
      expect(submitWorkflow.mock.calls.length).toBe(before);
    });

    it('a continuation quoted as mature with an unreadable source image submits out of Green', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-u2'));
      headBlob.mockReset();
      headBlob.mockImplementation(unreadableSource);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(
        client,
        { ...opts, workflowId: 'wf-u2', quotedMatureCount: 1 },
        { checkText }
      );
      expect(submitWorkflow.mock.calls.at(-1)![0].body.currencies).toEqual(['blue', 'yellow']);
    });

    it('a continuation with no Green and an unreadable source image submits', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-u3'));
      headBlob.mockReset();
      headBlob.mockImplementation(unreadableSource);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(
        client,
        { ...opts, workflowId: 'wf-u3', currencies: ['blue', 'yellow'] },
        { checkText }
      );
      expect(submitWorkflow.mock.calls.at(-1)![0].body.currencies).toEqual(['blue', 'yellow']);
    });
  });

  // Why no unlock: see chargeFields in train-core.ts.
  describe('Blue pays for a mature dataset, member or not', () => {
    const items = [
      { air: 'urn:air:other:blob:civitai:blob@safe-1', caption: 'a' },
      { air: 'urn:air:other:blob:civitai:blob@spicy-2', caption: 'b' },
    ];

    // Mirrors the orchestrator's payer rule and must change with it: with allowMatureContent true it
    // won't charge a non-member's Blue (only Yellow); otherwise it charges the body's currencies, in order.
    const nonMemberPayers = (body: { allowMatureContent?: boolean; currencies?: string[] }) =>
      body.allowMatureContent === true
        ? (body.currencies ?? []).filter((c) => c === 'yellow')
        : body.currencies ?? [];

    it("a non-member's mature run is paid Blue first, not forced to Yellow, and never Green", async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow
        .mockResolvedValueOnce({ data: { id: 'wf-pay-safe' } })
        .mockResolvedValueOnce({ data: { id: 'wf-pay-mature' } });
      const run = { ...baseRun(), currencies: ['blue', 'green'] };
      await submitTrainingBatch(client, [run], { checkText });
      const safe = nonMemberPayers(submitWorkflow.mock.calls.at(-1)![0].body);
      await submitTrainingBatch(client, [{ ...run, items, meta: { name: 'm', matureCount: 1 } }], {
        checkText,
      });
      const mature = nonMemberPayers(submitWorkflow.mock.calls.at(-1)![0].body);
      expect(safe).toEqual(['blue', 'green']);
      expect(mature).toEqual(['blue', 'yellow']);
    });

    it('a fresh mature run needs no confirm and sends no unlock: Blue first, then Yellow', async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-blue1' } });
      const { workflowIds } = await submitTrainingBatch(
        client,
        [{ ...baseRun(), items, currencies: ['blue', 'yellow'] }],
        { checkText }
      );
      expect(workflowIds).toEqual(['wf-blue1']);
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect(body.upgradeMode).toBe('manual');
      expect('allowMatureContent' in body).toBe(false);
      expect(body.currencies).toEqual(['blue', 'yellow']);
    });

    it('a fresh mature run never charges Green: the paid part moves to Yellow', async () => {
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-blue2' } });
      await submitTrainingBatch(
        client,
        [
          {
            ...baseRun(),
            items,
            currencies: ['blue', 'green'],
            meta: { name: 'm', matureCount: 1 },
          },
        ],
        { checkText }
      );
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect('allowMatureContent' in body).toBe(false);
      expect(body.currencies).toEqual(['blue', 'yellow']);
    });

    it('refuses a Green-paid continuation the submit rates mature after a quote that was not', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-blue4'));
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      const before = submitWorkflow.mock.calls.length;
      const opts = { fromEpoch: 10, addEpochs: 5, workflowId: 'wf-blue4' };
      await expect(
        continueTraining(client, { ...opts, currencies: ['blue', 'green'] }, { checkText })
      ).rejects.toBeInstanceOf(MatureRepriceError);
      await expect(
        continueTraining(
          client,
          { ...opts, currencies: ['blue', 'green'], quotedMatureCount: 0 },
          { checkText }
        )
      ).rejects.toMatchObject({ matureCount: 1 });
      expect(submitWorkflow.mock.calls.length).toBe(before);
    });

    it('a quote that showed mature keeps the continuation out of Green when the submit lookup fails', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-blue5'));
      headBlob.mockReset();
      headBlob.mockImplementation(async () => ({ response: new Response(null, { status: 503 }) }));
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(
        client,
        {
          fromEpoch: 10,
          addEpochs: 5,
          currencies: ['blue', 'green'],
          workflowId: 'wf-blue5',
          quotedMatureCount: 1,
        },
        { checkText }
      );
      expect(submitWorkflow.mock.calls.at(-1)![0].body.currencies).toEqual(['blue', 'yellow']);
    });

    // Unlike a fresh run, a continuation can't tell a clean zero count from a stale cache, so the
    // Yellow the user was shown wins.
    it('a quote that showed mature keeps the continuation out of Green even when the submit counts none', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-blue6'));
      headBlob.mockReset();
      headBlob.mockImplementation(() => Promise.resolve(nsfwHead('PG')));
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(
        client,
        {
          fromEpoch: 10,
          addEpochs: 5,
          currencies: ['blue', 'green'],
          workflowId: 'wf-blue6',
          quotedMatureCount: 1,
        },
        { checkText }
      );
      expect(submitWorkflow.mock.calls.at(-1)![0].body.currencies).toEqual(['blue', 'yellow']);
    });

    it('a mature continuation needs no confirm and sends no unlock: Blue first, then Yellow', async () => {
      getWorkflow.mockResolvedValue(matureSource('wf-blue3'));
      headBlob.mockReset();
      headBlob.mockImplementation(rateSpicy);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
      await continueTraining(
        client,
        {
          fromEpoch: 10,
          addEpochs: 5,
          currencies: ['blue', 'green'],
          workflowId: 'wf-blue3',
          quotedMatureCount: 1,
        },
        { checkText }
      );
      const body = submitWorkflow.mock.calls.at(-1)![0].body;
      expect(body.upgradeMode).toBe('manual');
      expect('allowMatureContent' in body).toBe(false);
      expect(body.currencies).toEqual(['blue', 'yellow']);
      expect(body.metadata.matureCount).toBe(1);
    });
  });
});

describe('a model that is down', () => {
  const krea2 = cardByType('krea2')!.versions[0]!;
  const krea2Run = (): TrainingRunInput => ({ ...baseRun(), ecosystem: krea2.ecosystem });
  const down = (reason?: unknown) =>
    parseServiceStatus({
      available: true,
      blockedModels: [krea2.key],
      blockedModelReasons: reason === undefined ? undefined : { [krea2.key]: reason },
    });
  const orchestratorCalls = () =>
    [submitWorkflow, getWorkflow, getResource, headBlob].reduce(
      (n, f) => n + f.mock.calls.length,
      0
    );

  it('refuses the batch before any orchestrator call or trigger word check, with the reason', async () => {
    vi.clearAllMocks();
    const check = vi.fn(async () => undefined);
    await expect(
      submitTrainingBatch(client, [baseRun(), krea2Run()], {
        checkText: check,
        status: down('The provider is down.'),
      })
    ).rejects.toThrow('Krea 2 is temporarily unavailable for training. The provider is down.');
    expect(orchestratorCalls()).toBe(0);
    expect(check).not.toHaveBeenCalled();
  });

  it('refuses without a note when the reason is missing or not text', async () => {
    for (const status of [down(), down(42), down('   ')])
      await expect(
        submitTrainingBatch(client, [krea2Run()], { checkText, status })
      ).rejects.toThrow(/^Krea 2 is temporarily unavailable for training\.$/);
  });

  it('refuses keep-training on it, quote and submit, before anything is charged', async () => {
    getWorkflow.mockResolvedValue({
      data: {
        steps: [
          {
            $type: 'training',
            input: { engine: 'ai-toolkit', ecosystem: krea2.ecosystem, epochs: 10, steps: 2000 },
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    submitWorkflow.mockClear();
    const opts = { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 };
    await expect(continueTrainingWhatIf(client, opts, { status: down() })).rejects.toThrow(
      /Krea 2 is temporarily unavailable/
    );
    await expect(continueTraining(client, opts, { checkText, status: down() })).rejects.toThrow(
      /Krea 2 is temporarily unavailable/
    );
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('still submits other models, and Krea 2 once it is unblocked', async () => {
    submitWorkflow.mockResolvedValue({ data: { id: 'wf-ok' } });
    await submitTrainingBatch(client, [baseRun()], { checkText, status: down() });
    await submitTrainingBatch(client, [krea2Run()], {
      checkText,
      status: parseServiceStatus({ available: true, blockedModels: [] }),
    });
    expect(submitWorkflow).toHaveBeenCalledTimes(2);
    submitWorkflow.mockReset();
  });

  it('fails open on a malformed status', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-ok' } });
    const status = parseServiceStatus({ blockedModels: 'krea2', blockedModelReasons: [1] });
    await submitTrainingBatch(client, [krea2Run()], { checkText, status });
    expect(submitWorkflow).toHaveBeenCalledTimes(1);
  });
});

describe('Flux.2 (imageResourceTraining takes only a zip URL, the Studio holds blobs)', () => {
  const flux2 = cardByType('flux2')!.versions[0]!;
  const flux2Run = (over: Partial<TrainingRunInput> = {}): TrainingRunInput => ({
    ...baseRun(),
    ecosystem: flux2.ecosystem,
    engine: flux2.engine,
    model: flux2.air,
    ...over,
  });
  const message = 'Flux.2 is temporarily unavailable for training. Use another base model for now.';

  it.each([
    ['its catalog base', flux2Run()],
    [
      'a base the catalog does not name',
      flux2Run({ model: 'urn:air:flux2:checkpoint:civitai:9@9' }),
    ],
    [
      'the edit engine',
      flux2Run({ engine: 'flux2-dev-edit', model: 'urn:air:flux2:checkpoint:civitai:9@9' }),
    ],
  ])('refuses %s before any orchestrator call or trigger word check', async (_label, run) => {
    vi.clearAllMocks();
    const check = vi.fn(async () => undefined);
    for (const status of [undefined, parseServiceStatus(null)])
      await expect(
        submitTrainingBatch(client, [baseRun(), run], { checkText: check, status })
      ).rejects.toThrow(message);
    expect(submitWorkflow).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  // The batch cases above stop at validateRun's engine check; this one reaches the status path, which
  // must refuse a catalog Flux.2 base even when no status was loaded.
  it('reports its catalog base unavailable with or without a loaded status', () => {
    for (const status of [undefined, null, parseServiceStatus(null)])
      expect(unavailableRunMessage(flux2Run(), status)).toBe(message);
  });

  it('still sends an ai-toolkit run its dataset as a blob list', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-ai' } });
    await submitTraining(client, baseRun());
    const step = submitWorkflow.mock.calls.at(-1)![0].body.steps[0];
    expect(step.$type).toBe('training');
    expect(step.input.trainingData).toEqual({
      type: 'blobs',
      items: [{ air: 'blob-1', caption: 'ohwx, 1girl' }],
    });
  });
});

describe('keep-training a custom-base run while a sibling model is down', () => {
  const customAir = 'urn:air:sdxl:checkpoint:civitai:12345@67890';
  const source = {
    data: {
      steps: [
        {
          $type: 'training',
          input: {
            engine: 'ai-toolkit',
            ecosystem: 'sdxl',
            epochs: 10,
            steps: 2000,
            model: customAir,
          },
          output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
        },
      ],
    },
  };
  const opts = { workflowId: 'wf-src', fromEpoch: 10, addEpochs: 5 };

  it('is not refused for one blocked sibling in the ecosystem', async () => {
    getWorkflow.mockResolvedValue(source);
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-next' } });
    const status = parseServiceStatus({ blockedModels: ['pony'] });
    await expect(continueTraining(client, opts, { checkText, status })).resolves.toBe('wf-next');
  });

  it('is refused when its custom base itself is blocked', async () => {
    getWorkflow.mockResolvedValue(source);
    const status = parseServiceStatus({ blockedModels: [customAir] });
    await expect(continueTraining(client, opts, { checkText, status })).rejects.toThrow(
      'This custom model is blocked from training. Pick another.'
    );
  });
});

describe('the checkpoint a run actually trains', () => {
  it('refuses a run naming no base when its ecosystem default (SDXL 1.0) is blocked', async () => {
    submitWorkflow.mockClear();
    const status = parseServiceStatus({ blockedModels: ['sdxl'] });
    await expect(submitTrainingBatch(client, [baseRun()], { checkText, status })).rejects.toThrow(
      /^SDXL.* is temporarily unavailable for training\.$/
    );
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('lets a run pinned to a sibling base through while the default is blocked', async () => {
    const illustrious = cardByType('illustrious')!.versions[0]!;
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-ill' } });
    const status = parseServiceStatus({ blockedModels: ['sdxl'] });
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), model: illustrious.air }], { checkText, status })
    ).resolves.toEqual({ workflowIds: ['wf-ill'] });
  });

  it('checks a custom base by its own AIR, even when the base it overrides is blocked', async () => {
    const customAir = 'urn:air:sdxl:checkpoint:civitai:12345@67890';
    getResource.mockResolvedValueOnce({ data: { air: customAir, fileFormat: 'SafeTensor' } });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-custom' } });
    const blockedBase = parseServiceStatus({ blockedModels: ['sdxl'] });
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), customModel: customAir }], {
        checkText,
        status: blockedBase,
      })
    ).resolves.toEqual({ workflowIds: ['wf-custom'] });
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), customModel: customAir }], {
        checkText,
        status: parseServiceStatus({ blockedModels: [customAir] }),
      })
    ).rejects.toThrow('This custom model is blocked from training. Pick another.');
  });

  it('refuses a custom base whose version belongs to a blocked model, whatever model id its AIR names', async () => {
    // 53761 is blocked; the submitted AIR pairs one of its versions with an unblocked model id.
    getResource.mockResolvedValueOnce({
      data: { air: 'urn:air:sdxl:checkpoint:civitai:53761@67890', fileFormat: 'SafeTensor' },
    });
    submitWorkflow.mockClear();
    await expect(
      submitTrainingBatch(
        client,
        [{ ...baseRun(), customModel: 'urn:air:sdxl:checkpoint:civitai:12345@67890' }],
        { checkText }
      )
    ).rejects.toThrow('This custom model is blocked from training. Pick another.');
    expect(submitWorkflow).not.toHaveBeenCalled();
  });
});

describe('Kohya training', () => {
  const model = 'urn:air:sdxl:checkpoint:civitai:795765@889818';
  const run = (): TrainingRunInput => ({
    ...baseRun(),
    engine: 'kohya',
    model,
    lrScheduler: 'cosine_with_restarts',
    negativePrompt: 'blurry',
    items: [
      { air: 'blob-1', caption: '1girl' },
      { air: 'blob-2', caption: 'OHWX, portrait' },
    ],
    kohya: {
      numRepeats: 20,
      enableBucket: false,
      lrSchedulerNumCycles: 4,
      vParameterization: true,
      seed: 123,
    },
    shuffleTokens: true,
    keepTokens: 1,
    noiseOffset: 0.03,
    minSnrGamma: 0,
  });

  it('quotes and submits the same config through the new training route', async () => {
    const config = run();
    submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 300 } } });
    await trainingWhatIf(client, { ...config, imageCount: 2 });
    const quoted = submitWorkflow.mock.calls.at(-1)![0].body.steps[0];
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-kohya' } });
    await submitTraining(client, config);
    const submitted = submitWorkflow.mock.calls.at(-1)![0].body.steps[0];
    const { trainingData: _data, samples: _samples, trace: _trace, ...quoteConfig } = quoted.input;
    const {
      trainingData,
      samples: _submittedSamples,
      trace: _submittedTrace,
      ...submitConfig
    } = submitted.input;
    expect(quoted.$type).toBe('training');
    expect(submitted.$type).toBe('training');
    expect(submitted.input.samples.negativePrompt).toBe('blurry');
    expect(quoteConfig).toEqual(submitConfig);
    expect(submitConfig).toMatchObject({
      engine: 'kohya',
      model,
      maxTrainEpochs: 10,
      steps: 2000,
      numRepeats: 20,
      trainBatchSize: 4,
      unetLR: 0.0005,
      textEncoderLR: 0.00005,
      trainTextEncoder: true,
      shuffleCaption: true,
      keepTokens: 1,
      lrSchedulerNumCycles: 4,
      vParameterization: true,
    });
    expect(trainingData.items.map((item: { caption: string }) => item.caption)).toEqual([
      'ohwx, 1girl',
      'OHWX, portrait',
    ]);
    for (const key of ['usesStepPricing', 'ecosystem', 'epochs', 'lr', 'batchSize', 'triggerWord'])
      expect(submitted.input).not.toHaveProperty(key);
    expect(config.items[0]!.caption).toBe('1girl');
  });

  it.each(['sd1', 'sdxl', 'pony', 'illustrious', 'noobai', 'flux1', 'chroma', 'anima'])(
    'accepts an arbitrary compatible %s checkpoint',
    async (family) => {
      const ecosystem = ['pony', 'illustrious', 'noobai'].includes(family) ? 'sdxl' : family;
      const customModel = `urn:air:${family}:checkpoint:civitai:123@456`;
      getResource.mockResolvedValueOnce({ data: { air: customModel, fileFormat: 'SafeTensor' } });
      headBlob.mockResolvedValue({ data: {}, response: { ok: true } });
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-custom-kohya' } });
      await submitTrainingBatch(client, [{ ...run(), ecosystem, customModel }], {
        checkText,
        kohyaAllowed: true,
      });
      const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
      expect(input.model).toBe(customModel);
      if (['sdxl', 'pony', 'illustrious', 'noobai'].includes(family))
        expect(input).toMatchObject({ clipSkip: 2 });
      if (family === 'sd1') expect(input).toMatchObject({ clipSkip: 1 });
      if (family === 'flux1' || family === 'chroma' || family === 'anima') {
        expect(input).toMatchObject({ noiseOffset: 0, minSnrGamma: 0, clipSkip: 1 });
        expect(input).not.toHaveProperty('vParameterization');
      }
      if (family === 'flux1' || family === 'chroma') {
        expect(input).toMatchObject({ fp8Base: true });
        expect(input).not.toHaveProperty('blocksToSwap');
      }
      if (family === 'anima') expect(input).not.toHaveProperty('fp8Base');
      if (family === 'chroma')
        expect(input).toMatchObject({ textEncoderLR: 0, trainTextEncoder: false });
    }
  );

  it.each([
    { batchSize: 10 },
    { epochs: 21 },
    { networkDim: 257 },
    { resolution: 1000 },
    { kohya: { numRepeats: 0 } },
    { kohya: { seed: -1 } },
    { kohya: { clipSkip: 0 } },
    { kohya: { clipSkip: 5 } },
    { minSnrGamma: 2.5 },
    { optimizer: 'Automagic' },
    { customModel: 'urn:air:flux1:checkpoint:civitai:1@2' },
    { customModel: 'urn:air:sdxl:lora:civitai:1@2' },
  ])('refuses invalid config before submission: %j', async (invalid) => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(
      submitTrainingBatch(client, [{ ...run(), ...invalid }], { checkText, kohyaAllowed: true })
    ).rejects.toThrow();
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  describe('NoobAI', () => {
    const vpred = 'urn:air:sdxl:checkpoint:civitai:833294@1190596';
    const eps = 'urn:air:sdxl:checkpoint:civitai:833294@1116447';
    const illustrious = 'urn:air:sdxl:checkpoint:civitai:795765@889818';
    const data: Parameters<typeof buildKohyaInput>[1] = { type: 'blobs', items: [] };

    it('refuses V-Pred on AI Toolkit before submission', async () => {
      const calls = submitWorkflow.mock.calls.length;
      await expect(
        submitTrainingBatch(client, [{ ...baseRun(), engine: 'ai-toolkit', model: vpred }], {
          checkText,
        })
      ).rejects.toThrow(/runs\[0\]\.engine/);
      await expect(
        submitTrainingBatch(client, [{ ...baseRun(), model: vpred }], { checkText })
      ).rejects.toThrow(/runs\[0\]\.engine/);
      // Pasted as a custom base under another SDXL card.
      await expect(
        submitTrainingBatch(
          client,
          [{ ...baseRun(), engine: 'ai-toolkit', model: illustrious, customModel: vpred }],
          { checkText }
        )
      ).rejects.toThrow(/runs\[0\]\.engine/);
      expect(submitWorkflow.mock.calls.length).toBe(calls);
    });

    it('submits V-Pred on Kohya and Eps on AI Toolkit', async () => {
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-noobai-kohya' } });
      await submitTrainingBatch(client, [{ ...run(), model: vpred }], {
        checkText,
        kohyaAllowed: true,
      });
      expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.model).toBe(vpred);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-noobai-ait' } });
      await submitTrainingBatch(client, [{ ...baseRun(), engine: 'ai-toolkit', model: eps }], {
        checkText,
      });
      expect(submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.model).toBe(eps);
    });

    it('renders Kohya samples at CFG 4.5 on the checkpoint that trains, and leaves other models on the default', () => {
      for (const model of [vpred, eps])
        expect(buildKohyaInput({ ...run(), model }, data, 'none').samples).toMatchObject({
          cfgScale: 4.5,
        });
      expect(
        buildKohyaInput({ ...run(), model: illustrious, customModel: vpred }, data, 'none').samples
      ).toMatchObject({ cfgScale: 4.5 });
      const custom = 'urn:air:sdxl:checkpoint:civitai:123@456';
      expect(
        buildKohyaInput({ ...run(), model: eps, customModel: custom }, data, 'none').samples
      ).not.toHaveProperty('cfgScale');
      expect(buildKohyaInput(run(), data, 'none').samples).not.toHaveProperty('cfgScale');
    });
  });

  it('sends a picked clip skip of 1 for SD1 and SDXL', () => {
    const data: Parameters<typeof buildKohyaInput>[1] = { type: 'blobs', items: [] };
    const sd1 = {
      ...run(),
      ecosystem: 'sd1',
      customModel: 'urn:air:sd1:checkpoint:civitai:1@2',
      kohya: { clipSkip: 1 },
    };
    expect(buildKohyaInput(sd1, data, 'none')).toMatchObject({ clipSkip: 1 });
    expect(buildKohyaInput({ ...run(), kohya: { clipSkip: 1 } }, data, 'none')).toMatchObject({
      clipSkip: 1,
    });
  });

  describe('clip skip copied by train further', () => {
    const sourceInput = (model: string, clipSkip: number) => ({
      ...buildKohyaInput(run(), { type: 'blobs', items: [] }, 'none'),
      model,
      clipSkip,
    });
    const continued = async (input: Record<string, unknown>, metadata: object) => {
      getWorkflow.mockResolvedValue({
        data: {
          metadata,
          steps: [
            {
              $type: 'training',
              input,
              output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
            },
          ],
        },
      });
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-kohya-further' } });
      const opts = { workflowId: 'wf-kohya-source', fromEpoch: 10, addEpochs: 5 };
      await continueTraining(client, opts, { checkText, kohyaAllowed: true });
      return submitWorkflow.mock.calls.at(-1)![0].body as {
        metadata: Record<string, unknown>;
        steps: { input: Record<string, unknown> }[];
      };
    };
    const SDXL = 'urn:air:sdxl:checkpoint:civitai:1@2';

    // On a run from before 1 was selectable for SDXL, a stored 1 stands for 2: copied as stored, a
    // continuation would train on the last layer.
    it.each(['sdxl', 'pony', 'illustrious', 'noobai'])(
      'copies an unstamped %s clip skip of 1 as 2',
      async (family) => {
        const model = `urn:air:${family}:checkpoint:civitai:1@2`;
        const body = await continued(sourceInput(model, 1), { trigger: 'ohwx' });
        expect(body.steps[0]!.input.clipSkip).toBe(2);
      }
    );

    it.each([
      ['a 1 picked on a stamped SDXL run', SDXL, 1, { clipSkipAsSent: true }, 1],
      ['an unstamped SDXL 3', SDXL, 3, {}, 3],
      ['an unstamped SD1 1', 'urn:air:sd1:checkpoint:civitai:1@2', 1, {}, 1],
    ])('keeps %s', async (_label, model, clipSkip, metadata, expected) => {
      const body = await continued(sourceInput(model, clipSkip), metadata);
      expect(body.steps[0]!.input.clipSkip).toBe(expected);
    });

    it('keeps a flow run at 1', async () => {
      const model = 'urn:air:flux1:checkpoint:civitai:1@2';
      const input = buildKohyaInput(
        { ...run(), ecosystem: 'flux1', customModel: model },
        { type: 'blobs', items: [] },
        'none'
      );
      const body = await continued(input, {});
      expect(body.steps[0]!.input.clipSkip).toBe(1);
    });

    it('stamps the continuation and a fresh submit', async () => {
      const body = await continued(sourceInput(SDXL, 2), {});
      expect(body.metadata.clipSkipAsSent).toBe(true);
      submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-kohya' } });
      await submitTraining(client, run());
      expect(submitWorkflow.mock.calls.at(-1)![0].body.metadata.clipSkipAsSent).toBe(true);
    });
  });

  it('leaves SDXL prediction mode to checkpoint metadata by default', () => {
    const input = buildKohyaInput({ ...run(), kohya: {} }, { type: 'blobs', items: [] }, 'none');
    expect(input).not.toHaveProperty('vParameterization');
    expect(input).not.toHaveProperty('zeroTerminalSnr');
  });

  it('preserves Kohya config and trigger checks when training further without echoing read-only fields', async () => {
    const input = buildKohyaInput(run(), { type: 'blobs', items: [] }, 'events');
    getWorkflow.mockResolvedValue({
      data: {
        metadata: { trigger: 'ohwx' },
        steps: [
          {
            $type: 'training',
            input: { ...input, usesStepPricing: true },
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    const opts = { workflowId: 'wf-kohya-source', fromEpoch: 10, addEpochs: 5 };
    submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 200 } } });
    await continueTrainingWhatIf(client, opts, { kohyaAllowed: true });
    const quoted = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-kohya-further' } });
    const check = vi.fn(async () => undefined);
    await continueTraining(client, opts, { checkText: check, kohyaAllowed: true });
    expect(check).toHaveBeenCalledWith({ triggerWord: 'ohwx' });
    const submitted = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect(submitted).toEqual(quoted);
    expect(submitted).toMatchObject({
      ...input,
      maxTrainEpochs: 5,
      steps: 1000,
      continueFrom: 'urn:air:sdxl:lora:orchestrator:blob@blob-10',
    });
    expect(submitted).not.toHaveProperty('usesStepPricing');
    expect(submitted).not.toHaveProperty('ecosystem');
  });

  it('refuses a Kohya run, or a continuation or its quote, without the gate', async () => {
    getWorkflow.mockResolvedValue({
      data: {
        steps: [
          {
            $type: 'training',
            input: buildKohyaInput(run(), { type: 'blobs', items: [] }, 'none'),
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    const opts = { workflowId: 'wf-kohya-source', fromEpoch: 10, addEpochs: 5 };
    const calls = submitWorkflow.mock.calls.length;
    await expect(submitTrainingBatch(client, [run()], { checkText })).rejects.toThrow(
      KOHYA_UNAVAILABLE
    );
    await expect(
      submitTrainingBatch(client, [run()], { checkText, kohyaAllowed: false })
    ).rejects.toThrow(KOHYA_UNAVAILABLE);
    await expect(continueTrainingWhatIf(client, opts)).rejects.toThrow(KOHYA_UNAVAILABLE);
    await expect(continueTraining(client, opts, { checkText })).rejects.toThrow(KOHYA_UNAVAILABLE);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });
});

// The v2 rating replaces only the mature count: every refusal still applies, and any image it hasn't
// rated (or can't be trusted on) is counted from its upload rating, exactly as without it. The mature
// level is private flag state, so these run at every level rather than the deployed one.
describe('dataset maturity under the v2 rating', () => {
  const air = (id: string) => `urn:air:other:blob:civitai:blob@${id}`;
  const items = (...ids: string[]) => ids.map((id) => ({ air: air(id), caption: 'a' }));
  /** Every image's upload rating; `null` is a failed HEAD. */
  const uploadRatings = (levels: Record<string, string | null>) => {
    headBlob.mockReset();
    headBlob.mockImplementation(async ({ path }: { path: { blobId: string } }) => {
      const level = levels[path.blobId];
      return {
        response:
          level === null
            ? new Response(null, { status: 404 })
            : new Response(null, { status: 204, headers: level ? { 'X-NSFW-Level': level } : {} }),
      };
    });
  };
  const ratingAt = (
    matureLevel: number,
    stored: Record<string, StoredRating>,
    read?: DatasetRating['read']
  ): DatasetRating => ({
    matureLevel,
    read:
      read ?? (async (keys) => new Map(keys.flatMap((k) => (stored[k] ? [[k, stored[k]]] : [])))),
  });
  // Green in the order makes the verdict observable: a run rated mature that was priced as not mature is
  // refused with its count; one rated not mature keeps Green.
  const submitWith = (rating: DatasetRating | undefined, run: Partial<TrainingRunInput>) =>
    submitTrainingBatch(client, [{ ...baseRun(), currencies: ['blue', 'green'], ...run }], {
      checkText,
      datasetRating: rating,
    });
  const lastBody = () => submitWorkflow.mock.calls.at(-1)![0].body;

  it("hands the submit's log every file it counted, rated or not, for the dataset's log id", async () => {
    uploadRatings({ 'rated-1': 'R', 'unrated-1': 'PG' });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-log-airs' } });
    const counted: string[][] = [];
    await submitTrainingBatch(
      client,
      [{ ...baseRun(), currencies: ['blue', 'green'], items: items('unrated-1', 'rated-1') }],
      {
        checkText,
        datasetRating: ratingAt(2, { 'rated-1': { mature: false } }),
        onMatureCount: (_count, airs) => counted.push(airs),
      }
    );
    expect(counted).toEqual([[air('rated-1'), air('unrated-1')]]);
  });

  // The main app decides mature at the user's level (its service test covers levels); this counts its verdicts.
  describe('a stored verdict', () => {
    const level = 2;
    it('a clothed dataset the upload rating called mature, rated not mature, trains unconfirmed', async () => {
      uploadRatings({ 'outfit-1': 'R', 'outfit-2': 'X' });
      submitWorkflow.mockResolvedValueOnce({ data: { id: `wf-sfw-${level}` } });
      const rating = ratingAt(level, {
        'outfit-1': { mature: false },
        'outfit-2': { mature: false },
      });
      await submitWith(rating, { items: items('outfit-1', 'outfit-2') });
      expect(lastBody().currencies).toEqual(['blue', 'green']);
    });

    it('a nude image rated mature is mature', async () => {
      uploadRatings({ 'nude-1': 'PG' });
      const calls = submitWorkflow.mock.calls.length;
      const rating = ratingAt(level, { 'nude-1': { mature: true } });
      await expect(submitWith(rating, { items: items('nude-1') })).rejects.toMatchObject({
        matureCount: 1,
      });
      expect(submitWorkflow.mock.calls.length).toBe(calls);
    });

    it('an unrated image is counted from its upload rating', async () => {
      uploadRatings({ 'rated-1': 'R', 'unrated-2': 'R' });
      const rating = ratingAt(level, { 'rated-1': { mature: false } });
      await expect(
        submitWith(rating, { items: items('rated-1', 'unrated-2') })
      ).rejects.toMatchObject({ matureCount: 1 });
    });
  });

  it('a cache that cannot be read counts every image from its upload rating', async () => {
    uploadRatings({ 'a-1': 'R', 'a-2': 'PG' });
    const rating = ratingAt(1, {}, async () => {
      throw new Error('redis down');
    });
    await expect(submitWith(rating, { items: items('a-1', 'a-2') })).rejects.toMatchObject({
      matureCount: 1,
    });
  });

  it("refuses a blob this caller's HEAD could not read rather than use its stored rating", async () => {
    uploadRatings({ 'theirs-1': null });
    const read = vi.fn(async () => new Map([['theirs-1', { mature: true }]]));
    const before = submitWorkflow.mock.calls.length;
    await expect(
      submitWith(ratingAt(1, {}, read), { items: items('theirs-1') })
    ).rejects.toBeInstanceOf(DatasetUnreadableError);
    expect(submitWorkflow.mock.calls.length).toBe(before);
  });

  it('keep training counts an unstamped source under the v2 rating', async () => {
    uploadRatings({ 'safe-1': 'PG', 'spicy-2': 'R' });
    getWorkflow.mockResolvedValueOnce({
      data: {
        id: 'wf-src-v2',
        metadata: {},
        steps: [
          {
            $type: 'training',
            input: {
              engine: 'ai-toolkit',
              ecosystem: 'sdxl',
              epochs: 10,
              steps: 2000,
              trainingData: { type: 'blobs', items: items('safe-1', 'spicy-2') },
            },
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-cont-v2' } });
    await continueTraining(
      client,
      { workflowId: 'wf-src-v2', fromEpoch: 10, addEpochs: 2 },
      {
        checkText,
        datasetRating: ratingAt(2, { 'spicy-2': { mature: false }, 'safe-1': { mature: false } }),
      }
    );
    expect('allowMatureContent' in lastBody()).toBe(false);
    expect(lastBody().metadata.matureCount).toBe(0);
  });

  // The rater's AIR names the blob by its full key, extension included: without it, it names no blob.
  it.each([
    ['an uploaded blob AIR', 'urn:air:other:blob:civitai:blob@abc.jpeg', 'abc.jpeg'],
    ['a generation blob URL', 'https://orch.example/v2/consumer/blobs/def.webp?sig=1', 'def.webp'],
    ['a bare blob key', 'ghi.png', 'ghi.png'],
  ])(
    '%s is HEADed and queued for rating by its key with the extension',
    async (_form, item, key) => {
      headBlob.mockReset();
      headBlob.mockResolvedValue({ response: new Response(null, { status: 204 }) });
      const count = await countDatasetMature(client, [item], ratingAt(1, {}));
      expect(headBlob.mock.calls[0]![0].path.blobId).toBe(key);
      expect(count.unratedKeys).toEqual([key]);
    }
  );

  it("hands back a stored verdict only for a blob this caller's HEAD could read", async () => {
    headBlob.mockReset();
    headBlob.mockImplementation(async ({ path }: { path: { blobId: string } }) => ({
      response: new Response(null, { status: path.blobId === 'theirs.png' ? 403 : 204 }),
    }));
    const count = await countDatasetMature(
      client,
      ['mine.png', 'theirs.png'],
      ratingAt(1, { 'mine.png': { mature: false }, 'theirs.png': { mature: true } })
    );
    expect(count.verdicts).toEqual({ 'mine.png': false });
  });

  it('counts where the v2 verdict and the upload rating disagree, each way', async () => {
    headBlob.mockReset();
    const upload: Record<string, string> = {
      'a.png': 'R',
      'b.png': 'PG',
      'c.png': 'R',
      'd.png': 'PG',
    };
    headBlob.mockImplementation(async ({ path }: { path: { blobId: string } }) => ({
      response: new Response(null, {
        status: 204,
        headers: { 'x-nsfw-level': upload[path.blobId]! },
      }),
    }));
    const count = await countDatasetMature(
      client,
      ['a.png', 'b.png', 'c.png', 'd.png'],
      ratingAt(1, {
        'a.png': { mature: false },
        'b.png': { mature: true },
        'c.png': { mature: true },
      })
    );
    expect(count.v2NotMatureUploadMature).toBe(1);
    expect(count.v2MatureUploadNotMature).toBe(1);
    expect(count.verdicts).toEqual({ 'a.png': false, 'b.png': true, 'c.png': true });
    expect(count.mature).toBe(2);
  });

  const pricedMature = { meta: { name: 'test', matureCount: 1 } };

  it('a dataset v2 rates mature, priced as mature, is charged Blue then Yellow with no unlock', async () => {
    uploadRatings({ 'nude-1': 'PG' });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-priced-v2' } });
    await submitWith(ratingAt(1, { 'nude-1': { mature: true } }), {
      items: items('nude-1'),
      ...pricedMature,
    });
    expect('allowMatureContent' in lastBody()).toBe(false);
    expect(lastBody().currencies).toEqual(['blue', 'yellow']);
  });

  it('a dataset priced as mature that v2 rates below the level keeps Green', async () => {
    uploadRatings({ 'outfit-1': 'X' });
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-priced-sfw' } });
    await submitWith(ratingAt(2, { 'outfit-1': { mature: false } }), {
      items: items('outfit-1'),
      ...pricedMature,
    });
    expect(lastBody().currencies).toEqual(['blue', 'green']);
  });

  it('a failed HEAD cannot clear a dataset priced as mature: it stays out of Green', async () => {
    headBlob.mockImplementation(async () => ({ response: new Response(null, { status: 503 }) }));
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-priced-failed' } });
    await submitWith(ratingAt(2, {}), { items: items('x-1'), ...pricedMature });
    expect(lastBody().currencies).toEqual(['blue', 'yellow']);
  });

  describe('keep training quotes', () => {
    const source = (id: string) => ({
      data: {
        id,
        metadata: {},
        steps: [
          {
            $type: 'training',
            input: {
              engine: 'ai-toolkit',
              ecosystem: 'sdxl',
              epochs: 10,
              steps: 2000,
              trainingData: { type: 'blobs', items: items('q-1') },
            },
            output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
          },
        ],
      },
    });
    const quote = async (workflowId: string, rating: DatasetRating | undefined) => {
      getWorkflow.mockResolvedValueOnce(source(workflowId));
      submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 900 } } });
      return (
        await continueTrainingWhatIf(
          client,
          { workflowId, fromEpoch: 10, addEpochs: 1 },
          { datasetRating: rating }
        )
      ).matureCount;
    };

    it('a count made at one setting, or without the rating, is not reused for another', async () => {
      uploadRatings({ 'q-1': 'R' });
      expect(await quote('wf-q-set', undefined)).toBe(1);
      expect(await quote('wf-q-set', ratingAt(4, { 'q-1': { mature: false } }))).toBe(0);
      expect(await quote('wf-q-set', ratingAt(1, { 'q-1': { mature: true } }))).toBe(1);
    });

    it('a count with unrated images is made again once they are rated', async () => {
      uploadRatings({ 'q-1': 'R' });
      const stored: Record<string, StoredRating> = {};
      const rating = ratingAt(4, stored);
      expect(await quote('wf-q-warm', rating)).toBe(1);
      stored['q-1'] = { mature: false };
      expect(await quote('wf-q-warm', rating)).toBe(0);
    });
  });

  // Each refusal, with a dataset the v2 rating calls not mature: the rating must not clear any of them.
  describe('every refusal still applies to a dataset rated not mature', () => {
    // Mature by its upload rating, not by v2: only the rating gets it past the mature check.
    const sfw = () => {
      uploadRatings({ 'sfw-1': 'R' });
      return ratingAt(1, { 'sfw-1': { mature: false } });
    };

    it('the trigger word check', async () => {
      const calls = submitWorkflow.mock.calls.length;
      const refuse: TrainingTextCheck = async () => {
        throw new TrainingTextRefusedError('blocked');
      };
      await expect(
        submitTrainingBatch(client, [{ ...baseRun(), items: items('sfw-1') }], {
          checkText: refuse,
          datasetRating: sfw(),
        })
      ).rejects.toBeInstanceOf(TrainingTextRefusedError);
      expect(submitWorkflow.mock.calls.length).toBe(calls);
    });

    it('training switched off', async () => {
      const calls = submitWorkflow.mock.calls.length;
      await expect(
        submitTrainingBatch(client, [{ ...baseRun(), items: items('sfw-1') }], {
          checkText,
          datasetRating: sfw(),
          status: parseServiceStatus({ available: false, message: 'Training is paused.' }),
        })
      ).rejects.toThrow(/Training is paused/);
      expect(submitWorkflow.mock.calls.length).toBe(calls);
    });

    it('a custom base that is not SafeTensor', async () => {
      const calls = submitWorkflow.mock.calls.length;
      getResource.mockResolvedValueOnce({
        data: { air: 'urn:air:sdxl:checkpoint:civitai:1@2', fileFormat: 'PickleTensor' },
      });
      await expect(
        submitTrainingBatch(
          client,
          [
            {
              ...baseRun(),
              items: items('sfw-1'),
              customModel: 'urn:air:sdxl:checkpoint:civitai:1@2',
            },
          ],
          { checkText, datasetRating: sfw() }
        )
      ).rejects.toBeInstanceOf(TrainingBatchValidationError);
      expect(submitWorkflow.mock.calls.length).toBe(calls);
    });

    it('keep training checks the trigger word again', async () => {
      uploadRatings({ 'sfw-1': 'R' });
      getWorkflow.mockResolvedValueOnce({
        data: {
          id: 'wf-src-tw',
          metadata: {},
          steps: [
            {
              $type: 'training',
              input: {
                engine: 'ai-toolkit',
                ecosystem: 'sdxl',
                epochs: 10,
                steps: 2000,
                trainingData: { type: 'blobs', items: items('sfw-1') },
              },
              output: { epochs: [{ epochNumber: 10, model: { id: 'blob-10', available: true } }] },
            },
          ],
        },
      });
      const calls = submitWorkflow.mock.calls.length;
      await expect(
        continueTraining(
          client,
          { workflowId: 'wf-src-tw', fromEpoch: 10, addEpochs: 1 },
          {
            checkText: async () => {
              throw new TrainingTextRefusedError('blocked');
            },
            datasetRating: ratingAt(1, { 'sfw-1': { mature: false } }),
          }
        )
      ).rejects.toBeInstanceOf(TrainingTextRefusedError);
      expect(submitWorkflow.mock.calls.length).toBe(calls);
    });
  });
});

describe('a submit refused because a dataset file is still processing', () => {
  const notReadyText =
    "trainingData blob 'blob-1' is not available for training yet; try again shortly";
  const refusal = (extra: Record<string, unknown> = { code: 'trainingDataNotReady' }) => ({
    error: {
      title: 'One or more validation errors occurred.',
      status: 400,
      errors: { messages: [notReadyText] },
      ...extra,
    },
    response: { status: 400 },
  });

  it.each([
    ['its code', refusal()],
    ['its message when the code is absent', refusal({})],
    ['its message when the code is null', refusal({ code: null })],
  ])('is recognised by %s and shows only the neutral message', async (_, answer) => {
    submitWorkflow.mockResolvedValueOnce(answer);
    const err = await submitTrainingBatch(client, [baseRun()], { checkText }).catch((e) => e);
    expect(err).toBeInstanceOf(FilesProcessingError);
    expect(err.message).toBe(FILES_PROCESSING_MESSAGE);
  });

  it('leaves any other refusal on the existing path with its reason', async () => {
    submitWorkflow.mockResolvedValueOnce({
      error: { title: 'Bad', errors: { messages: ['steps must be positive'] } },
      response: { status: 400 },
    });
    const err = await submitTrainingBatch(client, [baseRun()], { checkText }).catch((e) => e);
    expect(err).not.toBeInstanceOf(FilesProcessingError);
    expect(err).toBeInstanceOf(TrainingSubmitError);
    expect(err.reason).toContain('steps must be positive');
  });

  it.each([
    ['a non-400 status', { ...refusal(), response: { status: 500 } }],
    [
      'an unrelated message beside it',
      {
        error: { errors: { messages: [notReadyText, 'steps must be positive'] } },
        response: { status: 400 },
      },
    ],
    [
      'another field error beside it',
      {
        error: { errors: { messages: [notReadyText], steps: ['must be at most 10000'] } },
        response: { status: 400 },
      },
    ],
  ])('is not matched with %s', async (_, answer) => {
    submitWorkflow.mockResolvedValueOnce(answer);
    const err = await submitTrainingBatch(client, [baseRun()], { checkText }).catch((e) => e);
    expect(err).not.toBeInstanceOf(FilesProcessingError);
    expect(err).toBeInstanceOf(TrainingSubmitError);
  });

  it('does not match the message under a different code', async () => {
    submitWorkflow.mockResolvedValueOnce(refusal({ code: 'somethingElse' }));
    const err = await submitTrainingBatch(client, [baseRun()], { checkText }).catch((e) => e);
    expect(err).not.toBeInstanceOf(FilesProcessingError);
  });

  it('after some runs landed, returns them instead of throwing, so a retry cannot resubmit them', async () => {
    submitWorkflow.mockReset();
    submitWorkflow
      .mockResolvedValueOnce({ data: { id: 'wf-landed' } })
      .mockResolvedValueOnce(refusal());
    const batch = await submitTrainingBatch(client, [baseRun(), { ...baseRun(), steps: 999 }], {
      checkText,
    });
    expect(batch).toEqual({ workflowIds: ['wf-landed'], failure: FILES_PROCESSING_PARTIAL_REASON });
    expect(submitWorkflow).toHaveBeenCalledTimes(2);
  });
});

describe('trainingDataReady (the readiness whatif)', () => {
  const notReady = {
    error: { status: 400, code: 'trainingDataNotReady', errors: {} },
    response: { status: 400 },
  };

  it('is false only when the whatif says a dataset file is not ready', async () => {
    submitWorkflow.mockReset();
    submitWorkflow.mockResolvedValueOnce(notReady);
    expect(await trainingDataReady(client, baseRun())).toBe(false);
    const call = submitWorkflow.mock.calls[0]![0];
    expect(call.query).toEqual({ whatif: true });
    expect(call.body.steps[0].input.trainingData).toBeDefined();
  });

  it('is true when the whatif prices the run', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { cost: { total: 500 } } });
    expect(await trainingDataReady(client, baseRun())).toBe(true);
  });

  it('is null for any other refusal, so it never holds Start', async () => {
    submitWorkflow.mockResolvedValueOnce({
      error: { status: 400, code: 'somethingElse', errors: {} },
      response: { status: 400 },
    });
    expect(await trainingDataReady(client, baseRun())).toBeNull();
  });

  it('is null without asking for a run the submit would refuse anyway', async () => {
    submitWorkflow.mockReset();
    expect(await trainingDataReady(client, { ...baseRun(), items: [] })).toBeNull();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });
});

describe('per-image repeats', () => {
  const wireItems = () =>
    submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.trainingData.items;

  it('puts a repeated image on the wire once per repeat, each at its own path', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-rep' } });
    await submitTrainingBatch(
      client,
      [
        {
          ...baseRun(),
          items: [
            { air: 'blob-1', caption: 'ohwx, 1girl', repeats: 3, ext: 'JPG' },
            { air: 'blob-2', caption: 'ohwx, portrait' },
          ],
        },
      ],
      { checkText }
    );
    const items = wireItems();
    expect(items).toEqual([
      { air: 'blob-1', caption: 'ohwx, 1girl', path: 'repeat_0001_1.jpg' },
      { air: 'blob-1', caption: 'ohwx, 1girl', path: 'repeat_0001_2.jpg' },
      { air: 'blob-1', caption: 'ohwx, 1girl', path: 'repeat_0001_3.jpg' },
      { air: 'blob-2', caption: 'ohwx, portrait' },
    ]);
  });

  it('sends a dataset without repeats exactly as before', async () => {
    const run = {
      ...baseRun(),
      items: [
        { air: 'blob-1', caption: 'a' },
        { air: 'blob-2', caption: 'b' },
      ],
    };
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-plain-rep' } });
    await submitTrainingBatch(client, [run], { checkText });
    const input = submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input;
    expect(JSON.stringify(input.trainingData)).toBe(
      JSON.stringify({ type: 'blobs', items: run.items })
    );
  });

  it('dedupes a blob before expanding it, so a repeated image is never sent extra times', async () => {
    const blob = (key: string) => `urn:air:other:other:orchestrator:blob@${key}`;
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-dup-rep' } });
    await submitTraining(client, {
      ...baseRun(),
      items: [
        { air: blob('AbC'), caption: 'x', repeats: 3, ext: 'PNG' },
        { air: blob('abc'), caption: 'x' },
        { air: blob('XyZ'), caption: 'y', repeats: 2, ext: 'png' },
        { air: blob('xyz'), caption: 'y', repeats: 2, ext: 'png' },
      ],
    });
    expect(wireItems().map((i: { path?: string }) => i.path)).toEqual([
      'repeat_0001_1.png',
      'repeat_0001_2.png',
      'repeat_0001_3.png',
      'repeat_0002_1.png',
      'repeat_0002_2.png',
    ]);
  });

  it('expands repeats for Kohya too', async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-kohya-rep' } });
    await submitTraining(client, {
      ...baseRun(),
      engine: 'kohya',
      model: 'urn:air:sdxl:checkpoint:civitai:795765@889818',
      lrScheduler: 'cosine_with_restarts',
      items: [{ air: 'blob-1', caption: '1girl', repeats: 2, ext: 'png' }],
    });
    expect(wireItems().map((i: { path?: string }) => i.path)).toEqual([
      'repeat_0001_1.png',
      'repeat_0001_2.png',
    ]);
  });

  it("stages a repeat under its blob's extension, not the file name's", async () => {
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-jpeg-rep' } });
    await submitTraining(client, {
      ...baseRun(),
      items: [
        {
          air: 'urn:air:other:other:orchestrator:blob@K.jpg',
          caption: '',
          repeats: 2,
          ext: 'jpeg',
        },
      ],
    });
    expect(wireItems().map((i: { path?: string }) => i.path)).toEqual([
      'repeat_0001_1.jpg',
      'repeat_0001_2.jpg',
    ]);
  });

  it('refuses a file type the orchestrator would refuse, before spending Buzz', async () => {
    const calls = submitWorkflow.mock.calls.length;
    const blob = (name: string) => `urn:air:other:other:orchestrator:blob@${name}`;
    await expect(
      submitTrainingBatch(
        client,
        [
          {
            ...baseRun(),
            items: [
              { air: blob('a.gif'), caption: '' },
              { air: blob('b.GIF'), caption: '' },
              { air: blob('c.png'), caption: '' },
            ],
          },
        ],
        { checkText }
      )
    ).rejects.toThrow("2 files are .gif, which training can't use. Remove them to start.");
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it.each([
    [
      'a client-sent path on a plain run',
      { air: 'blob-1', caption: '', path: 'x.png' },
      /path only for edit/,
    ],
    [
      'repeats of 1',
      { air: 'blob-1', caption: '', repeats: 1, ext: 'png' },
      /integer from 2 to 20/,
    ],
    [
      'repeats over the cap',
      { air: 'blob-1', caption: '', repeats: 21, ext: 'png' },
      /integer from 2 to 20/,
    ],
    ['repeats without an extension', { air: 'blob-1', caption: '', repeats: 2 }, /file extension/],
    [
      'a path-like extension',
      { air: 'blob-1', caption: '', repeats: 2, ext: '../a' },
      /file extension/,
    ],
    [
      'a caption-file extension',
      { air: 'blob-1', caption: '', repeats: 2, ext: 'txt' },
      /media file extension/,
    ],
    [
      'an extension without repeats',
      { air: 'blob-1', caption: '', ext: 'png' },
      /only sent with repeats/,
    ],
  ])('refuses %s', async (_label, item, message) => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), items: [item] }], { checkText })
    ).rejects.toThrow(message);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('refuses repeats on Flux.2', async () => {
    await expect(
      submitTrainingBatch(
        client,
        [
          {
            ...baseRun(),
            ecosystem: 'flux2',
            engine: 'flux2-dev',
            model: 'urn:air:flux2:checkpoint:civitai:1@2',
            items: [{ air: 'blob-1', caption: '', repeats: 2, ext: 'png' }],
          },
        ],
        { checkText }
      )
    ).rejects.toThrow(/repeats are not supported/);
  });

  it('refuses repeats on an edit run', async () => {
    await expect(
      submitTrainingBatch(
        client,
        [
          {
            ...baseRun(),
            ecosystem: 'flux2klein',
            modelVariant: '9b',
            editTraining: true,
            items: [
              { air: 'a', caption: '', path: 'control_1/pair_0001.png', repeats: 2, ext: 'png' },
              { air: 'b', caption: 'do it', path: 'main/pair_0001.png' },
            ],
          },
        ],
        { checkText }
      )
    ).rejects.toThrow(/repeats are not supported/);
  });
});

describe('the size of one Start', () => {
  const items = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ air: `blob-${i}`, caption: 'ohwx, 1girl' }));
  const refused = (runs: TrainingRunInput[]) =>
    expect(submitTrainingBatch(client, runs, { checkText })).rejects.toBeInstanceOf(
      TrainingBatchValidationError
    );

  it('refuses more runs than a Start offers, before spending Buzz', async () => {
    const calls = submitWorkflow.mock.calls.length;
    await refused(Array.from({ length: 6 }, baseRun));
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('refuses a run with more dataset items than the Studio handles, before spending Buzz', async () => {
    const calls = submitWorkflow.mock.calls.length;
    await refused([{ ...baseRun(), items: items(2001) }]);
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('refuses more items than the orchestrator takes, before spending Buzz', async () => {
    const calls = submitWorkflow.mock.calls.length;
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), items: items(1001) }], { checkText })
    ).rejects.toThrow('A dataset can hold at most 1,000 files. Remove 1 to start.');
    expect(submitWorkflow.mock.calls.length).toBe(calls);
  });

  it('counts every repeat copy toward the orchestrator limit', async () => {
    const repeated = items(501).map((item) => ({ ...item, repeats: 2, ext: 'png' }));
    await expect(
      submitTrainingBatch(client, [{ ...baseRun(), items: repeated }], { checkText })
    ).rejects.toThrow(/at most 1,000 files, counting each repeat\. Remove 2 /);
  });

  it('counts a blob named twice once, as the submit sends it', async () => {
    const run = { ...baseRun(), items: [...items(1000), ...items(1)] };
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-dup-1000' } });
    await submitTrainingBatch(client, [run], { checkText });
    expect(
      submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.trainingData.items
    ).toHaveLength(1000);
  });

  it('counts both images of an edit pair toward the orchestrator limit', async () => {
    const pairs = (n: number) =>
      Array.from({ length: n }, (_, i) => [
        { air: `blob-start-${i}`, caption: '', path: `control_1/pair_${i}.png` },
        { air: `blob-result-${i}`, caption: 'add a hat', path: `main/pair_${i}.png` },
      ]).flat();
    const editRun = (n: number): TrainingRunInput => ({
      ...baseRun(),
      ecosystem: 'flux2klein',
      modelVariant: '9b',
      editTraining: true,
      items: pairs(n),
    });
    await expect(submitTrainingBatch(client, [editRun(501)], { checkText })).rejects.toThrow(
      'An edit dataset can hold at most 500 pairs. Remove 1 to start.'
    );
    submitWorkflow.mockResolvedValueOnce({ data: { id: 'wf-500-pairs' } });
    await submitTrainingBatch(client, [editRun(500)], { checkText });
    expect(
      submitWorkflow.mock.calls.at(-1)![0].body.steps[0].input.trainingData.items
    ).toHaveLength(1000);
  });

  it('control: five runs of 1,000 items each are submitted', async () => {
    submitWorkflow.mockResolvedValue({ data: { id: 'wf-full', cost: { total: 0 } } });
    try {
      const batch = await submitTrainingBatch(
        client,
        Array.from({ length: 5 }, () => ({ ...baseRun(), items: items(1000) })),
        { checkText }
      );
      expect(batch.workflowIds).toHaveLength(5);
    } finally {
      submitWorkflow.mockReset();
    }
  });
});
