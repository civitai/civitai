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

import { getCompletionWithUsage } from './generative-content';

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
