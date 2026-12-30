import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PromptModule from '~/server/services/text-scan/prompt';
import type * as ModeModule from '~/server/services/text-scan/mode';
import type * as SystemCacheModule from '~/server/services/system-cache';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

vi.mock('~/server/services/text-scan/profiles/index', () => ({}));
vi.mock('~/server/services/text-scan/mode', async (importOriginal) => ({
  ...(await importOriginal<typeof ModeModule>()),
  getTextScanMode: vi.fn(async () => 'active'),
  getTextScanWebSearchMode: vi.fn(async () => 'off'),
  getTextScanCsamMode: vi.fn(async () => 'review'),
}));
vi.mock('~/server/services/text-scan/prompt', async (importOriginal) => ({
  ...(await importOriginal<typeof PromptModule>()),
  getActiveTextScanPrompts: vi.fn(async () => ({
    base: { id: 1, key: 'base', content: 'BASE PROMPT' },
    'label:nsfw': { id: 78, key: 'label:nsfw', content: 'NSFW DEF' },
    'label:csam': { id: 44, key: 'label:csam', content: 'CSAM DEF' },
  })),
  getTextScanConfig: vi.fn(async () => ({
    model: 'civitai/qwen3.8',
    maxInputChars: 200000,
    maxSegments: 10,
    thinking: false,
  })),
}));
vi.mock('~/server/services/access-token.service', () => ({
  getResourceIdsWithActiveAccessTokens: vi.fn(async () => new Set()),
}));
vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof SystemCacheModule>()),
  getCategoryTags: vi.fn(),
}));

await import('~/server/services/text-scan/profiles/article.profile');
const { scanEntity } = await import('~/server/services/text-scan/submit');
const { handleTextCategoryCallback, submitTextCategoryScan } = await import(
  '~/server/services/text-scan/category'
);
const { handleTextScanCallback } = await import('~/server/services/text-scan/callback');
const { textScanTextHash, getActiveTextScanPrompts } = await import(
  '~/server/services/text-scan/prompt'
);
const { getTextScanProfile, registerTextScanProfile } = await import(
  '~/server/services/text-scan/profiles'
);
const { getTextScanWebSearchMode } = await import('~/server/services/text-scan/mode');
const { getCategoryTags } = await import('~/server/services/system-cache');
const { submitWorkflow, getWorkflow } = await import('@civitai/orchestration-client');

const ARTICLE = {
  id: 5,
  userId: 9,
  title: 'How I train a LoRA',
  content: '<p>Step one: gather images.</p>',
  userNsfwLevel: 1,
  status: 'Published',
  scheduledAt: null,
};
const CATEGORIES = [
  { id: 11, name: 'guide', adminOnly: false, priority: 1 },
  { id: 12, name: 'story', adminOnly: false, priority: 2 },
  { id: 13, name: 'announcement', adminOnly: true, priority: 3 },
];
const em = dbMock.dbWrite.entityModeration;
const submitted = () => vi.mocked(submitWorkflow).mock.calls.map(([call]) => call!.body!);
const categoryCalls = () => submitted().filter((b) => b.tags?.includes('text-category'));
const writes = () =>
  vi
    .mocked(dbMock.dbWrite.$executeRaw)
    .mock.calls.filter(([sql]) =>
      (sql as TemplateStringsArray).join('?').includes('systemCategoryId')
    );

const writeArgs = () => writes().map(([, tagId, articleId]) => [tagId, articleId]);

let textHash: string;
const redisStore = new Map<string, string>();

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(getCategoryTags).mockResolvedValue(CATEGORIES);
  dbMock.dbWrite.article.findMany.mockResolvedValue([ARTICLE] as any);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
  em.findUnique.mockResolvedValue(null);
  em.upsert.mockResolvedValue({} as any);
  em.updateMany.mockResolvedValue({ count: 1 });
  vi.mocked(submitWorkflow).mockResolvedValue({ data: { id: 'wf-1' } } as any);
  redisStore.clear();
  redisMock.redis.set.mockImplementation((async (key: string, value: string) => {
    redisStore.set(key, value);
    return 'OK';
  }) as never);
  redisMock.redis.get.mockImplementation(
    (async (key: string) => redisStore.get(key) ?? null) as never
  );
  textHash = textScanTextHash((await getTextScanProfile('Article')!.load([5])).get(5)!);
  void loggingMock;
});

