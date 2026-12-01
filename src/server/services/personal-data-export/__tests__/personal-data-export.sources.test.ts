import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BLOCK_STEP_NAME } from '~/server/services/blocks/block-workflow-steps';
import type { ExportWriter } from '../output';
import { PG_FETCH_SIZE, exportPostgres, planPostgresExport } from '../sources/postgres';
import {
  GRAPH_CREDENTIAL_REMOVED,
  GRAPH_MEDIA_REMOVED,
  GRAPH_VALUE_MAX,
  MONGO_BATCH_SIZE,
  MONGO_DOC_CAP,
  MONGO_MAX_TIME_MS,
  exportWorkflows,
  USER_STEP_TYPES,
  isUserGeneration,
  reduceWorkflow,
  workflowRange,
  type WorkflowCollection,
} from '../sources/mongo';

const SUBJECT = 777;

/** Collects every file in memory, the way the zip would receive them. */
function memoryWriter() {
  const files = new Map<string, string>();
  const writer: ExportWriter = {
    async addFile(name, content) {
      let text = '';
      if (typeof content === 'string') text = content;
      else for await (const chunk of content) text += chunk;
      files.set(name, text);
    },
  };
  return { files, writer };
}

/**
 * A pg client whose cursor serves `rowsFor(table)` in FETCH-sized pages. Tables named in `failOn`
 * fail at DECLARE. Bounded: a FETCH past the data returns an empty page, and the number of FETCHes is
 * capped so a paging bug reads as a count, not a hang.
 */
function fakeClient(opts: {
  rowsFor: (table: string) => Record<string, unknown>[];
  failOn?: Set<string>;
  failMidStream?: string;
  /** Catalog rows for the index check: (table, leading column | null, estimated rows). */
  catalog?: { table: string; column: string | null; est: string }[];
}) {
  let current: { rows: Record<string, unknown>[]; offset: number; table: string } | null = null;
  let fetches = 0;
  let released = 0;
  // Like Postgres: after an error, everything but ROLLBACK fails until the transaction ends.
  let aborted = false;
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql === 'ROLLBACK' || sql === 'COMMIT') {
        aborted = false;
        current = null;
        return { rows: [] };
      }
      if (aborted) throw new Error('current transaction is aborted');
      if (sql.startsWith('SELECT cl.relname')) return { rows: opts.catalog ?? [] };
      const declare =
        /^DECLARE export_cursor NO SCROLL CURSOR FOR SELECT .*? FROM "([^"]+)" WHERE/s.exec(sql);
      if (declare) {
        if (opts.failOn?.has(declare[1])) {
          aborted = true;
          throw new Error(`boom ${declare[1]}`);
        }
        current = { rows: opts.rowsFor(declare[1]), offset: 0, table: declare[1] };
        return { rows: [] };
      }
      if (sql.startsWith('FETCH')) {
        if (++fetches > 10_000) throw new Error('too many FETCHes');
        if (!current) throw new Error('FETCH with no cursor');
        if (current.table === opts.failMidStream && current.offset > 0)
          throw new Error('mid-stream');
        const page = current.rows.slice(current.offset, current.offset + PG_FETCH_SIZE);
        current.offset += page.length;
        return { rows: page };
      }
      return { rows: [] };
    },
    release: () => {
      released++;
    },
  };
  return { client, statements, fetches: () => fetches, released: () => released };
}

describe('exportPostgres', () => {
  const comments = Array.from({ length: PG_FETCH_SIZE * 2 + 3 }, (_, i) => ({
    id: i + 1,
    userId: SUBJECT,
    content: `c${i}`,
  }));

  it('writes every row across pages, and the manifest counts what was written', async () => {
    const { files, writer } = memoryWriter();
    const { client, statements, released } = fakeClient({
      rowsFor: (t) => (t === 'CommentV3' ? comments : []),
    });
    const result = await exportPostgres({
      userId: SUBJECT,
      writer,
      connect: async () => client as never,
      onNote: () => undefined,
      onError: () => undefined,
    });
    const entry = result.files.find((f) => f.file === 'data/postgres/CommentV3.csv');
    const csv = files.get('data/postgres/CommentV3.csv') ?? '';
    const dataLines = csv.split('\r\n').filter(Boolean).length - 1;
    expect(dataLines).toBe(comments.length);
    expect(entry?.rows).toBe(comments.length);
    expect(entry?.status).toBe('complete');
    // Each table is read in its own read-only transaction with a statement limit scoped to it, and
    // the pooled connection goes back.
    const begins = statements.filter((q) => q === 'BEGIN READ ONLY').length;
    expect(begins).toBe(result.files.length);
    expect(statements.filter((q) => q.startsWith('SET LOCAL statement_timeout')).length).toBe(
      begins
    );
    expect(statements.some((q) => /^SET statement_timeout/.test(q))).toBe(false);
    expect(released()).toBe(1);
  });

  it('skips, as unavailable, a large table whose subject column leads no index', async () => {
    const { writer } = memoryWriter();
    const { client, statements } = fakeClient({
      rowsFor: () => [],
      catalog: [
        { table: 'CommentV3', column: null, est: '90000000' },
        { table: 'CommentV3', column: 'id', est: '90000000' },
        { table: 'Article', column: null, est: '90000000' },
        { table: 'Article', column: 'userId', est: '90000000' },
      ],
    });
    const result = await exportPostgres({
      userId: SUBJECT,
      writer,
      connect: async () => client as never,
      onNote: () => undefined,
      onError: () => undefined,
    });
    const status = (t: string) =>
      result.files.find((f) => f.file === `data/postgres/${t}.csv`)?.status;
    expect(status('CommentV3')).toBe('not-included');
    expect(status('Article')).toBe('complete');
    expect(statements.some((q) => /CURSOR FOR SELECT .*? FROM "CommentV3" WHERE/s.test(q))).toBe(
      false
    );
  });

  it('writes no file for an empty table but still lists it with zero rows', async () => {
    const { files, writer } = memoryWriter();
    const { client } = fakeClient({ rowsFor: () => [] });
    const result = await exportPostgres({
      userId: SUBJECT,
      writer,
      connect: async () => client as never,
      onNote: () => undefined,
      onError: () => undefined,
    });
    expect(files.size).toBe(0);
    expect(result.files.length).toBe(planPostgresExport(SUBJECT).length);
    expect(result.files.every((f) => f.rows === 0)).toBe(true);
  });

  it('marks a table that fails before its file starts unavailable, and goes on', async () => {
    const { files, writer } = memoryWriter();
    const errors: string[] = [];
    const { client } = fakeClient({
      rowsFor: (t) => (t === 'CommentV3' ? comments.slice(0, 2) : []),
      failOn: new Set(['Article']),
    });
    const result = await exportPostgres({
      userId: SUBJECT,
      writer,
      connect: async () => client as never,
      onNote: () => undefined,
      onError: (t) => errors.push(t),
    });
    expect(result.files.find((f) => f.file === 'data/postgres/Article.csv')?.status).toBe(
      'unavailable'
    );
    expect(errors).toEqual(['Article']);
    expect(files.has('data/postgres/CommentV3.csv')).toBe(true);
  });

  it('fails the whole attempt when a table fails after its file started', async () => {
    const { writer } = memoryWriter();
    const { client } = fakeClient({
      rowsFor: (t) => (t === 'CommentV3' ? comments : []),
      failMidStream: 'CommentV3',
    });
    await expect(
      exportPostgres({
        userId: SUBJECT,
        writer,
        connect: async () => client as never,
        onNote: () => undefined,
        onError: () => undefined,
      })
    ).rejects.toThrow('mid-stream');
  });

  it('counts internal notes and hands them over without writing them into the data file', async () => {
    const { files, writer } = memoryWriter();
    const notes: string[] = [];
    const { client } = fakeClient({
      rowsFor: (t) =>
        t === 'Appeal'
          ? [
              { id: 1, userId: SUBJECT, internalNotes: 'secret note', resolvedReason: 'mod text' },
              { id: 2, userId: SUBJECT, internalNotes: null },
            ]
          : [],
    });
    const result = await exportPostgres({
      userId: SUBJECT,
      writer,
      connect: async () => client as never,
      onNote: (n) => notes.push(n.text),
      onError: () => undefined,
    });
    expect(result.noteCount).toBe(2);
    expect(notes.sort()).toEqual(['mod text', 'secret note']);
    expect(files.get('data/postgres/Appeal.csv')).not.toContain('secret note');
    expect(files.get('data/postgres/Appeal.csv')).not.toContain('mod text');
  });
});

