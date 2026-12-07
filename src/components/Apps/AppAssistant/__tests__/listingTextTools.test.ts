import { describe, expect, it } from 'vitest';
import {
  NO_APP_FOR_LISTING_TEXT,
  NO_LISTING_TEXT_CHANGES,
  ONLY_LISTING_TEXT_FIELDS,
  UPDATE_LISTING_TEXT,
  createListingTextTools,
  listingTextOfferOf,
} from '@civitai/app-assistant';
import { createAssistantGate } from '~/components/Apps/AppAssistant/assistantGate';
import {
  LISTING_TEXT_SAVED_IN_REVIEW_MESSAGE,
  LISTING_TEXT_SAVED_MESSAGE,
  listingTextProblems,
  listingTextSavedMessage,
  sandboxManifestFiles,
  versionInReviewOf,
  withListingText,
} from '~/components/Apps/AppAssistant/assistantListingText';

/**
 * `update_listing_text` only OFFERS: it writes nothing and returns the offer the page's card shows
 * (`assistantListingText.ts`), whose press is the only thing that writes block.manifest.json.
 */

const tools = (app: string | null) =>
  createListingTextTools({ current: () => app, nextId: () => 'offer-3' });
const execute = (input: Record<string, unknown>, app: string | null = 'pixel-garden') =>
  tools(app)[UPDATE_LISTING_TEXT]!.execute(input);

describe('update_listing_text', () => {
  it('returns an offer naming the open app and the trimmed new values, for the card', () => {
    const output = execute({ tagline: '  Grow pixel plants  ', bugs: 'https://example.com/help' });
    expect(output).toMatchObject({
      awaitsUser: true,
      listingText: 'offer-3',
      app: 'pixel-garden',
      changes: { tagline: 'Grow pixel plants', bugs: 'https://example.com/help' },
    });
    expect(
      listingTextOfferOf({ name: UPDATE_LISTING_TEXT, input: {}, output, isError: false })
    ).toEqual(output);
  });

  it('refuses a key the listing does not take from these five, such as the name', () => {
    expect(() => execute({ name: 'Pixel Garden 2' })).toThrow(ONLY_LISTING_TEXT_FIELDS);
    expect(() => execute({ tagline: 'ok', contentRating: 'x' })).toThrow(ONLY_LISTING_TEXT_FIELDS);
  });

  it('offers nothing without an open app, without a change, or with a blank value', () => {
    expect(() => execute({ tagline: 'x' }, null)).toThrow(NO_APP_FOR_LISTING_TEXT);
    expect(() => execute({})).toThrow(NO_LISTING_TEXT_CHANGES);
    expect(() => execute({ description: '   ' })).toThrow(
      'description must be text that is not blank.'
    );
    expect(() => execute({ category: 3 })).toThrow('category must be text that is not blank.');
  });

  it('a refused, failed or subagent call, or one naming another key, is no offer', () => {
    const output = execute({ tagline: 'Grow pixel plants' });
    const base = { name: UPDATE_LISTING_TEXT, input: {}, output, isError: false };
    expect(listingTextOfferOf({ ...base, refused: 'no' })).toBeNull();
    expect(listingTextOfferOf({ ...base, isError: true })).toBeNull();
    expect(listingTextOfferOf({ ...base, subagent: 'call-1' })).toBeNull();
    expect(listingTextOfferOf({ ...base, name: 'publish_app_source' })).toBeNull();
    const widened = { ...(output as object), changes: { name: 'Other' } };
    expect(listingTextOfferOf({ ...base, output: widened })).toBeNull();
  });

  it('the page offers the tool only when it can carry out the press', () => {
    expect(Object.keys(createAssistantGate().tools)).not.toContain(UPDATE_LISTING_TEXT);
    const gate = createAssistantGate({
      openApp: () => 'pixel-garden',
      listingText: {
        openApp: () => 'pixel-garden',
        files: { read: async () => '{}', write: async () => undefined },
      },
    });
    expect(Object.keys(gate.tools)).toContain(UPDATE_LISTING_TEXT);
  });
});