describe('scanEntity: the article category call', () => {
  it('submits a category-only workflow offering the pickable categories', async () => {
    const result = await scanEntity({ entityType: 'Article', entityId: 5 });
    expect(result).toEqual({ status: 'submitted', workflowId: 'wf-1' });
    expect(categoryCalls()).toHaveLength(1);
    const [body] = categoryCalls();
    expect(body.tags).toEqual(['text-category', 'Article']);
    expect(body.metadata).toMatchObject({ entityId: 5, categories: ['guide', 'story'], textHash });
    const step = body.steps![0] as any;
    expect(step.input.responseFormat.jsonSchema.schema.properties).toEqual({
      category: { type: 'string', enum: ['guide', 'story'] },
    });
    expect(step.input.messages[0].content).not.toContain('announcement');
    expect(body.callbacks![0].url).toContain('pass=category');
    expect(body.callbacks![0].url).toContain('token=test-webhook-token');
  });

  it('tells the category call where the article had media, and leaves the scan text as it was', async () => {
    dbMock.dbWrite.article.findMany.mockResolvedValue([
      {
        ...ARTICLE,
        title: 'Macro',
        content:
          '<edge-media url="0b1c" type="image" filename="a.jpg"></edge-media><p>Shot on my phone.</p>' +
          '<edge-media url="2d3e" type="video"></edge-media>',
      },
    ] as any);
    const subject = (await getTextScanProfile('Article')!.load([5])).get(5)!;
    // The scan, its content hash and every hold compare read these fields: they must not move.
    expect(subject.fields).toEqual([
      { heading: 'Title', text: 'Macro' },
      { heading: 'Content', text: 'Shot on my phone.' },
    ]);

    await scanEntity({ entityType: 'Article', entityId: 5 });

    const [category] = categoryCalls();
    expect((category.steps![0] as any).input.messages[1].content).toMatch(
      /\[image\] Shot on my phone\. \[video\]/
    );
    const scanBodies = submitted().filter((b) => !b.tags?.includes('text-category'));
    expect(scanBodies.length).toBeGreaterThan(0);
    expect(JSON.stringify(scanBodies)).toContain('Shot on my phone.');
    expect(JSON.stringify(scanBodies)).not.toMatch(/\[(image|video)\]/);
  });

  const isCategoryBody = (arg: unknown) =>
    !!(arg as { body?: { tags?: string[] } }).body?.tags?.includes('text-category');
  it.each([
    [
      'the category list cannot be read',
      () => {
        vi.mocked(getCategoryTags).mockRejectedValue(new Error('redis down'));
      },
    ],
    [
      'the category submit throws',
      () => {
        vi.mocked(submitWorkflow).mockImplementation(async (arg) => {
          if (isCategoryBody(arg)) throw new Error('orchestrator down');
          return { data: { id: 'wf-1' } } as any;
        });
      },
    ],
    [
      'the category submit returns no workflow',
      () => {
        vi.mocked(submitWorkflow).mockImplementation(async (arg) =>
          isCategoryBody(arg)
            ? ({ error: 'bad request' } as any)
            : ({ data: { id: 'wf-1' } } as any)
        );
      },
    ],
  ])('when %s, the scan result and its record are as without it', async (_, fail) => {
    const baseline = await scanEntity({ entityType: 'Article', entityId: 5 });
    const record = () => [em.upsert.mock.calls, em.updateMany.mock.calls];
    const baselineRecord = JSON.stringify(record());
    vi.clearAllMocks();
    em.upsert.mockResolvedValue({} as any);
    em.updateMany.mockResolvedValue({ count: 1 });
    vi.mocked(submitWorkflow).mockResolvedValue({ data: { id: 'wf-1' } } as any);
    fail();
    expect(await scanEntity({ entityType: 'Article', entityId: 5 })).toEqual(baseline);
    expect(baseline).toEqual({ status: 'submitted', workflowId: 'wf-1' });
    expect(JSON.stringify(record())).toBe(baselineRecord);
  });

  it('tells the caller whether the call went out, since it never throws for a failure', async () => {
    const profile = getTextScanProfile('Article')!;
    const subject = (await profile.load([5])).get(5)!;
    const submit = (over: Partial<typeof subject> = {}) =>
      submitTextCategoryScan({
        entityType: 'Article',
        entityId: 5,
        subject: { ...subject, ...over },
        hook: profile.category!,
        model: 'm',
        maxInputChars: 4000,
        scanCallbackUrl: 'https://example.com/cb?token=t',
      });
    expect(await submit()).toBe('submitted');
    vi.mocked(submitWorkflow).mockResolvedValueOnce({ error: 'bad request' } as any);
    expect(await submit()).toBe('failed');
    expect(await submit({ fields: [], categoryFields: [] })).toBe('empty');
    vi.mocked(getCategoryTags).mockResolvedValueOnce([]);
    expect(await submit()).toBe('no-categories');
  });

  it('marks a re-ask in the workflow metadata, and never a live call', async () => {
    await scanEntity({ entityType: 'Article', entityId: 5 });
    const profile = getTextScanProfile('Article')!;
    await submitTextCategoryScan({
      entityType: 'Article',
      entityId: 5,
      subject: (await profile.load([5])).get(5)!,
      hook: profile.category!,
      model: 'm',
      maxInputChars: 4000,
      scanCallbackUrl: 'https://example.com/cb?token=t',
      keepOnNoAnswer: true,
    });
    const [live, reask] = categoryCalls();
    expect(live.metadata).not.toHaveProperty('keepOnNoAnswer');
    expect(reask.metadata).toMatchObject({ keepOnNoAnswer: true });
  });

  it('clears the category, and sends no call, when the text is now empty', async () => {
    dbMock.dbWrite.article.findMany.mockResolvedValue([
      { ...ARTICLE, title: '', content: '' },
    ] as any);
    expect(await scanEntity({ entityType: 'Article', entityId: 5 })).toEqual({
      status: 'skipped',
      reason: 'too-short',
    });
    expect(categoryCalls()).toHaveLength(0);
    expect(writeArgs()).toEqual([[null, 5]]);
  });

  it('is sent by the retry cron after a failed first submit', async () => {
    vi.mocked(submitWorkflow).mockResolvedValueOnce({ data: undefined, error: 'down' } as any);
    expect((await scanEntity({ entityType: 'Article', entityId: 5 })).status).not.toBe('submitted');
    expect(categoryCalls()).toHaveLength(0);
    await scanEntity({ entityType: 'Article', entityId: 5, fromRetry: true });
    expect(categoryCalls()).toHaveLength(1);
  });

  it('is not sent for a web-search-only pass', async () => {
    vi.mocked(getTextScanWebSearchMode).mockResolvedValue('active');
    vi.mocked(getActiveTextScanPrompts).mockResolvedValueOnce({
      ...(await getActiveTextScanPrompts()),
      'label:poi': { id: 90, key: 'label:poi', content: 'POI DEF' },
    } as any);
    registerTextScanProfile({
      ...getTextScanProfile('Article')!,
      entityType: 'Model',
      labels: ['poi'],
    });
    const result = await scanEntity({ entityType: 'Model', entityId: 5 });
    expect(submitted().map((b) => b.tags)).toEqual([
      ['text-scan', 'Model', 'active', 'web-search'],
    ]);
    expect(result.status).toBe('submitted');
    expect(categoryCalls()).toHaveLength(0);
  });

  it('is not sent when the scan skipped an unchanged text', async () => {
    await scanEntity({ entityType: 'Article', entityId: 5 });
    const hash = vi.mocked(em.upsert).mock.calls[0][0].create.contentHash;
    vi.mocked(submitWorkflow).mockClear();
    em.findUnique.mockResolvedValue({
      status: 'Succeeded',
      contentHash: hash,
      workflowId: 'wf-1',
      retryCount: 0,
      updatedAt: new Date(),
    } as any);
    expect(await scanEntity({ entityType: 'Article', entityId: 5 })).toEqual({
      status: 'skipped',
      reason: 'unchanged',
    });
    expect(submitted()).toHaveLength(0);
  });
});

