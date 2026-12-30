import { describe, expect, it } from 'vitest';
import {
  civBotToolDecision,
  jobStepTypes,
  knowledgePath,
  parseCivBotSettings,
  watchChatEmpty,
  readKnowledgeDocument,
  serializeCivBotSettings,
  writeKnowledgeDocument,
  type CivBotCapability,
} from '../civbot';
import { knowledgeReadParams } from '../civbot-knowledge';

const caps = (on: CivBotCapability[]) =>
  ({
    posting: on.includes('posting'),
    modelCreation: on.includes('modelCreation'),
    generation: on.includes('generation'),
    training: on.includes('training'),
  } as Record<CivBotCapability, boolean>);

describe('civBotToolDecision', () => {
  it('never runs a raw training or labelling job, even with every switch on', () => {
    const everything = caps(['generation', 'training', 'posting', 'modelCreation']);
    for (const stepType of [
      'training',
      'imageResourceTraining',
      'wdTagging',
      'mediaCaptioning',
      'audioCaptioning',
    ])
      expect(civBotToolDecision('run_step', { stepType }, everything)).toHaveProperty('refuse');
    expect(
      civBotToolDecision(
        'run_workflow',
        { steps: [{ $type: 'imageGen' }, { $type: 'training' }] },
        everything
      )
    ).toHaveProperty('refuse');
    expect(civBotToolDecision('caption_media', {}, everything)).toHaveProperty('refuse');
    expect(civBotToolDecision('run_step', { stepType: 'imageGen' }, everything)).toEqual({
      allow: true,
    });
    expect(
      civBotToolDecision('run_step', { stepType: 'videoGen' }, caps(['training']))
    ).toHaveProperty('refuse');
  });

  it('checks every step of a workflow, not just the last', () => {
    const input = { steps: [{ $type: 'imageGen' }, { $type: 'someNewStep' }] };
    expect(civBotToolDecision('run_workflow', input, caps(['generation']))).toHaveProperty(
      'refuse'
    );
    expect(civBotToolDecision('run_workflow', input, caps(['generation', 'training']))).toEqual({
      allow: true,
    });
  });

  it('judges the steps each tool submits, and refuses a call naming both', () => {
    const both = { stepType: 'imageGen', steps: [{ $type: 'training' }] };
    expect(jobStepTypes('run_workflow', both)).toEqual(['training']);
    expect(jobStepTypes('run_step', both)).toEqual(['imageGen']);
    expect(civBotToolDecision('run_workflow', both, caps(['generation']))).toHaveProperty('refuse');
    expect(civBotToolDecision('run_step', both, caps(['generation']))).toHaveProperty('refuse');
  });

  it('compares step types ignoring case', () => {
    const everything = caps(['generation', 'training', 'posting', 'modelCreation']);
    expect(civBotToolDecision('run_step', { stepType: 'WdTagging' }, everything)).toHaveProperty(
      'refuse'
    );
    expect(civBotToolDecision('run_step', { stepType: 'IMAGEGEN' }, caps(['generation']))).toEqual({
      allow: true,
    });
  });

  it('refuses a job whose step types it cannot read, even for a caller with every switch on', () => {
    const everything = caps(['generation', 'training', 'posting', 'modelCreation']);
    expect(civBotToolDecision('run_step', {}, everything)).toHaveProperty('refuse');
    expect(civBotToolDecision('run_workflow', { steps: 'x' }, everything)).toHaveProperty('refuse');
    expect(
      civBotToolDecision('run_workflow', { steps: [{ $type: 'imageGen' }, {}] }, everything)
    ).toHaveProperty('refuse');
  });

  it('transcribes dictation with every switch off', () => {
    expect(civBotToolDecision('run_step', { stepType: 'transcription' }, caps([]))).toEqual({
      allow: true,
    });
  });

  it('runs a step type on neither list only when generation and training are both on', () => {
    const input = { stepType: 'someNewStep' };
    expect(civBotToolDecision('run_step', input, caps(['generation']))).toHaveProperty('refuse');
    expect(civBotToolDecision('run_step', input, caps(['generation', 'training']))).toEqual({
      allow: true,
    });
  });

  it('gates page tools by their capability and passes read-only and unknown tools', () => {
    expect(civBotToolDecision('start_post', { files: [] }, caps([]))).toHaveProperty('refuse');
    expect(civBotToolDecision('start_post', { files: [] }, caps(['posting']))).toEqual({
      allow: true,
    });
    expect(civBotToolDecision('get_current_page', {}, caps([]))).toEqual({ allow: true });
    expect(civBotToolDecision('search_knowledge', {}, caps([]))).toEqual({ allow: true });
  });
});