describe('listingTextProblems: what a submit would refuse', () => {
  it('takes valid values for all five keys', () => {
    expect(
      listingTextProblems({
        description: 'Grow and trade pixel plants.',
        tagline: 'Grow pixel plants',
        category: 'games',
        repository: 'https://github.com/someone/pixel-garden',
        bugs: 'https://example.com/help',
      })
    ).toEqual({});
  });

  it('refuses each invalid value with the manifest validator’s reason', () => {
    expect(
      listingTextProblems({
        tagline: 'x'.repeat(141),
        category: 'not-a-category',
        repository: 'https://example.com/someone/pixel-garden',
        bugs: 'http://example.com/help',
      })
    ).toEqual({
      tagline: 'tagline must be ≤140 chars',
      category: expect.stringMatching(/^category must be one of /),
      repository:
        'repository host "example.com" is not an accepted source host (github.com, gitlab.com, codeberg.org)',
      bugs: expect.stringMatching(/^bugs /),
    });
  });
});

describe('withListingText', () => {
  it('sets the new values and keeps every other key where it was', () => {
    const before = JSON.stringify({
      blockId: 'pixel-garden',
      name: 'Pixel Garden',
      tagline: 'Old line',
      version: '1.0.0',
      scopes: ['models:read'],
    });
    const after = withListingText(before, { tagline: 'Grow pixel plants', bugs: 'https://x.io/b' });
    expect(after.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(after) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([
      'blockId',
      'name',
      'tagline',
      'version',
      'scopes',
      'bugs',
    ]);
    expect(parsed).toEqual({
      blockId: 'pixel-garden',
      name: 'Pixel Garden',
      tagline: 'Grow pixel plants',
      version: '1.0.0',
      scopes: ['models:read'],
      bugs: 'https://x.io/b',
    });
  });
});

describe('sandboxManifestFiles', () => {
  const answer = (result: unknown) =>
    new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
  const text = (value: unknown, isError = false) => ({
    isError,
    content: [{ type: 'text', text: JSON.stringify(value) }],
  });

  it('reads the whole manifest with the sandbox’s read_file, and writes it with write_file', async () => {
    const calls: { name: string; arguments: Record<string, unknown> }[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const { params } = JSON.parse(String(init.body)) as {
        params: { name: string; arguments: Record<string, unknown> };
      };
      calls.push(params);
      return params.name === 'read_file'
        ? answer(text({ path: 'pixel-garden/block.manifest.json', size: 2, content: '{}' }))
        : answer(text({ ok: true }));
    }) as unknown as typeof fetch;
    const files = sandboxManifestFiles('https://sandbox.test/mcp', async () => 'tok', fetchImpl);
    expect(await files.read('pixel-garden')).toBe('{}');
    await files.write('pixel-garden', '{"a":1}\n');
    expect(calls).toEqual([
      { name: 'read_file', arguments: { path: 'pixel-garden/block.manifest.json' } },
      {
        name: 'write_file',
        arguments: { path: 'pixel-garden/block.manifest.json', content: '{"a":1}\n' },
      },
    ]);
  });

  it('a cut-off read, or a refused write, throws rather than passing for the file', async () => {
    const cut = (async () =>
      answer(text({ size: 9000, truncated: true, content: '{"a":' }))) as unknown as typeof fetch;
    await expect(
      sandboxManifestFiles('https://sandbox.test/mcp', async () => 'tok', cut).read('pixel-garden')
    ).rejects.toThrow();
    const refused = (async () => answer(text('no space', true))) as unknown as typeof fetch;
    await expect(
      sandboxManifestFiles('https://sandbox.test/mcp', async () => 'tok', refused).write(
        'pixel-garden',
        '{}'
      )
    ).rejects.toThrow();
  });
});

describe('a version waiting for review', () => {
  const at = (kind: string, status: string) => ({ submissions: [{ kind, status }] });

  it('is a pending VERSION submission, not a pending listing change or a reviewed version', () => {
    expect(versionInReviewOf(at('version', 'pending'))).toBe(true);
    expect(versionInReviewOf(at('listing', 'pending'))).toBe(false);
    expect(versionInReviewOf(at('version', 'approved'))).toBe(false);
    expect(versionInReviewOf(null)).toBe(false);
  });

  it('changes what the page tells the assistant after the press', () => {
    expect(listingTextSavedMessage(true)).toBe(LISTING_TEXT_SAVED_IN_REVIEW_MESSAGE);
    expect(listingTextSavedMessage(false)).toBe(LISTING_TEXT_SAVED_MESSAGE);
    expect(listingTextSavedMessage(null)).toBe(LISTING_TEXT_SAVED_MESSAGE);
    expect(LISTING_TEXT_SAVED_IN_REVIEW_MESSAGE).toContain('waiting for review');
  });
});