describe('scanEntity: an edit that only changes the article media', () => {
  const WITH_MEDIA = {
    ...ARTICLE,
    content: `<edge-media url="0b1c" type="image"></edge-media>${ARTICLE.content}`,
  };
  const scanBodies = () => submitted().filter((b) => !b.tags?.includes('text-category'));
  // The first save scans and asks; the article then gains an image without any text change.
  async function saveThenAddImage(scan: 'Succeeded' | 'Pending' = 'Succeeded') {
    await scanEntity({ entityType: 'Article', entityId: 5 });
    const hash = vi.mocked(em.upsert).mock.calls[0][0].create.contentHash;
    const [first] = categoryCalls();
    vi.mocked(submitWorkflow).mockClear();
    em.findUnique.mockResolvedValue({
      status: scan,
      contentHash: hash,
      workflowId: 'wf-1',
      retryCount: 0,
      updatedAt: new Date(),
    } as any);
    dbMock.dbWrite.article.findMany.mockResolvedValue([WITH_MEDIA] as any);
    return { first, result: await scanEntity({ entityType: 'Article', entityId: 5 }) };
  }

  it('sends a category call for the marked text, and no scan', async () => {
    const { first, result } = await saveThenAddImage();
    expect(result).toEqual({ status: 'skipped', reason: 'unchanged' });
    expect(scanBodies()).toHaveLength(0);
    expect(categoryCalls()).toHaveLength(1);
    const [sent] = categoryCalls();
    expect((sent.steps![0] as any).input.messages[1].content).toMatch(/\[image\] Step one/);
    expect(sent.metadata!.textHash).not.toBe(first.metadata!.textHash);
    expect(sent.metadata).toMatchObject({ keepOnNoAnswer: true });
  });

  it('sends one while the scan is still in flight, and the new answer is written', async () => {
    const { first, result } = await saveThenAddImage('Pending');
    expect(result).toEqual({ status: 'skipped', reason: 'in-flight' });
    expect(scanBodies()).toHaveLength(0);
    const [sent] = categoryCalls();
    // The answer to the call sent before the edit is about the old text: not written.
    vi.mocked(getWorkflow).mockResolvedValue(
      categoryWorkflow('{"category":"story"}', { metadata: first.metadata })
    );
    await callback();
    expect(writeArgs()).toEqual([]);
    vi.mocked(getWorkflow).mockResolvedValue(
      categoryWorkflow('{"category":"guide"}', { metadata: sent.metadata })
    );
    await callback();
    expect(writeArgs()).toEqual([[11, 5]]);
  });

  it('sends nothing on the next unchanged save', async () => {
    await saveThenAddImage();
    vi.mocked(submitWorkflow).mockClear();
    await scanEntity({ entityType: 'Article', entityId: 5 });
    expect(submitted()).toHaveLength(0);
  });

  it('asks once for an article whose last call left no record', async () => {
    await saveThenAddImage();
    redisStore.clear();
    vi.mocked(submitWorkflow).mockClear();
    await scanEntity({ entityType: 'Article', entityId: 5 });
    expect(categoryCalls()).toHaveLength(1);
    expect(scanBodies()).toHaveLength(0);
  });

  it('records only a call that went out, so a failed one is asked again', async () => {
    vi.mocked(submitWorkflow).mockImplementation(async (arg) =>
      (arg as { body?: { tags?: string[] } }).body?.tags?.includes('text-category')
        ? ({ error: 'bad request' } as any)
        : ({ data: { id: 'wf-1' } } as any)
    );
    const { result } = await saveThenAddImage();
    expect(result).toEqual({ status: 'skipped', reason: 'unchanged' });
    expect([...redisStore.keys()].filter((k) => k.includes('category-sent'))).toEqual([]);
    vi.mocked(submitWorkflow).mockReset();
    vi.mocked(submitWorkflow).mockResolvedValue({ data: { id: 'wf-2' } } as any);
    await scanEntity({ entityType: 'Article', entityId: 5 });
    expect(categoryCalls()).toHaveLength(1);
    expect(scanBodies()).toHaveLength(0);
  });

  it('sends nothing when the record cannot be read', async () => {
    redisMock.redis.get.mockRejectedValue(new Error('redis down'));
    const { result } = await saveThenAddImage();
    expect(result).toEqual({ status: 'skipped', reason: 'unchanged' });
    expect(submitted()).toHaveLength(0);
    expect(
      vi
        .mocked(loggingMock.logToAxiom)
        .mock.calls.map(([arg]) => arg)
        .find((arg) => arg.message === 'category record unreadable; no re-ask')
    ).toMatchObject({ name: 'text-category', type: 'error', entityId: 5 });
  });
});

