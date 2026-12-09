import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  callReleaseNotesModel,
  parseReleaseNotesModelReply,
} from '~/server/services/blocks/app-release-notes.service';

/**
 * The release-notes model call: which model it asks, and how it reads a reply that is not bare
 * JSON. Claude models often wrap the object in a code fence or a sentence of prose; a reply that
 * only `JSON.parse` accepts would fail every check and every generation.
 */

const { getTextCompletion, getJsonCompletionWithUsage } = vi.hoisted(() => ({
  getTextCompletion: vi.fn(),
  getJsonCompletionWithUsage: vi.fn(async () => {
    throw new Error('the release-notes call must not use the JSON-mode completion');
  }),
}));

vi.mock('~/server/services/ai/openrouter', () => ({
  AI_MODELS: {
    GPT_4O_MINI: 'openai/gpt-4o-mini',
    CLAUDE_HAIKU: 'anthropic/claude-haiku-5.5',
  },
  openrouter: { getTextCompletion, getJsonCompletionWithUsage },
}));

const REPLY = { findings: [{ problem: 'unsupported', claim: 'dark mode {toggle}' }], summary: 'x' };
const JSON_TEXT = JSON.stringify(REPLY);

describe('parseReleaseNotesModelReply', () => {
  it.each([
    ['bare JSON', JSON_TEXT],
    ['a ```json fence', '```json\n' + JSON_TEXT + '\n```'],
    ['a bare ``` fence', '```\n' + JSON_TEXT + '\n```'],
    ['prose before and after', `Here is the check:\n${JSON_TEXT}\nLet me know if you need more.`],
    [
      'prose with braces before and after',
      `I read the notes {both of them}:\n${JSON_TEXT}\nThe claim {dark mode} is the only one.`,
    ],
    ['a stray closing brace after', `${JSON_TEXT} }`],
    ['a non-JSON brace pair before', `Result {draft}: ${JSON_TEXT}`],
    ['prose around a fence', `Sure.\n\n\`\`\`json\n${JSON_TEXT}\n\`\`\`\n\nDone.`],
    ['leading whitespace', `\n\n  ${JSON_TEXT}  \n`],
  ])('reads %s', (_label, text) => {
    expect(parseReleaseNotesModelReply(text)).toEqual(REPLY);
  });

  it.each([
    ['no JSON at all', 'I could not check these notes.'],
    ['an empty reply', ''],
    ['a cut-off object', '{"findings": [{"problem": "unsupported"'],
  ])('refuses %s', (_label, text) => {
    expect(() => parseReleaseNotesModelReply(text)).toThrow('model reply was not JSON');
  });
});

describe('callReleaseNotesModel', () => {
  beforeEach(() => getTextCompletion.mockReset());

  it('asks Claude Haiku and parses a prose-wrapped reply', async () => {
    getTextCompletion.mockResolvedValue({
      content: `Here is the JSON:\n\`\`\`json\n${JSON_TEXT}\n\`\`\``,
      usage: { promptTokens: 1, completionTokens: 1 },
      finishReason: 'stop',
    });
    expect(await callReleaseNotesModel({ system: 'S', user: 'U' })).toEqual(REPLY);
    expect(getTextCompletion).toHaveBeenCalledTimes(1);
    expect(getTextCompletion.mock.lastCall?.[0]).toMatchObject({
      model: 'anthropic/claude-haiku-5.5',
      temperature: 0,
      messages: [
        { role: 'system', content: 'S' },
        { role: 'user', content: 'U' },
      ],
    });
  });

  it('fails a reply that hit the token limit, naming why', async () => {
    getTextCompletion.mockResolvedValue({
      content: '{"findings": [',
      usage: { promptTokens: 1, completionTokens: 1 },
      finishReason: 'length',
    });
    await expect(callReleaseNotesModel({ system: 'S', user: 'U' })).rejects.toThrow(
      'model reply was cut off'
    );
  });
});
