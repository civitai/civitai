import { beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import type * as OpenRouterSdk from '@openrouter/sdk';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@openrouter/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenRouterSdk>()),
  OpenRouter: class {
    chat = { send };
  },
}));

envMock.set({
  OPENROUTER_API_KEY: 'test-key',
  FRESHDESK_DOMAIN: 'test.example',
  FRESHDESK_TOKEN: 'test-token',
});
const { openrouter } = await import('~/server/services/ai/openrouter');
const { getToolsForPhase } = await import('~/server/freshdesk-agent/freshdesk-tools');

const callTool = (name: string, args: Record<string, unknown> = {}) => ({
  choices: [
    {
      finishReason: 'tool_calls',
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ],
      },
    },
  ],
});
const finish = {
  choices: [{ finishReason: 'stop', message: { role: 'assistant', content: 'done' } }],
};

/** The tool message the loop sent back to the model on its second turn. */
function toolReplyOnSecondTurn() {
  const messages = send.mock.calls[1][0].messages as { role: string; content: string }[];
  return messages.find((m) => m.role === 'tool')?.content;
}

beforeEach(() => {
  send.mockReset();
});

describe('freshdesk agent loop runs only the tools its phase offers', () => {
  it.each([
    ['triage', 'query_database', { sql: 'SELECT 1' }],
    ['triage', 'investigate_user_account', { user_id: 1 }],
    ['kb-article', 'investigate_user_account', { user_id: 1 }],
    ['kb-article', 'close_ticket_as_spam', { ticket_id: 1 }],
  ] as const)('%s phase answers %s without running it', async (phase, tool, args) => {
    const tools = getToolsForPhase(phase);
    expect(tools.map((t) => t.function.name)).not.toContain(tool);
    const executeToolCall = vi.fn().mockResolvedValue('ran');
    send.mockResolvedValueOnce(callTool(tool, args)).mockResolvedValueOnce(finish);

    const result = await openrouter!.runAgentLoop({
      system: 's',
      userMessage: 'u',
      tools,
      executeToolCall,
    });

    expect(executeToolCall).not.toHaveBeenCalled();
    expect(toolReplyOnSecondTurn()).toBe(`Error: ${tool} is not available in this phase.`);
    expect(result.response).toBe('done');
  });

  it('runs a tool the phase offers', async () => {
    const tools = getToolsForPhase('kb-article');
    const executeToolCall = vi.fn().mockResolvedValue('ticket body');
    send
      .mockResolvedValueOnce(callTool('get_ticket', { ticket_id: 7 }))
      .mockResolvedValueOnce(finish);

    await openrouter!.runAgentLoop({ system: 's', userMessage: 'u', tools, executeToolCall });

    expect(executeToolCall).toHaveBeenCalledWith('get_ticket', { ticket_id: 7 });
    expect(toolReplyOnSecondTurn()).toBe('ticket body');
  });
});