function categoryWorkflow(content: string, over: Record<string, unknown> = {}) {
  return {
    data: {
      id: 'wf-cat',
      tags: ['text-category', 'Article'],
      metadata: { entityType: 'Article', entityId: 5, textHash, categories: ['guide', 'story'] },
      steps: [{ $type: 'chatCompletion', output: { choices: [{ message: { content } }] } }],
      ...over,
    },
  } as any;
}
const callback = (status = 'succeeded') =>
  handleTextCategoryCallback({ workflowId: 'wf-cat', status });

describe('handleTextCategoryCallback', () => {
  it('writes the chosen category tag id', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(categoryWorkflow('{"category":"story"}'));
    await callback();
    expect(writeArgs()).toEqual([[12, 5]]);
    const sql = (writes()[0][0] as TemplateStringsArray).join('?');
    expect(sql).toMatch(/UPDATE "Article" SET "systemCategoryId" = \?\s+WHERE id = \?/);
    expect(sql).not.toContain('TagsOnArticle');
  });

  it('writes the answer for an article with media, whose call read the marked text', async () => {
    dbMock.dbWrite.article.findMany.mockResolvedValue([
      { ...ARTICLE, content: '<edge-media url="0b1c" type="image"></edge-media><p>A note.</p>' },
    ] as any);
    await scanEntity({ entityType: 'Article', entityId: 5 });
    const [sent] = categoryCalls();
    vi.mocked(getWorkflow).mockResolvedValue(
      categoryWorkflow('{"category":"guide"}', { metadata: sent.metadata })
    );
    await callback();
    expect(writeArgs()).toEqual([[11, 5]]);
  });

  it.each([
    ['malformed JSON', 'not json'],
    ['a name it was not offered', '{"category":"announcement"}'],
    ['no category', '{"nsfw":{"level":"none"}}'],
  ])('clears the category for %s', async (_, content) => {
    vi.mocked(getWorkflow).mockResolvedValue(categoryWorkflow(content));
    await callback();
    expect(writeArgs()).toEqual([[null, 5]]);
  });

  it('writes nothing when the text changed after submit', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(categoryWorkflow('{"category":"story"}'));
    dbMock.dbWrite.article.findMany.mockResolvedValue([{ ...ARTICLE, title: 'Edited' }] as any);
    await callback();
    expect(writes()).toHaveLength(0);
  });

  it('clears the category for a failed workflow', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(categoryWorkflow('{"category":"story"}'));
    await callback('failed');
    expect(writeArgs()).toEqual([[null, 5]]);
  });

  it.each([
    ['a failed workflow', 'failed', '{"category":"story"}'],
    ['unusable output', 'succeeded', 'not json'],
  ])('keeps the category for %s when the call was a re-ask', async (_, status, content) => {
    vi.mocked(getWorkflow).mockResolvedValue(
      categoryWorkflow(content, {
        metadata: {
          entityType: 'Article',
          entityId: 5,
          textHash,
          categories: ['guide', 'story'],
          keepOnNoAnswer: true,
        },
      })
    );
    await callback(status);
    expect(writeArgs()).toEqual([]);
  });

  const categoryLog = (message: string) =>
    vi
      .mocked(loggingMock.logToAxiom)
      .mock.calls.map(([arg]) => arg as Record<string, unknown>)
      .find((arg) => arg.name === 'text-category' && arg.message === message);

  it('logs what the orchestrator reported for a failed workflow, never the text', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(
      categoryWorkflow('', {
        status: 'failed',
        steps: [
          {
            $type: 'chatCompletion',
            status: 'failed',
            retries: 2,
            input: { messages: [{ role: 'user', content: 'SECRET ARTICLE TEXT' }] },
          },
        ],
      })
    );
    await callback('failed');
    const log = categoryLog('workflow failed; category cleared');
    expect(log?.payload).toMatchObject({
      workflowStatus: 'failed',
      stepStatus: 'failed',
      retries: 2,
    });
    expect(JSON.stringify(log)).not.toContain('SECRET ARTICLE TEXT');
  });

  it('logs only the length of an answer too long to be a category name', async () => {
    const prose = 'x'.repeat(41);
    vi.mocked(getWorkflow).mockResolvedValue(categoryWorkflow(JSON.stringify({ category: prose })));
    await callback();
    const log = categoryLog('unusable output; category cleared');
    expect(log?.payload).toMatchObject({ answer: '41 chars' });
    expect(JSON.stringify(log)).not.toContain(prose);
  });

  it('logs the finish reason and the off-list name for unusable output', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(
      categoryWorkflow('', {
        steps: [
          {
            $type: 'chatCompletion',
            output: {
              choices: [
                { message: { content: '{"category":"announcement"}' }, finishReason: 'stop' },
              ],
            },
          },
        ],
      })
    );
    await callback();
    expect(categoryLog('unusable output; category cleared')?.payload).toMatchObject({
      finishReason: 'stop',
      answer: 'announcement',
    });
  });

  it('a failing write resolves and never touches the scan record', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(categoryWorkflow('{"category":"story"}'));
    dbMock.dbWrite.$executeRaw.mockRejectedValue(new Error('column does not exist'));
    await expect(callback()).resolves.toBeUndefined();
    expect(em.upsert).not.toHaveBeenCalled();
    expect(em.updateMany).not.toHaveBeenCalled();
  });

  it('clears the category for an article that is no longer public', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(categoryWorkflow('{"category":"story"}'));
    dbMock.dbWrite.article.findMany.mockResolvedValue([{ ...ARTICLE, status: 'Draft' }] as any);
    await callback();
    expect(writeArgs()).toEqual([[null, 5]]);
  });

  it('clears the category when the chosen one became adminOnly after submit', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(categoryWorkflow('{"category":"story"}'));
    vi.mocked(getCategoryTags).mockResolvedValue(
      CATEGORIES.map((c) => (c.name === 'story' ? { ...c, adminOnly: true } : c))
    );
    await callback();
    expect(writeArgs()).toEqual([[null, 5]]);
  });

  it('writes nothing for a workflow without the text-category tag', async () => {
    vi.mocked(getWorkflow).mockResolvedValue(
      categoryWorkflow('{"category":"story"}', { tags: ['text-scan', 'Article'] })
    );
    await callback();
    expect(writes()).toHaveLength(0);
  });

  it('a category workflow sent to the scan callback is ignored there', async () => {
    const workflow = categoryWorkflow('{"category":"story"}');
    // A mode, so the scan callback's own tag check is what turns it away.
    workflow.data.metadata = { ...workflow.data.metadata, mode: 'active' };
    vi.mocked(getWorkflow).mockResolvedValue(workflow);
    await handleTextScanCallback({ workflowId: 'wf-cat', status: 'failed' });
    expect(em.upsert).not.toHaveBeenCalled();
    expect(em.updateMany).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(0);
  });
});