describe('CivBot settings', () => {
  it('reads a missing row, or a brake that is not true, as CivBot off for mods only', () => {
    const off = { enabled: false, audience: 'mods', capabilities: caps([]) };
    expect(parseCivBotSettings(undefined)).toEqual(off);
    expect(parseCivBotSettings({ civbot: 'true', posting: 'true', audience: 'all' })).toEqual(off);
    expect(parseCivBotSettings({ civbot: true }).enabled).toBe(true);
  });

  it('reads a stored everyone as testers while everyone is not offered', () => {
    expect(parseCivBotSettings({ civbot: true, audience: 'everyone' }).audience).toBe('testers');
  });

  it('round-trips the audience, keeping keys a newer version stored when an older one saves', () => {
    const stored = { civbot: true, posting: false, futureCapability: true };
    const settings = {
      enabled: true,
      audience: 'testers' as const,
      capabilities: caps(['posting']),
    };
    const saved = serializeCivBotSettings(settings, stored);
    expect(saved).toMatchObject({ futureCapability: true, posting: true });
    expect(parseCivBotSettings(saved)).toEqual(settings);
  });
});

describe('watchChatEmpty', () => {
  it('is empty on a new chat, and not once a message goes or a saved chat opens', () => {
    const chat = new EventTarget();
    const seen: boolean[] = [];
    const stop = watchChatEmpty(chat, (empty) => seen.push(empty));
    const change = (saved: boolean) =>
      chat.dispatchEvent(new CustomEvent('chat-change', { detail: { chatId: 'c', saved } }));
    change(false);
    chat.dispatchEvent(new Event('before-send'));
    change(true);
    change(false);
    stop();
    change(true);
    expect(seen).toEqual([true, false, false, true]);
  });
});

describe('knowledge files', () => {
  it('writes a document the parser reads back unchanged, quotes and unknown hosts included', () => {
    const document = {
      title: 'What is "Copy Job ID"?',
      sites: ['civitai.red', 'comfy.civitai.com'],
      url: 'https://civitai.com/a, b',
      tags: ['buzz, colors'],
      body: 'Line one\n\n---\n\nLine two',
    };
    const read = readKnowledgeDocument(writeKnowledgeDocument(document));
    expect(read).toEqual({
      ok: true,
      document: { ...document, source: undefined, fetched: undefined },
    });
  });

  it('reads the README plain style: unquoted values and lists', () => {
    const read = readKnowledgeDocument(
      '---\ntitle: What can I use Blue Buzz for?\nsites: [civitai.red, comfy.civitai.com]\n---\n\nBlue Buzz pays.\n'
    );
    expect(read).toMatchObject({
      ok: true,
      document: {
        title: 'What can I use Blue Buzz for?',
        sites: ['civitai.red', 'comfy.civitai.com'],
      },
    });
  });

  it('builds paths only from a checked id', () => {
    expect(knowledgePath('document', 'what-is-buzz-1a2b3c4d')).toBe(
      'documents/what-is-buzz-1a2b3c4d.md'
    );
    expect(knowledgePath('document', '../personas/civbot')).toBeNull();
    expect(knowledgePath('personaSite', 'civbot', 'evil.com')).toBeNull();
    expect(knowledgePath('personaSite', 'civbot', 'civitai.red')).toBe(
      'personas/civbot/civitai.red.md'
    );
  });
});

describe('knowledge relay', () => {
  it('forwards reads of the knowledge namespace only', () => {
    const search = [
      ['schema', 'urn:schema:knowledge.civitai.com:match@v1'],
      ['view', 'urn:knowledge.civitai.com:view/search'],
      ['view_args', '{"q":"buzz","site":"civitai.com"}'],
    ] as [string, string][];
    expect(knowledgeReadParams(search)?.toString()).toContain('view=urn%3Aknowledge.civitai.com');
    expect(knowledgeReadParams([['schema', 'urn:schema:other.civitai.com:secret@v1']])).toBeNull();
    expect(
      knowledgeReadParams([
        ['schema', 'urn:schema:knowledge.civitai.com:document@v1'],
        ['urn', 'urn:other.civitai.com:documents/x'],
      ])
    ).toBeNull();
    expect(
      knowledgeReadParams([
        ['schema', 'urn:schema:knowledge.civitai.com:document@v1'],
        ['callback', 'https://evil.example'],
      ])
    ).toBeNull();
    expect(knowledgeReadParams([['urn', 'urn:knowledge.civitai.com:personas/civbot']])).toBeNull();
  });
});
