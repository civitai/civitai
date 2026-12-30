import { describe, expect, it } from 'vitest';
import { resolveKnowledgeFile } from '../knowledge-files';
import { staleShaDecision } from '../knowledge-repo';
import { liveCheckSummary, registryMatches, registryPersonaMatches } from '../live-check';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

describe('resolveKnowledgeFile', () => {
  const documents = { 'civbot.knowledge.edit': true } as const;

  it('never builds a path out of a crafted id or host', () => {
    for (const id of ['../personas/civchan', 'a/b', '..', 'Doc', '-x', ''])
      expect(resolveKnowledgeFile(documents, 'document', id).ok).toBe(false);
    expect(
      resolveKnowledgeFile({ 'civbot.personas.edit': true }, 'personaSite', 'civchan', '../../x').ok
    ).toBe(false);
  });

  it('keeps a document grant out of personas, restore included', () => {
    expect(resolveKnowledgeFile(documents, 'persona', 'civchan').ok).toBe(false);
    expect(resolveKnowledgeFile(documents, 'personaSite', 'civchan', 'civitai.com').ok).toBe(false);
    expect(resolveKnowledgeFile(documents, 'document', 'buzz-1a2b3c4d')).toEqual({
      ok: true,
      path: 'documents/buzz-1a2b3c4d.md',
    });
  });
});

describe('staleShaDecision', () => {
  it('retries once when the file is still at the sha the moderator opened', () => {
    expect(staleShaDecision(409, SHA_A, SHA_A, 0)).toBe('retry');
    expect(staleShaDecision(409, SHA_A, SHA_A, 1)).toBe('fail');
  });

  it('reports a change when the file moved, was deleted, or appeared under a new document', () => {
    expect(staleShaDecision(409, SHA_A, SHA_B, 0)).toBe('changed');
    expect(staleShaDecision(422, SHA_A, null, 0)).toBe('changed');
    expect(staleShaDecision(422, null, SHA_B, 0)).toBe('changed');
  });

  it('does not treat other errors as a stale sha', () => {
    expect(staleShaDecision(500, SHA_A, SHA_A, 0)).toBe('fail');
    expect(staleShaDecision(403, SHA_A, SHA_B, 0)).toBe('fail');
  });
});

describe('live check', () => {
  const saved = { deleted: false as const, title: 'Buzz', body: 'New text', sites: [] };

  it('waits for the saved version, not the one it replaced', () => {
    expect(registryMatches(saved, { title: 'Buzz', body: 'Old text' })).toBe(false);
    expect(registryMatches(saved, { title: 'Buzz ', body: '\nNew text\n' })).toBe(true);
    expect(registryMatches(saved, undefined)).toBe(false);
  });

  it('waits for a change to the sites or the link, not only the text', () => {
    const narrowed = { ...saved, sites: ['civitai.com'] };
    expect(registryMatches(narrowed, { title: 'Buzz', body: 'New text' })).toBe(false);
    expect(
      registryMatches(narrowed, { title: 'Buzz', body: 'New text', sites: ['civitai.com'] })
    ).toBe(true);
    const linked = { ...saved, url: 'https://civitai.com/b' };
    expect(
      registryMatches(linked, { title: 'Buzz', body: 'New text', url: 'https://civitai.com/a' })
    ).toBe(false);
  });

  it('counts a delete as live only once the registry returns nothing', () => {
    expect(registryMatches({ deleted: true }, { title: 'Buzz', body: 'x' })).toBe(false);
    expect(registryMatches({ deleted: true }, undefined)).toBe(true);
  });

  it('matches a persona only with every site prompt as saved, an emptied one included', () => {
    const expected = {
      name: 'CivChan',
      prompt: 'Be kind',
      examples: [],
      sitePrompts: { 'civitai.red': '' },
    };
    expect(
      registryPersonaMatches(expected, {
        name: 'CivChan',
        prompt: 'Be kind',
        sitePrompts: { 'civitai.red': 'old' },
      })
    ).toBe(false);
    expect(registryPersonaMatches(expected, { name: 'CivChan', prompt: 'Be kind' })).toBe(true);
  });

  it('names the sites search finds it on and the ones it does not', () => {
    expect(
      liveCheckSummary({
        live: true,
        sites: [
          { site: 'civitai.com', expected: false, found: false },
          { site: 'civitai.red', expected: true, found: true },
        ],
      })
    ).toBe('Live on civitai.red, not on civitai.com.');
    expect(
      liveCheckSummary({
        live: true,
        sites: [
          { site: 'civitai.com', expected: false, found: true },
          { site: 'civitai.red', expected: true, found: true },
        ],
      })
    ).toMatch(/found on civitai.com, where it shouldn't be/);
    expect(
      liveCheckSummary({
        live: true,
        sites: [
          { site: 'civitai.com', expected: true, found: null },
          { site: 'civitai.red', expected: true, found: true },
        ],
      })
    ).toMatch(/search failed on civitai.com/);
    expect(liveCheckSummary({ live: false, deleted: false })).toMatch(/^Not live/);
  });
});
