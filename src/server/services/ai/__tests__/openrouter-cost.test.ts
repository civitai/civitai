import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';

envMock.set({ OPENROUTER_API_KEY: 'test-key' });
const { openrouter } = await import('~/server/services/ai/openrouter');

// The real SDK parses these, so a schema that strips `usage.cost` is exercised, not assumed.
const completion = (content: string | null, cost?: number) =>
  new Response(
    JSON.stringify({
      id: 'gen-1',
      object: 'chat.completion',
      created: 1,
      model: 'openai/gpt-6-luna',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        ...(cost !== undefined ? { cost } : {}),
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const messages = [{ role: 'user' as const, content: 'x' }];

describe('getJsonCompletionWithUsage cost', () => {
  it('returns the cost OpenRouter reported for the call', async () => {
    fetchMock.mockResolvedValueOnce(completion('{"ok":true}', 0.00042));

    const { content, usage } = await openrouter!.getJsonCompletionWithUsage({ messages });

    expect(content).toEqual({ ok: true });
    expect(usage).toEqual({ promptTokens: 100, completionTokens: 20, costUsd: 0.00042 });
  });

  it('adds the cost of every attempt when a retry follows an empty reply', async () => {
    fetchMock
      .mockResolvedValueOnce(completion(null, 0.0001))
      .mockResolvedValueOnce(completion('{}', 0.0002));

    const { usage } = await openrouter!.getJsonCompletionWithUsage({ messages, retries: 1 });

    expect(usage.promptTokens).toBe(200);
    expect(usage.costUsd).toBeCloseTo(0.0003, 10);
  });

  it('reports no cost when an attempt did not carry one', async () => {
    fetchMock
      .mockResolvedValueOnce(completion(null))
      .mockResolvedValueOnce(completion('{}', 0.0002));

    const { usage } = await openrouter!.getJsonCompletionWithUsage({ messages, retries: 1 });

    expect(usage).toEqual({ promptTokens: 200, completionTokens: 40 });
  });
});

describe('getTextCompletion cost', () => {
  it('returns the cost OpenRouter reported for the call', async () => {
    fetchMock.mockResolvedValueOnce(completion('hello', 0.00042));

    const { content, usage } = await openrouter!.getTextCompletion({ messages });

    expect(content).toBe('hello');
    expect(usage.costUsd).toBe(0.00042);
  });
});
