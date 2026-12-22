import { beforeEach, describe, expect, it, vi } from 'vitest';

const { llm, router } = vi.hoisted(() => ({
  llm: { getJsonCompletionWithUsage: vi.fn() },
  router: { getJsonCompletionWithUsage: vi.fn() },
}));
vi.mock('~/server/services/ai/civitai-llm', () => ({ civitaiLLM: llm }));
vi.mock('~/server/services/ai/openrouter', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openrouter: router,
}));

import type { JudgingConfig } from './daily-challenge.utils';
import {
  generateResourceConcept,
  getCompletionWithUsage,
  judgeImageUrl,
} from './generative-content';

describe('judgeImageUrl', () => {
  const widthSent = (model: string, width: number | null, height: number | null) =>
    judgeImageUrl({ url: 'uuid', width, height }, model).match(/\/width=(\d+)\//)?.[1];

  it.each([
    ['wide', 1216, 832, '800'],
    ['square', 1024, 1024, '800'],
    ['tall', 832, 1216, '512'],
    ['very tall, over the pixel cap even at 450', 512, 2048, '450'],
    ['of unknown size', null, null, '512'],
  ])(
    'sends the hosted model a %s image at the widest size under the pixel cap',
    (_, w, h, want) => {
      expect(widthSent('civitai/qwen3.8', w, h)).toBe(want);
    }
  );

  it('sends any other model 1200, whatever the shape', () => {
    expect(widthSent('openai/gpt-6-luna', 832, 1216)).toBe('1200');
    expect(widthSent('openai/gpt-6-luna', null, null)).toBe('1200');
  });
});

describe('the showcase image a generator sends, per attempt', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends the hosted model the small image and its fallback 1200', async () => {
    llm.getJsonCompletionWithUsage.mockRejectedValue(new Error('hosted model failed'));
    router.getJsonCompletionWithUsage.mockResolvedValue({
      content: { concept: 'clay cookware' },
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    const sentWidth = (call: unknown[]) => JSON.stringify(call).match(/\/width=(\d+)\//)?.[1];

    await generateResourceConcept({
      resource: { title: 't', description: '', trainedWords: [] },
      images: [{ url: 'uuid', width: 832, height: 1216 }],
      config: { prompts: { systemMessage: 's' } } as JudgingConfig,
    });

    expect(sentWidth(llm.getJsonCompletionWithUsage.mock.calls[0])).toBe('512');
    expect(sentWidth(router.getJsonCompletionWithUsage.mock.calls[0])).toBe('1200');
  });
});

describe('getCompletionWithUsage routing', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends civitai/* models to the orchestrator client, not OpenRouter', async () => {
    llm.getJsonCompletionWithUsage.mockResolvedValue({
      content: { ok: true },
      usage: { promptTokens: 292, completionTokens: 20 },
    });
    const { usage } = await getCompletionWithUsage('civitai/qwen3.8', [], 3);
    expect(usage).toEqual({ promptTokens: 292, completionTokens: 20 });
    expect(llm.getJsonCompletionWithUsage).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'civitai/qwen3.8' })
    );
    expect(router.getJsonCompletionWithUsage).not.toHaveBeenCalled();
  });

  it('keeps vendor models on OpenRouter', async () => {
    router.getJsonCompletionWithUsage.mockResolvedValue({ content: {}, usage: {} });
    await getCompletionWithUsage('xiaomi/mimo-v2.5', [], 0);
    expect(router.getJsonCompletionWithUsage).toHaveBeenCalled();
    expect(llm.getJsonCompletionWithUsage).not.toHaveBeenCalled();
  });
});