describe('exportWorkflows', () => {
  it('reads the id range for the user, by _id, with the batch, time and cap limits', async () => {
    let seen: unknown[] = [];
    const collection: WorkflowCollection = {
      find(filter, options) {
        seen = [filter, options];
        return Object.assign(
          (async function* () {
            yield* [];
          })(),
          { close: async () => undefined }
        );
      },
    };
    await exportWorkflows({ userId: SUBJECT, writer: memoryWriter().writer, collection });
    expect(seen).toEqual([
      { _id: { $gte: '777-', $lt: '777.' } },
      {
        sort: { _id: 1 },
        hint: '_id_',
        batchSize: MONGO_BATCH_SIZE,
        maxTimeMS: MONGO_MAX_TIME_MS,
        limit: MONGO_DOC_CAP + 1,
      },
    ]);
  });

  it('marks the file partial past the cap, and stops reading', async () => {
    let yielded = 0;
    const collection: WorkflowCollection = {
      find() {
        return Object.assign(
          (async function* () {
            for (let i = 0; i < MONGO_DOC_CAP + 50; i++) {
              yielded++;
              yield { _id: `777-${i}`, Steps: [{ _t: 'imageGen' }] };
            }
          })(),
          { close: async () => undefined }
        );
      },
    };
    const entry = await exportWorkflows({
      userId: SUBJECT,
      writer: memoryWriter().writer,
      collection,
    });
    expect(entry.status).toBe('partial');
    expect(entry.rows).toBe(MONGO_DOC_CAP);
    expect(yielded).toBeLessThan(MONGO_DOC_CAP + 2);
  });

  /** Stored shape: PascalCase keys, except inside Metadata, which keeps the site's own camelCase. */
  const storedDoc = () => ({
    _id: '777-1',
    Status: 3,
    CreatedAt: new Date('2026-11-06T00:00:00Z'),
    Tags: ['gen'],
    CallbackUrl: 'https://x/cb?token=1',
    AccessToken: 'abc',
    PromptScan: { ScanContract: 'c', Scores: { A: 0.9 }, TriggeredLabels: ['x'] },
    TraceContext: { TraceParent: '00-abc-def-01' },
    Metadata: { params: { _v: { prompt: 'meta cat', seed: 1 } }, purpose: 'internal' },
    Steps: [
      {
        _t: 'textToImage',
        Name: '0',
        Input: { Prompt: 'a cat', NegativePrompt: 'blurry', Seed: 5, User: 'u', Trace: 1 },
        Output: {
          Images: [
            { _id: 'ok', Url: 'https://blob/ok', Width: 512, JobId: 'j', BlockedReason: null },
            { _id: 'bad', Url: 'https://blob/bad', BlockedReason: 'policy' },
          ],
          ModerationStatus: 1,
          Rating: { general: 0.9 },
        },
        State: { DestinationBlobKey: 'k', JobImageHashes: { j: ['h'] }, Errors: ['e'] },
        Metadata: { requested_model: 'm' },
      },
    ],
  });

  it("keeps the user's own prompt and settings and the outputs not blocked", () => {
    const out = reduceWorkflow(storedDoc()) as Record<string, any>;
    expect(out.Steps[0].Input).toEqual({ Prompt: 'a cat', NegativePrompt: 'blurry', Seed: 5 });
    expect(out.Metadata.params).toEqual({ _v: { prompt: 'meta cat', seed: 1 } });
    expect(out.Steps[0].Output.Images).toEqual([{ _id: 'ok', Url: 'https://blob/ok', Width: 512 }]);
    expect(out).toMatchObject({ _id: '777-1', Status: 3 });
    expect(out.CreatedAt).toBe('2026-11-06T00:00:00.000Z');
  });

  it('writes only listed keys: no prompt check, credentials, storage keys, trace or state', () => {
    const out = reduceWorkflow(storedDoc()) as Record<string, any>;
    for (const k of ['PromptScan', 'TraceContext', 'CallbackUrl', 'AccessToken'])
      expect(out, k).not.toHaveProperty(k);
    expect(out.Metadata).not.toHaveProperty('purpose');
    expect(Object.keys(out.Steps[0]).sort()).toEqual(['Input', 'Name', 'Output', '_t']);
    expect(Object.keys(out.Steps[0].Output)).toEqual(['Images']);
    const text = JSON.stringify(out);
    for (const s of ['Scores', 'TriggeredLabels', 'ScanContract', 'https://blob/bad', '00-abc'])
      expect(text, s).not.toContain(s);
  });

  it('writes no workflow tags, so a pipeline-naming tag on a kept generation stays out', () => {
    const out = reduceWorkflow({ ...storedDoc(), Tags: ['gen', 'textScan', 'moderation-x'] });
    expect(out).not.toHaveProperty('Tags');
    const text = JSON.stringify(out);
    for (const s of ['textScan', 'moderation-x']) expect(text, s).not.toContain(s);
  });

  it('drops an unknown key the orchestrator adds later, at the top and inside a step', () => {
    const doc = { ...storedDoc(), NewInternalThing: { x: 1 } };
    doc.Steps[0] = { ...doc.Steps[0], NewStepThing: 'y' } as (typeof doc.Steps)[0];
    const out = reduceWorkflow(doc) as Record<string, any>;
    expect(out).not.toHaveProperty('NewInternalThing');
    expect(out.Steps[0]).not.toHaveProperty('NewStepThing');
  });

  describe('which workflows are written', () => {
    const step = (
      _t: string,
      Name: string,
      Input: object = { MediaUrl: 'https://other/u.png' }
    ) => ({
      _t,
      Name,
      Input,
    });
    // Shapes the site's own checks submit, most with no purpose set, so the step types alone must
    // exclude them.
    const siteChecks: Record<string, object> = {
      'text moderation': {
        Metadata: { mode: 'text', entityType: 'Article', entityId: 1 },
        Steps: [step('XGuardModerationStep', 'textModeration', { Mode: 'text', Text: 'OTHER' })],
      },
      'prompt moderation': {
        Metadata: {},
        Steps: [step('xGuardModeration', 'promptModeration', { PositivePrompt: 'OTHER' })],
      },
      'image scan': {
        Metadata: { imageId: 1 },
        Steps: [
          step('WdTaggingStep', 'tags', { MediaUrl: 'https://other/u.png', Threshold: 0.3 }),
          step('MediaRatingStep', 'rating'),
          step('mediaHash', 'hash'),
        ],
      },
      'perceptual hash': { Metadata: {}, Steps: [step('mediaHash', '')] },
      'audio moderation': {
        Metadata: { scan: 'audio' },
        Steps: [step('audioCaptioning', 'audio')],
      },
      'video scan': {
        Metadata: { imageId: 1 },
        Steps: [
          step('videoFrameExtraction', 'frames'),
          step('repeat', 'r', { Template: { $type: 'wdTagging', Name: 'tags' } }),
        ],
      },
      'language model check': {
        Metadata: { purpose: 'text-scan-preview' },
        Steps: [
          step('ChatCompletionStep', 'textScan', {
            Messages: [{ _t: 'SystemMessage', Content: 'SYSTEM-TEXT' }],
          }),
        ],
      },
      'unknown future step type': { Metadata: {}, Steps: [step('someNewInternalStep', '0')] },
      'a step with no type': { Metadata: {}, Steps: [{ Name: '0', Input: {} }] },
      'a step that is not an object': { Metadata: {}, Steps: [step('imageGen', '0'), null] },
      'a scan marker on a generation step': {
        Metadata: { scan: 'audio' },
        Steps: [step('imageGen', '0')],
      },
      'no steps': { Metadata: {}, Steps: [] },
      'a site purpose on a generation step': {
        Metadata: { purpose: 'moderation-review' },
        Steps: [step('imageGen', '0')],
      },
      'a generation followed by a check step': {
        Metadata: {},
        Steps: [step('imageGen', '0'), step('wdTagging', 'tags')],
      },
      'a generation step named as a scan': {
        Metadata: {},
        Steps: [step('textToImage', '0'), step('textToImage', 'promptScan')],
      },
    };

    for (const [name, doc] of Object.entries(siteChecks))
      it(`leaves out ${name}`, () =>
        expect(isUserGeneration({ _id: '777-9', ...doc })).toBe(false));

    it('keeps generations, whichever way the step type is stored', () => {
      expect(isUserGeneration(storedDoc())).toBe(true);
      for (const purpose of [
        'checkpoint-merge',
        'preview-style',
        'generationSource',
        'trainingData',
      ])
        expect(isUserGeneration({ ...storedDoc(), Metadata: { purpose } }), purpose).toBe(true);
      for (const purpose of [
        'text-scan-preview',
        'moderation-review',
        'audit',
        'textScan',
        'imageReview',
        'promptAudit',
        'scanning',
        'checks',
        'reviewed',
        'scanned',
        'classifierRun',
        'HTMLScan',
      ])
        expect(isUserGeneration({ ...storedDoc(), Metadata: { purpose } }), purpose).toBe(false);
      for (const t of [...USER_STEP_TYPES, 'ImageGenStep', 'VideoGenStep'])
        expect(isUserGeneration({ Steps: [step(t, '0'), step('textToImage', '1')] }), t).toBe(true);
    });

    /**
     * The generator's own list of what a user sees: `normalizeStepOutput`'s switch, read as text
     * (step type -> the output keys it reads). A type or output key added there and not here would
     * silently drop those generations or their files from the export.
     */
    const generatorOutputs = () => {
      const src = readFileSync(
        resolve(__dirname, '../../orchestrator/orchestration-new.service.ts'),
        'utf8'
      );
      const start = src.indexOf('export function normalizeStepOutput');
      const end = src.indexOf('\n}\n', start);
      if (start < 0 || end < 0 || !src.slice(start, end).includes('switch (step.$type)'))
        throw new Error(
          'normalizeStepOutput is no longer a switch on step.$type: update this test'
        );
      const parts = src.slice(start, end).split(/case '(\w+)':/);
      const out = new Map<string, string[]>();
      let next: string[] = [];
      for (let i = parts.length - 2; i >= 1; i -= 2) {
        const keys = [...parts[i + 1].matchAll(/output\.(\w+)/g)].map((m) => m[1]);
        // A case with no body of its own falls through to the next one.
        if (keys.length) next = [...new Set(keys)];
        out.set(parts[i], next);
      }
      // polyGen's primary model is read through a helper (getPolyGenPrimaryModel).
      out.get('polyGen')?.push('model');
      return out;
    };

    it('keeps every step type whose output the generator shows the user', () => {
      const types = [...generatorOutputs().keys()];
      expect(types.length).toBeGreaterThan(10);
      for (const c of types) expect(USER_STEP_TYPES.has(c.toLowerCase()), c).toBe(true);
    });

    it('writes every output file the generator shows the user, as a link', () => {
      const pascal = (k: string) => k[0].toUpperCase() + k.slice(1);
      for (const [type, keys] of generatorOutputs()) {
        expect(keys.length, `${type} reads no output keys`).toBeGreaterThan(0);
        for (const key of keys) {
          const url = `https://blob/${type}-${key}`;
          const file = { Url: url, Width: 1, JobId: 'j' };
          const value =
            key === 'basicAnimations' ? { WalkingModel: file } : key.endsWith('s') ? [file] : file;
          const doc = {
            ...storedDoc(),
            Steps: [{ _t: type, Name: '0', Output: { [pascal(key)]: value } }],
          };
          const text = JSON.stringify(reduceWorkflow(doc));
          expect(text, `${type}.${key}`).toContain(url);
          expect(text, `${type}.${key}`).not.toContain('JobId');
        }
      }
    });

    it('writes none of the check workflows into the file', async () => {
      const collection: WorkflowCollection = {
        find() {
          return Object.assign(
            (async function* () {
              yield storedDoc();
              for (const d of Object.values(siteChecks)) yield { _id: '777-9', ...d };
            })(),
            { close: async () => undefined }
          );
        },
      };
      const { files, writer } = memoryWriter();
      const entry = await exportWorkflows({ userId: SUBJECT, writer, collection });
      const text = files.get(entry.file)!;
      expect(entry.rows).toBe(1);
      for (const s of ['777-9', 'OTHER', 'https://other', 'SYSTEM-TEXT'])
        expect(text, s).not.toContain(s);
    });
  });

  // Pins the export policy of #10782: a user's archive carries their own values and the
  // results they were shown, never text the site or an App Block author wrote.
  describe('language-model, captioning and App Block steps', () => {
    // Template text the site or an App Block author wrote. It must never reach the export.
    const SITE = 'SITE-TEMPLATE-TEXT';
    const AUTHOR = 'AUTHOR-GRAPH-TEXT';
    const one = (stepDoc: object, Metadata: object = {}) => {
      const doc = { _id: '777-5', Status: 3, Metadata, Steps: [stepDoc] };
      expect(isUserGeneration(doc)).toBe(true);
      const out = reduceWorkflow(doc) as Record<string, any>;
      return { out, step: out.Steps[0], text: JSON.stringify(out) };
    };

    it('chat: writes the assistant reply and the params prompt, never any input message', () => {
      const { out, step, text } = one(
        {
          _t: 'ChatCompletionStep',
          Name: '0',
          Input: {
            Model: 'm',
            Messages: [
              { Role: 'system', Content: `${SITE} system` },
              { Role: 'developer', Content: `${SITE} developer` },
              { Role: 'user', Content: `Write a song. ${SITE} Output JSON.` },
              { Role: 'tool', Content: `${SITE} tool` },
            ],
            Tools: [{ Function: { Name: SITE } }],
          },
          Output: {
            Id: 'chatcmpl-1',
            Choices: [
              {
                Index: 0,
                Message: {
                  Role: 'assistant',
                  Content: 'the reply',
                  ToolCalls: [{ Function: { Arguments: SITE } }],
                },
                FinishReason: 'stop',
              },
            ],
            Usage: { TotalTokens: 5 },
            Parsed: { lyrics: SITE },
          },
        },
        { params: { prompt: 'my own song idea' } }
      );
      expect(step).not.toHaveProperty('Input');
      expect(step.Output).toEqual({ Choices: [{ Message: { Content: 'the reply' } }] });
      expect(out.Metadata.params).toEqual({ prompt: 'my own song idea' });
      expect(text).not.toContain(SITE);
    });

    it('chat: a reply made of parts keeps only their text', () => {
      const { step, text } = one({
        _t: 'chatCompletion',
        Name: '0',
        Output: {
          Choices: [
            {
              Message: {
                Content: [
                  { Type: 'text', Text: 'part one' },
                  { Type: 'imageUrl', ImageUrl: { Url: `https://x/${SITE}` } },
                ],
              },
            },
          ],
        },
      });
      expect(step.Output.Choices[0].Message.Content).toEqual(['part one']);
      expect(text).not.toContain(SITE);
    });

    it('chat: with no params prompt, only the reply is written', () => {
      const { out, step } = one({
        _t: 'chatCompletion',
        Name: '0',
        Input: { Messages: [{ Role: 'user', Content: SITE }] },
        Output: { Choices: [{ Message: { Content: 'only this' } }] },
      });
      expect(out.Metadata ?? {}).toEqual({});
      expect(step).toEqual({
        _t: 'chatCompletion',
        Name: '0',
        Output: { Choices: [{ Message: { Content: 'only this' } }] },
      });
    });

    it('prompt enhancement: prompt in, enhanced prompt out, no site instruction or issues', () => {
      const { out, step, text } = one(
        {
          _t: 'PromptEnhancementStep',
          Name: '0',
          Input: {
            Ecosystem: 'flux',
            Prompt: 'a cat',
            NegativePrompt: 'blurry',
            Instruction: `${SITE} expand`,
            Temperature: 0.7,
          },
          Output: {
            EnhancedPrompt: 'a fluffy cat',
            EnhancedNegativePrompt: 'blurry, lowres',
            Recommendations: ['add lighting'],
            Issues: [{ Kind: SITE }],
          },
        },
        { userInstruction: 'make it cozy', instruction: SITE }
      );
      expect(step.Input).toEqual({ Ecosystem: 'flux', Prompt: 'a cat', NegativePrompt: 'blurry' });
      expect(step.Output).toEqual({
        EnhancedPrompt: 'a fluffy cat',
        EnhancedNegativePrompt: 'blurry, lowres',
        Recommendations: ['add lighting'],
      });
      expect(out.Metadata).toEqual({ userInstruction: 'make it cozy' });
      expect(text).not.toContain(SITE);
    });

    it('media captioning: the media link and the caption, no custom instructions', () => {
      const { step, text } = one({
        _t: 'mediaCaptioning',
        Name: '0',
        Input: { MediaUrl: 'https://u/img.png', CustomInstructions: SITE, Model: 'joy-caption' },
        Output: { Caption: 'a cat on a mat' },
      });
      expect(step.Input).toEqual({ MediaUrl: 'https://u/img.png' });
      expect(step.Output).toEqual({ Caption: 'a cat on a mat' });
      expect(text).not.toContain(SITE);
    });

    it('audio captioning: the media link and each caption', () => {
      const { step, text } = one({
        _t: 'AudioCaptioningStep',
        Name: '0',
        Input: { MediaUrl: 'https://u/a.mp3', PrepareForModeration: true },
        Output: {
          Results: { 'a.mp3': { Caption: 'calm piano', Text: SITE, FinishReason: 'stop' } },
          HasAudio: true,
        },
      });
      expect(step.Input).toEqual({ MediaUrl: 'https://u/a.mp3' });
      expect(step.Output).toEqual({ Results: { 'a.mp3': { Caption: 'calm piano' } } });
      expect(text).not.toContain(SITE);
    });

    const ZW = '\u200B';
    // Built at run time so secret scanners do not read the fixtures as real keys.
    const fake = (prefix: string, body = 'WITHHELD0123456789abcdefghijklmn') => prefix + body;
    // One input per masking rule, each holding WITHHELD; and controls that must stay as written.
    const USER_GRAPH = {
      '3': {
        class_type: 'ControlNetApply',
        inputs: { text: 'my words', threshold: 0.4, label: 'mine', api_key: 'USER-KEY' },
      },
      '4': {
        class_type: 'LoadImage',
        inputs: {
          image: 'urn:air:other:other:orchestrator:blob@WITHHELD-BLOB',
          url: 'https://image.example/WITHHELD-URL.png',
          inline: 'data:image/png;base64,WITHHELD-DATA',
          blob: 'blob:WITHHELD-OBJECT-URL',
          www: 'www.WITHHELD-WWW',
          relative: '//localhost/WITHHELD-RELATIVE',
          spaced: 'https : // cdn.example/WITHHELD-SPACED.png',
          invisible: `https:${ZW}/${ZW}/localhost/WITHHELD-INVISIBLE`,
          invisibleMid: `see https:${ZW}//localhost/WITHHELD-ZW ok`,
          text: '  see HTTPS://Image.Example/WITHHELD-MID.png ok',
          ckpt_name: 'urn:air:sdxl:checkpoint:civitai:1@2',
        },
      },
      '5': {
        class_type: 'StringConcat',
        inputs: { parts: ['https://', 'Image.Example/WITHHELD-SPLIT.png'] },
      },
      '6': {
        class_type: 'HttpRequest',
        inputs: {
          header: 'Authorization: BEARER WITHHELD0123456789abcdef',
          basic: 'Basic V0lUSEhFTEQ6V0lUSEhFTEQ=',
          jwt: 'eyJWITHHELD.eyJWITHHELD.sig',
          openai: 'sk-WITHHELD0123456789abcdef',
          civitai: '0123456789abcdef0123456789abcdef',
          github: fake('gh' + 'p_'),
          githubPat: fake('github' + '_pat_'),
          aws: fake('AK' + 'IA', 'WITHHELD23456789'),
          slack: fake('xo' + 'xb-'),
          google: fake('AI' + 'za'),
          replicate: fake('r8' + '_'),
        },
      },
      // Keys can carry a link or a key too: such an entry is left out whole.
      '7': {
        class_type: 'Note',
        inputs: {
          'https://cdn.example/WITHHELD-KEY.png': 1,
          'sk-WITHHELD0123456789abcdefKEY': 2,
          [`api_${ZW}key`]: 'WITHHELD-SPLIT-KEY-NAME',
          Authorization: 'WITHHELD-AUTH',
          'x-api-key': 'WITHHELD-X-API',
          access_key_id: 'WITHHELD-ACCESS',
          'https%3A%2F%2Fcdn.example%2FWITHHELD-PCT-KEY': 4,
          kept: 3,
        },
      },
      '8': {
        class_type: 'CLIPTextEncode',
        inputs: {
          text: 'masterpiece, basic shading, bearer of light, sk-ip the sky',
          hash: 'a'.repeat(64),
          path: 'loras/my_style.safetensors',
          percent: 'weight 50% &amp; up, &copy; mine',
        },
      },
      // An inline image with no prefix, and an inline file behind a broken prefix.
      '9': {
        class_type: 'LoadImageBase64',
        inputs: { image: 'WITHHELD' + 'A'.repeat(300) + '==', broken: 'data :image/png;WITHHELD' },
      },
      // A link or a key written encoded is decoded before it is checked.
      '10': {
        class_type: 'Note',
        inputs: {
          percent: 'https%3A%2F%2Fcdn.example%2FWITHHELD-PCT.png',
          twice: 'https%253A%252F%252Fcdn.example%252FWITHHELD-PCT2.png',
          entity: 'https&#58;&#x2F;&sol;cdn&period;example&#47;WITHHELD-ENT.png',
          pctSk: fake('sk%2D'),
        },
      },
    };
    const USER_GRAPH_WRITTEN = {
      '3': {
        class_type: 'ControlNetApply',
        inputs: { text: 'my words', threshold: 0.4, label: 'mine' },
      },
      // A link or stored-file id could point at media our checks withheld: never written.
      '4': {
        class_type: 'LoadImage',
        inputs: {
          image: GRAPH_MEDIA_REMOVED,
          url: GRAPH_MEDIA_REMOVED,
          inline: GRAPH_MEDIA_REMOVED,
          blob: GRAPH_MEDIA_REMOVED,
          www: GRAPH_MEDIA_REMOVED,
          relative: GRAPH_MEDIA_REMOVED,
          spaced: GRAPH_MEDIA_REMOVED,
          invisible: GRAPH_MEDIA_REMOVED,
          invisibleMid: `see ${GRAPH_MEDIA_REMOVED} ok`,
          text: `  see ${GRAPH_MEDIA_REMOVED} ok`,
          ckpt_name: 'urn:air:sdxl:checkpoint:civitai:1@2',
        },
      },
      '5': {
        class_type: 'StringConcat',
        inputs: { parts: [GRAPH_MEDIA_REMOVED, GRAPH_MEDIA_REMOVED] },
      },
      '6': {
        class_type: 'HttpRequest',
        inputs: {
          header: `Authorization: ${GRAPH_CREDENTIAL_REMOVED}`,
          basic: GRAPH_CREDENTIAL_REMOVED,
          jwt: GRAPH_CREDENTIAL_REMOVED,
          openai: GRAPH_CREDENTIAL_REMOVED,
          civitai: GRAPH_CREDENTIAL_REMOVED,
          github: GRAPH_CREDENTIAL_REMOVED,
          githubPat: GRAPH_CREDENTIAL_REMOVED,
          aws: GRAPH_CREDENTIAL_REMOVED,
          slack: GRAPH_CREDENTIAL_REMOVED,
          google: GRAPH_CREDENTIAL_REMOVED,
          replicate: GRAPH_CREDENTIAL_REMOVED,
        },
      },
      '7': { class_type: 'Note', inputs: { kept: 3 } },
      '8': USER_GRAPH['8'],
      '9': {
        class_type: 'LoadImageBase64',
        inputs: { image: GRAPH_MEDIA_REMOVED, broken: GRAPH_MEDIA_REMOVED },
      },
      '10': {
        class_type: 'Note',
        inputs: {
          percent: GRAPH_MEDIA_REMOVED,
          twice: GRAPH_MEDIA_REMOVED,
          entity: GRAPH_MEDIA_REMOVED,
          pctSk: GRAPH_CREDENTIAL_REMOVED,
        },
      },
    };
    // A Comfy Cloud submit: the graph is the one the user built; the rest of the input is the host's.
    const userComfy = {
      _t: 'customComfy',
      Name: '$0',
      Input: {
        Resources: [
          'urn:air:sdxl:checkpoint:civitai:1@2',
          'urn:air:other:other:orchestrator:blob@WITHHELD-RES',
          'urn:air:flux1:lora:huggingface:org/repo',
        ],
        Workflow: JSON.stringify(USER_GRAPH),
        SessionOwnerApiToken: 'HOST-SECRET',
        ComfyImage: 'HOST-IMAGE',
        Trace: 'binary',
        SessionId: 'HOST-SESSION',
        MinimumDurationSeconds: 5,
      },
      Output: {
        Blobs: [{ _id: 'b', Url: 'https://blob/out.png', Width: 1, JobId: 'j' }],
        TraceUrl: 'https://trace/HOST',
      },
    };

    it("custom workflow step the user submitted: their graph and models, never the host's fields", () => {
      const doc = {
        _id: '777-5',
        Tags: ['civitai-comfy-nodes', 'civitai-comfy-nodes:session:s'],
        Callbacks: [{ Url: 'https://internal/HOST-HOOK' }],
        Steps: [userComfy],
      };
      expect(isUserGeneration(doc)).toBe(true);
      const out = reduceWorkflow(doc) as Record<string, any>;
      const step = out.Steps[0];
      expect(step.Input).toEqual({
        Resources: [
          'urn:air:sdxl:checkpoint:civitai:1@2',
          GRAPH_MEDIA_REMOVED,
          'urn:air:flux1:lora:huggingface:org/repo',
        ],
        // Node inputs are kept even where the settings deny list would cut them; a credential is not.
        Workflow: JSON.stringify(USER_GRAPH_WRITTEN),
      });
      expect(step.Output).toEqual({ Blobs: [{ _id: 'b', Url: 'https://blob/out.png', Width: 1 }] });
      expect(JSON.stringify(out)).not.toMatch(/HOST|USER-KEY|WITHHELD/);
    });

    it('a graph held as a document is reduced the same way; one that is not JSON is left out', () => {
      const withGraph = (Workflow: unknown) => {
        const doc = {
          _id: '777-13',
          Steps: [{ ...userComfy, Input: { ...userComfy.Input, Workflow } }],
        };
        return (reduceWorkflow(doc) as Record<string, any>).Steps[0].Input;
      };
      expect(withGraph(USER_GRAPH).Workflow).toEqual(USER_GRAPH_WRITTEN);
      expect(withGraph('{"3": https://image.example/WITHHELD-BROKEN')).not.toHaveProperty(
        'Workflow'
      );
      expect(withGraph('"https://image.example/WITHHELD-SCALAR"')).not.toHaveProperty('Workflow');
    });

    // One graph value through a user's customComfy step, as written.
    const graphValue = (value: unknown, key = 'v') => {
      const graph = { '1': { class_type: 'Note', inputs: { [key]: value, kept: 1 } } };
      const doc = {
        _id: '777-17',
        Steps: [{ ...userComfy, Input: { ...userComfy.Input, Workflow: JSON.stringify(graph) } }],
      };
      const step = (reduceWorkflow(doc) as Record<string, any>).Steps[0];
      return JSON.parse(step.Input.Workflow)['1'].inputs;
    };

    it('a graph value that cannot be checked with confidence is not written', () => {
      const wrapped = Array.from({ length: 5 }, () => 'QUJD'.repeat(19)).join('\r\n');
      const cases: Record<string, string> = {
        wrappedBase64: wrapped,
        base64url: 'WITHHELD' + 'a-_B'.repeat(60),
        backslash: 'https:\\\\localhost\\WITHHELD-BS.png',
        bareBackslash: 'cdn.example.com\\WITHHELD-BARE-BS.png',
        bidi: 'https:\u202e//\u2066localhost/WITHHELD-BIDI',
        bidiIsolate: 'https:/\u2066/localhost/WITHHELD-ISOLATE',
        graphemeJoiner: 'https:/\u034f/localhost/WITHHELD-CGJ',
        badPercent: 'see %3A%2F%2F%C0 WITHHELD-BAD-PCT',
        percentU: 'https%u003a//localhost/WITHHELD-PCT-U',
        fourLayers: 'https%25252525253A%25252525252F%25252525252Flocalhost%25252525252FWITHHELD',
        tooLong: 'WITHHELD ' + 'word '.repeat(GRAPH_VALUE_MAX / 5),
      };
      for (const [name, value] of Object.entries(cases))
        expect([name, graphValue(value).v]).toEqual([name, GRAPH_MEDIA_REMOVED]);
      // Controls: ordinary text with percent signs, line breaks and long words stays as written.
      const prose = `weight 50% and 100%\nline two\n${'pneumono'.repeat(20)} end`;
      expect(graphValue(prose).v).toBe(prose);
      expect(
        graphValue('a'.repeat(GRAPH_VALUE_MAX - 1).replace(/a{10}/g, 'aaaaaaaaa ')).v
      ).not.toBe(GRAPH_MEDIA_REMOVED);
      const b64 = 'QUJD'.repeat(60);
      expect(graphValue(`see ${b64}== ok`).v).toBe(`see ${GRAPH_MEDIA_REMOVED} ok`);
      expect(graphValue(`see ${'a-_B'.repeat(60)} ok`).v).toBe(`see ${GRAPH_MEDIA_REMOVED} ok`);
      // A key over the limit is left out whole, like any key that cannot be checked.
      expect(graphValue(1, 'k '.repeat(GRAPH_VALUE_MAX / 2 + 1))).toEqual({ kept: 1 });
    });

    it('a link or key hidden by encoded breaks, odd dots, fillers or JS escapes is not written', () => {
      const wrappedBy = (br: string) => Array.from({ length: 5 }, () => 'QUJD'.repeat(19)).join(br);
      const media: Record<string, string> = {
        wrappedPercentBreaks: wrappedBy('%0D%0A'),
        wrappedEntityBreaks: wrappedBy('&#13;&#10;'),
        wrappedLineSeparator: wrappedBy('\u2028'),
        wrappedParagraphSeparator: wrappedBy('\u2029'),
        // Split by an encoded zero-width space: each decoded layer is stripped before it is checked.
        zeroWidthPercentSplit: wrappedBy('%E2%80%8B'),
        zeroWidthEntitySplit: wrappedBy('&#8203;'),
        wrappedNextLine: wrappedBy('\u0085'),
        fullWidthDot: 'cdn\uff0eexample/WITHHELD-FW.png',
        ideographicDot: 'cdn\u3002example/WITHHELD-IDEO.png',
        halfWidthDot: 'cdn\uff61example/WITHHELD-HW.png',
        fullWidthWww: 'www\uff0eWITHHELD-WWW',
        arabicLetterMark: 'https:/\u061c/localhost/WITHHELD-ALM',
        hangulFiller: 'https:/\u3164/localhost/WITHHELD-HF',
        hangulChoseongFiller: 'https:/\u115f/localhost/WITHHELD-HCF',
        hangulJungseongFiller: 'https:/\u1160/localhost/WITHHELD-HJF',
        halfWidthHangulFiller: 'https:/\uffa0/localhost/WITHHELD-HWF',
        variationSelector: 'https:/\ufe0f/localhost/WITHHELD-VS',
        variationSelectorSupplement: 'https:/\u{e0100}/localhost/WITHHELD-VSS',
        tag: 'https:/\u{e0020}/localhost/WITHHELD-TAG',
        jsEscape: 'https\\u003a\\u002f\\u002flocalhost\\u002fWITHHELD-JS',
        jsBracedEscape: 'https\\u{3a}//localhost/WITHHELD-JSB',
        // Three layers is the most that is decoded; a fourth cannot be checked.
        fourLayerKey: fake('sk%2525252D'),
      };
      for (const [name, value] of Object.entries(media))
        expect([name, graphValue(value).v]).toEqual([name, GRAPH_MEDIA_REMOVED]);
      const credentials: Record<string, string> = {
        jsEscapedKey: fake('sk\\u002d'),
        threeLayerKey: fake('sk%25252D'),
        // The digit lookahead reaches 64 characters past the prefix.
        digitAtLookaheadEdge: fake('sk-', 'a'.repeat(64) + '1WITHHELD'),
      };
      for (const [name, value] of Object.entries(credentials))
        expect([name, graphValue(value).v]).toEqual([name, GRAPH_CREDENTIAL_REMOVED]);
      // The same forms in a key leave the whole entry out.
      for (const [name, key] of Object.entries({ ...media, ...credentials }))
        expect([name, graphValue(1, key)]).toEqual([name, { kept: 1 }]);
      // A link straight after punctuation is masked with the word it is glued to.
      expect(graphValue('see foo,https://x/WITHHELD ok').v).toBe(`see ${GRAPH_MEDIA_REMOVED} ok`);
      // Controls: prose with a line separator, a JS escape of a plain letter, and a full-width dot
      // with no path after it stay as written.
      const prose = 'line one\u2028line two, \\u0041 grade, end\uff0e';
      expect(graphValue(prose).v).toBe(prose);
      // Selectors and joiners are taken out only for the check: emoji are written as typed.
      const emoji = 'love \u2764\ufe0f family \u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
      expect(graphValue(emoji).v).toBe(emoji);
    });

    // A regression guard, not a benchmark: the patterns must stay linear on long values.
    it.each([
      ['no separators', 'a,'],
      ['hyphen run', 'a-'],
      ['dotted run', 'a.'],
      ['prefix run', 'sk-'],
      ['colon run', 'a:'],
      ['percent run', '%41'],
      ['base64url-like', 'Ab9_-'],
    ])('a %s value at the size limit is checked in under 100 ms', (_name, unit) => {
      const value = unit.repeat(Math.floor(GRAPH_VALUE_MAX / unit.length));
      const started = performance.now();
      graphValue(value);
      expect(performance.now() - started).toBeLessThan(100);
    });

    it('a site comfy graph held as a list is left out; one under the params tree is masked', () => {
      const site = (Input: Record<string, unknown>, Metadata?: Record<string, unknown>) => {
        const doc = {
          _id: '777-18',
          ...(Metadata ? { Metadata } : {}),
          Steps: [{ _t: 'comfy', Name: '0', Input }],
        };
        return reduceWorkflow(doc) as Record<string, any>;
      };
      const listed = site({ quantity: 1, comfyWorkflow: ['https://image.example/WITHHELD-LIST'] });
      expect(listed.Steps[0].Input).toEqual({ quantity: 1 });
      const graph = { '1': { inputs: { image: 'https://image.example/WITHHELD-PARAMS.png' } } };
      const params = site({ quantity: 1 }, { params: { prompt: 'mine', comfyWorkflow: graph } });
      expect(params.Metadata.params).toEqual({
        prompt: 'mine',
        comfyWorkflow: { '1': { inputs: { image: GRAPH_MEDIA_REMOVED } } },
      });
    });

    it("a site comfy step's graph: kept as a tree is, with links, file ids and keys masked", () => {
      const graph = {
        '1': {
          class_type: 'LoadImage',
          inputs: { image: 'https://image.example/WITHHELD-SITE.png' },
        },
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'my words', threshold: 0.4 } },
      };
      const written = (comfyWorkflow: unknown) => {
        const doc = {
          _id: '777-16',
          Steps: [{ _t: 'comfy', Name: '0', Input: { quantity: 1, comfyWorkflow } }],
        };
        return (reduceWorkflow(doc) as Record<string, any>).Steps[0].Input;
      };
      const expected = {
        '1': { class_type: 'LoadImage', inputs: { image: GRAPH_MEDIA_REMOVED } },
        // The settings deny list still applies to the site's graph.
        '2': { class_type: 'CLIPTextEncode', inputs: { text: 'my words' } },
      };
      expect(written(graph)).toEqual({ quantity: 1, comfyWorkflow: expected });
      expect(written(JSON.stringify(graph))).toEqual({
        quantity: 1,
        comfyWorkflow: JSON.stringify(expected),
      });
      expect(written('https://image.example/WITHHELD-NOT-JSON')).toEqual({ quantity: 1 });
    });

    it('a custom workflow step the site ran without showing writes neither its graph nor its result', () => {
      const doc = {
        _id: '777-14',
        Steps: [{ ...userComfy, Metadata: { suppressOutput: true } }],
      };
      const step = (reduceWorkflow(doc) as Record<string, any>).Steps[0];
      expect(step).not.toHaveProperty('Input');
      expect(step).not.toHaveProperty('Output');
    });

    it("custom workflow step tagged as an App's: models and files only, never the author's graph", () => {
      const doc = { _id: '777-9', Tags: ['gen', 'app-block:42'], Steps: [userComfy] };
      const out = reduceWorkflow(doc) as Record<string, any>;
      expect(out.Steps[0].Input).toEqual({
        Resources: [
          'urn:air:sdxl:checkpoint:civitai:1@2',
          GRAPH_MEDIA_REMOVED,
          'urn:air:flux1:lora:huggingface:org/repo',
        ],
      });
      expect(JSON.stringify(out)).not.toMatch(/my words|HOST|WITHHELD/);
    });

    it('a run tagged as an App Block run writes no chat reply, even with no other marker', () => {
      const chat = {
        _t: 'chatCompletion',
        Name: '0',
        Output: { Choices: [{ Message: { Content: AUTHOR } }] },
      };
      const tagged = reduceWorkflow({ _id: '777-11', Tags: ['app-block:42'], Steps: [chat] });
      expect(JSON.stringify(tagged)).not.toContain(AUTHOR);
      const lower = reduceWorkflow({ _id: '777-15', tags: ['APP-BLOCK:42'], Steps: [chat] });
      expect(JSON.stringify(lower)).not.toContain(AUTHOR);
      // Control: the same run without the tag is the user's own chat, and its reply is written.
      const own = reduceWorkflow({ _id: '777-12', Tags: ['gen'], Steps: [chat] });
      expect(JSON.stringify(own)).toContain(AUTHOR);
    });

    // Pins CHAINED_GENERATION_STEP.
    it.each(['chatCompletion', 'promptEnhancement', 'mediaCaptioning', 'customComfy'])(
      'a generation step next to a %s step keeps its outputs but not its input',
      (sibling) => {
        const doc = {
          _id: '777-6',
          Metadata: { params: { prompt: 'my song idea' } },
          Steps: [
            {
              _t: 'imageGen',
              Name: '0',
              Input: { Prompt: `${SITE} album cover for: my song idea`, Seed: 3 },
              Output: { Images: [{ _id: 'i', Url: 'https://blob/cover.png' }] },
            },
            { _t: sibling, Name: '1', Input: { Messages: [{ Content: SITE }] } },
          ],
        };
        expect(isUserGeneration(doc)).toBe(true);
        const out = reduceWorkflow(doc) as Record<string, any>;
        expect(out.Steps[0]).not.toHaveProperty('Input');
        expect(out.Steps[0].Output.Images).toEqual([{ _id: 'i', Url: 'https://blob/cover.png' }]);
        expect(out.Metadata.params).toEqual({ prompt: 'my song idea' });
        expect(JSON.stringify(out)).not.toContain(SITE);
      }
    );

    it('generation steps chained only to each other keep their whole input', () => {
      const out = reduceWorkflow({
        Steps: [
          { _t: 'videoGen', Name: '0', Input: { Prompt: 'a wave', Seed: 1 } },
          { _t: 'videoInterpolation', Name: '1', Input: { InterpolationFactor: 2 } },
        ],
      }) as Record<string, any>;
      expect(out.Steps[0].Input).toEqual({ Prompt: 'a wave', Seed: 1 });
      expect(out.Steps[1].Input).toEqual({ InterpolationFactor: 2 });
    });

    it('chat: a reply the user was never shown (suppressOutput) is left out', () => {
      for (const meta of [
        { Metadata: { suppressOutput: true } },
        { metadata: { suppressOutput: true } },
      ]) {
        const { step, text } = one({
          _t: 'chatCompletion',
          Name: '0',
          ...meta,
          Output: { Choices: [{ Message: { Content: `${SITE} lyrics` } }] },
        });
        expect(step).not.toHaveProperty('Output');
        expect(text).not.toContain(SITE);
      }
      const { step } = one({
        _t: 'promptEnhancement',
        Name: '0',
        Metadata: { suppressOutput: true },
        Output: { EnhancedPrompt: SITE },
      });
      expect(step).not.toHaveProperty('Output');
    });

    it('App Block run: a custom workflow step keeps its models, a hidden one writes no result', () => {
      const comfy = (Name: string) => ({
        _t: 'customComfy',
        Name,
        Input: {
          Resources: [
            'urn:air:sdxl:checkpoint:civitai:1@2',
            'urn:air:other:other:orchestrator:blob@WITHHELD-RES',
            'urn:air:flux1:lora:huggingface:org/repo',
          ],
          Workflow: { '3': { inputs: { text: AUTHOR } } },
        },
        Output: { Blobs: [{ _id: Name, Url: `https://blob/${Name}.png` }] },
      });
      const doc = {
        _id: '777-10',
        Metadata: {
          params: { prompt: 'my idea' },
          blockWorkflowSteps: [{ name: 'graph' }, { name: 'quiet', suppressOutput: true }],
        },
        Steps: [comfy('graph'), comfy('quiet')],
      };
      expect(isUserGeneration(doc)).toBe(true);
      const out = reduceWorkflow(doc) as Record<string, any>;
      expect(out.Steps[0].Input).toEqual({
        Resources: [
          'urn:air:sdxl:checkpoint:civitai:1@2',
          GRAPH_MEDIA_REMOVED,
          'urn:air:flux1:lora:huggingface:org/repo',
        ],
      });
      expect(out.Steps[0].Output).toEqual({
        Blobs: [{ _id: 'graph', Url: 'https://blob/graph.png' }],
      });
      expect(out.Steps[1]).not.toHaveProperty('Input');
      expect(out.Steps[1]).not.toHaveProperty('Output');
      expect(JSON.stringify(out)).not.toContain(AUTHOR);
    });

    it('single-step App Block run: no chat reply, with no workflow record', () => {
      const doc = {
        _id: '777-8',
        Metadata: { params: { prompt: 'my idea' } },
        Steps: [
          {
            _t: 'chatCompletion',
            Name: BLOCK_STEP_NAME,
            Output: { Choices: [{ Message: { Content: AUTHOR } }] },
          },
        ],
      };
      expect(isUserGeneration(doc)).toBe(true);
      const out = reduceWorkflow(doc) as Record<string, any>;
      expect(out.Steps[0]).not.toHaveProperty('Output');
      expect(JSON.stringify(out)).not.toContain(AUTHOR);
    });

    it('App Block run: no chat reply, and no result from a step it recorded as hidden', () => {
      const doc = {
        _id: '777-7',
        Metadata: {
          params: { prompt: 'my idea' },
          blockWorkflowSteps: [
            { name: 'shown' },
            { name: 'hidden', suppressOutput: true },
            { name: 'loop', suppressOutput: true },
            { name: 'pic', suppressOutput: true },
          ],
        },
        Steps: [
          // Suppression is recorded only on the workflow, never on the step.
          {
            _t: 'chatCompletion',
            Name: 'hidden',
            Output: { Choices: [{ Message: { Content: AUTHOR } }] },
          },
          {
            _t: 'chatCompletion',
            Name: 'shown',
            Output: { Choices: [{ Message: { Content: AUTHOR } }] },
          },
          { _t: 'promptEnhancement', Name: 'loop.0', Output: { EnhancedPrompt: AUTHOR } },
          { _t: 'mediaCaptioning', Name: 'shown', Output: { Caption: 'a cat' } },
          {
            _t: 'imageGen',
            Name: 'img',
            Input: { Prompt: `${AUTHOR} my idea` },
            Output: { Images: [{ _id: 'i', Url: 'https://blob/out.png' }] },
          },
          // A hidden generation step still lists the user's own files.
          {
            _t: 'imageGen',
            Name: 'pic',
            Input: { Prompt: `${AUTHOR} my idea` },
            Output: { Images: [{ _id: 'p', Url: 'https://blob/pic.png' }] },
          },
        ],
      };
      expect(isUserGeneration(doc)).toBe(true);
      const out = reduceWorkflow(doc) as Record<string, any>;
      expect(out.Steps[5]).not.toHaveProperty('Input');
      expect(out.Steps[5].Output.Images).toEqual([{ _id: 'p', Url: 'https://blob/pic.png' }]);
      expect(out.Steps.slice(0, 3).map((s: object) => 'Output' in s)).toEqual([
        false,
        false,
        false,
      ]);
      expect(out.Steps[3].Output).toEqual({ Caption: 'a cat' });
      expect(out.Steps[4]).not.toHaveProperty('Input');
      expect(out.Steps[4].Output.Images).toEqual([{ _id: 'i', Url: 'https://blob/out.png' }]);
      expect(out.Metadata).not.toHaveProperty('blockWorkflowSteps');
      expect(JSON.stringify(out)).not.toContain(AUTHOR);
    });

    it("App Block run: a shown enhancement or captioning step writes its result, never the author's input", () => {
      const doc = {
        _id: '777-10',
        Metadata: {
          params: { prompt: 'my idea' },
          blockWorkflowSteps: [{ name: 'enhance' }, { name: 'caption' }, { name: 'audio' }],
        },
        Steps: [
          {
            _t: 'promptEnhancement',
            Name: 'enhance',
            Input: { Ecosystem: 'sdxl', Prompt: `${AUTHOR} my idea`, NegativePrompt: AUTHOR },
            Output: { EnhancedPrompt: 'a better idea' },
          },
          {
            _t: 'mediaCaptioning',
            Name: 'caption',
            Input: { MediaUrl: `https://blob/${AUTHOR}.png` },
            Output: { Caption: 'a cat' },
          },
          {
            _t: 'audioCaptioning',
            Name: 'audio',
            Input: { MediaUrl: `https://blob/${AUTHOR}.mp3` },
            Output: { Results: { a: { Caption: 'a song' } } },
          },
        ],
      };
      const out = reduceWorkflow(doc) as Record<string, any>;
      expect(out.Steps.map((s: object) => 'Input' in s)).toEqual([false, false, false]);
      expect(out.Steps[0].Output).toEqual({ EnhancedPrompt: 'a better idea' });
      expect(out.Steps[1].Output).toEqual({ Caption: 'a cat' });
      expect(out.Steps[2].Output).toEqual({ Results: { a: { Caption: 'a song' } } });
      expect(JSON.stringify(out)).not.toContain(AUTHOR);
    });

    it('App Block run with a record the site cannot read: no result from any language-model step', () => {
      for (const record of [[], [{ name: 'shown' }, 'junk'], [{ name: '' }]]) {
        const doc = {
          _id: '777-9',
          Metadata: { params: { prompt: 'my idea' }, blockWorkflowSteps: record },
          Steps: [
            { _t: 'promptEnhancement', Name: 'shown', Output: { EnhancedPrompt: AUTHOR } },
            {
              _t: 'imageGen',
              Name: 'img',
              Output: { Images: [{ _id: 'i', Url: 'https://blob/out.png' }] },
            },
          ],
        };
        const out = reduceWorkflow(doc) as Record<string, any>;
        expect(out.Steps[0], JSON.stringify(record)).not.toHaveProperty('Output');
        expect(out.Steps[1].Output.Images).toEqual([{ _id: 'i', Url: 'https://blob/out.png' }]);
        expect(JSON.stringify(out)).not.toContain(AUTHOR);
      }
    });

    it('matches step types case-blind, with or without the Step suffix', () => {
      for (const t of ['CHATCOMPLETION', 'ChatCompletionStep', 'customcomfystep', 'ImageGenStep'])
        expect(isUserGeneration({ Steps: [{ _t: t, Name: '0' }] }), t).toBe(true);
    });
  });

  it("inside the user's settings, still drops credential and check-shaped keys", () => {
    // One key per term, so dropping any term from the deny lists turns this red.
    const denied = {
      ApiKey: 'k',
      SafetyScore: 0.2,
      Messages: [{ Content: 'x' }],
      XGuardResult: { A: 1 },
      Clavata: 'c',
      PHash: 'p',
      Scores: [1],
      Threshold: 0.3,
      Flagged: true,
      BlockedReason: 'policy',
      Reason: 'r',
      MatchedTerms: ['t'],
      MatchedRegex: 'x',
      Policy: 'p',
      Rating: 'r',
      Category: 'c',
      Verdict: 'v',
      AuditNote: 'a',
      ModerationResult: 'm',
      ClassifierOut: 'c',
      OnCallback: 'https://x/cb',
      TraceId: 't',
      BlobKey: 'b',
      Labels: ['l'],
      ScanResult: 's',
      SafetyLevel: 1,
      WasBlocked: true,
      ResponseFormat: 'json',
      ChatTemplate: 't',
      User: 'u',
    };
    for (const [k, v] of Object.entries(denied)) {
      const doc = storedDoc();
      doc.Steps[0].Input = { ...doc.Steps[0].Input, Nested: { [k]: v } } as never;
      const input = (reduceWorkflow(doc) as Record<string, any>).Steps[0].Input;
      // A blocked marker drops the whole object; either way the key is gone.
      expect(input.Nested ?? {}, k).toEqual({});
      expect(input.Prompt).toBe('a cat');
    }
  });

  it('refuses a user id that is not a positive integer', () => {
    expect(() => workflowRange(0)).toThrow();
    expect(() => workflowRange(-1)).toThrow();
  });
});
