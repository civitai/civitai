import type { ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createGateCore,
  type AssistantListing,
  type AssistantListingDeps,
  type ListingManifestText,
  type ReadAssistantListing,
} from '@civitai/app-assistant';

import { CivitaiCovers } from '../app-assistant/cover';
import { AppAssistantTools, type AppAssistantToolsOptions } from '../app-assistant/provider';
import type { OpenTools } from '../core/interfaces';
import { chosenApp } from '../test-support/chosen-app';
import { FakeSandboxService } from '../test-support/fake-sandbox';

/**
 * The store listing on the server runner, which must behave as on the page: `show_listing` is one
 * of its page tools, report_ready makes the listing's draft, and submit_for_review is refused while
 * a required piece is missing, each judged on civitai's read (through the run's grant), with the
 * listing text read from the open app's block.manifest.json through its sandbox tools.
 */

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

let fake: FakeSandboxService;
let opened: OpenTools[];

beforeEach(async () => {
  fake = new FakeSandboxService();
  await fake.start();
  opened = [];
});

afterEach(async () => {
  await Promise.all(opened.map((tools) => tools.close()));
  await fake.stop();
});

const MANIFEST = {
  blockId: 'my-app',
  name: 'Portrait maker',
  version: '0.1.0',
  description: 'Makes portraits',
};

/** The open app's files, as `sandbox__read_file` reads them. */
function manifestFile(manifest: Record<string, unknown> = MANIFEST) {
  fake.tools.set('read_file', (args) => {
    if (String(args.path) !== 'my-app/block.manifest.json') throw new Error('ENOENT');
    const content = JSON.stringify(manifest);
    return JSON.stringify({
      path: args.path,
      size: Buffer.byteLength(content),
      truncated: false,
      content,
    });
  });
}

const listing = (over: Partial<AssistantListing> = {}): AssistantListing => ({
  app: 'my-app',
  listingId: 'apl_runner',
  name: 'Portrait maker',
  tagline: null,
  status: 'draft',
  iconImage: 'icon-key',
  coverImage: 'cover-key',
  problems: [],
  approvedBefore: false,
  ...over,
});

function covers(read: ReadAssistantListing): AppAssistantToolsOptions['covers'] {
  return () => ({
    listings: { listing: vi.fn(async () => null), assistantListing: read },
    estimator: {
      estimateWorkflow: vi.fn(async () => ({ cost: { total: 1 } })),
      submitWorkflow: vi.fn(),
      waitForWorkflow: vi.fn(),
      cancelWorkflow: vi.fn(),
    } as never,
  });
}

async function open(options: Partial<AppAssistantToolsOptions> = {}) {
  const tools = await new AppAssistantTools({
    sandboxUrl: fake.url,
    // TEST-ONLY stand-in for a minted token: never a real credential.
    tokens: () => async (purpose) => `test-token-${purpose}`,
    log: quiet,
    wakePollMs: 5,
    wakeTimeoutMs: 5_000,
    ...options,
  }).open({
    userId: 'u-1',
    runId: 'run-listing',
    conversationId: 'conv-1',
    page: { app: 'my-app' },
    history: chosenApp('my-app'),
    signal: new AbortController().signal,
  });
  opened.push(tools);
  return tools;
}

let callId = 0;
function call(tools: ToolSet, name: string, input: Record<string, unknown> = {}) {
  const tool = tools[name];
  if (!tool?.execute) throw new Error(`no tool ${name}`);
  return Promise.resolve(
    tool.execute(input as never, { toolCallId: `l-${++callId}`, messages: [] } as never)
  ) as Promise<Record<string, unknown>>;
}

async function passChecks(tools: ToolSet) {
  await call(tools, 'set_checklist', { items: [{ label: 'Portrait maker', done: true }] });
  await call(tools, 'sandbox__preview_check');
  await call(tools, 'sandbox__run_command', { command: 'cd my-app && npm test' });
  await call(tools, 'sandbox__run_command', { command: 'cd my-app && npx tsc --noEmit' });
}

describe('show_listing on the runner', () => {
  it('is a page tool, and reads the listing with the manifest’s text, making a draft', async () => {
    fake.add('my-app');
    manifestFile();
    const read = vi.fn<ReadAssistantListing>(async () => listing({ status: 'in_review' }));
    const tools = await open({ covers: covers(read) });
    expect(tools.hostTools).toContain('show_listing');
    const shown = await call(tools.tools, 'show_listing');
    expect(shown).toMatchObject({ listing: { listingId: 'apl_runner', status: 'in_review' } });
    const expected: ListingManifestText = {
      name: 'Portrait maker',
      description: 'Makes portraits',
    };
    expect(read).toHaveBeenCalledWith(
      'my-app',
      { ensure: true, manifest: expected },
      expect.anything()
    );
  });

  it('says listings cannot be read where civitai’s read is not set up', async () => {
    fake.add('my-app');
    const tools = await open();
    expect(tools.hostTools).toContain('show_listing');
    expect(await call(tools.tools, 'show_listing')).toMatchObject({
      error: 'Store listings cannot be read here.',
    });
  });
});

describe('the listing gate on the runner', () => {
  it('report_ready makes the draft; submit_for_review is refused for a missing cover, then offered', async () => {
    fake.add('my-app');
    manifestFile();
    let current = listing({ problems: [{ code: 'missing-cover', blocking: true }] });
    const read = vi.fn<ReadAssistantListing>(async () => current);
    const tools = await open({ covers: covers(read) });
    await passChecks(tools.tools);
    expect(await call(tools.tools, 'report_ready', { data: 'civitai' })).toMatchObject({
      ready: true,
      listing: { listingId: 'apl_runner' },
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]![1].ensure).toBe(true);
    expect(await call(tools.tools, 'submit_for_review')).toMatchObject({
      error:
        "Not ready yet: the app's store listing still needs a cover image [generate_app_cover]. Call show_listing: its card offers the user each missing piece in turn with its Next button, so do not offer them with ask_choice yourself. Once none is missing, call submit_for_review again.",
    });
    current = listing({ listingId: 'apl_runner_done' });
    expect(await call(tools.tools, 'submit_for_review')).toMatchObject({
      awaitsUser: true,
      listing: { listingId: 'apl_runner_done' },
    });
  });

  it('an app with an approved version is offered the submit with a piece missing (#12500 Q2)', async () => {
    fake.add('my-app');
    manifestFile();
    const update = listing({
      listingId: 'apl_runner_update',
      approvedBefore: true,
      problems: [{ code: 'missing-cover', blocking: true }],
    });
    const tools = await open({ covers: covers(async () => update) });
    await passChecks(tools.tools);
    await call(tools.tools, 'report_ready', { data: 'civitai' });
    expect(await call(tools.tools, 'submit_for_review')).toMatchObject({
      awaitsUser: true,
      listing: { listingId: 'apl_runner_update' },
    });
  });

  it('refuses a first submission at the draft limit, and offers an approved app with no listing row', async () => {
    fake.add('my-app');
    manifestFile();
    let answer: Awaited<ReturnType<ReadAssistantListing>> = { refused: 'draft_limit' };
    const tools = await open({ covers: covers(async () => answer) });
    await passChecks(tools.tools);
    await call(tools.tools, 'report_ready', { data: 'civitai' });
    expect(await call(tools.tools, 'submit_for_review')).toMatchObject({
      error:
        'You already have the most store listing drafts you may keep for apps you have not submitted, so this app’s store listing cannot be made or checked, and it cannot be submitted, until one of those other apps is submitted or finished.',
    });
    answer = { unlisted: 'approved' };
    expect(await call(tools.tools, 'submit_for_review')).toMatchObject({ awaitsUser: true });
  });

  it('decides exactly as the page’s gate does, on the same reads', async () => {
    // Parity: the runner's refusal for a listing is the page's, word for word.
    fake.add('my-app');
    manifestFile();
    const missing = listing({
      problems: [
        { code: 'empty-description', blocking: false },
        { code: 'missing-icon', blocking: true },
      ],
    });
    const tools = await open({ covers: covers(async () => missing) });
    await passChecks(tools.tools);
    await call(tools.tools, 'report_ready', { data: 'civitai' });
    const runner = (await call(tools.tools, 'submit_for_review')).error;

    const deps: AssistantListingDeps = {
      currentApp: () => 'my-app',
      read: async () => missing,
      manifest: async () => ({ description: 'Makes portraits' }),
    };
    const page = createGateCore({ listing: deps });
    const ctx = { conversationId: 'c', reply: 1 };
    const items = [{ label: 'Portrait maker', done: true }];
    await page.beforeToolCall('set_checklist', { items }, ctx);
    page.onToolResult({
      name: 'set_checklist',
      input: { items },
      output: await page.tools.set_checklist.execute({ items }),
      isError: false,
    });
    for (const [name, input, output] of [
      ['sandbox__preview_check', {}, 'render: ok'],
      ['sandbox__run_command', { command: 'cd my-app && npm test' }, 'exit_code: 0'],
      ['sandbox__run_command', { command: 'cd my-app && npx tsc --noEmit' }, 'exit_code: 0'],
    ] as const) {
      await page.beforeToolCall(name, input, ctx);
      page.onToolResult({ name, input, output, isError: false });
    }
    const ready = await page.tools.report_ready.execute({ data: 'civitai' });
    page.onToolResult({
      name: 'report_ready',
      input: { data: 'civitai' },
      output: ready,
      isError: false,
    });
    await page.beforeToolCall('submit_for_review', {}, ctx);
    const pageRefusal = await Promise.resolve(page.tools.submit_for_review.execute({})).then(
      () => null,
      (e: Error) => e.message
    );
    expect(runner).toBe(pageRefusal);
  });
});

describe('the runner without civitai’s listing read', () => {
  it('fails closed: no submit is offered with no listing checked', async () => {
    fake.add('my-app');
    manifestFile();
    const tools = await open();
    await passChecks(tools.tools);
    expect(await call(tools.tools, 'report_ready', { data: 'civitai' })).toMatchObject({
      ready: true,
      listingNote: "The app's store listing could not be read: Store listings cannot be read here.",
    });
    expect(await call(tools.tools, 'submit_for_review')).toMatchObject({
      error:
        'Not offered: Store listings cannot be read here. The store listing is checked before every submit, so call submit_for_review again in a moment.',
    });
  });
});

describe('civitai’s listing read for a run', () => {
  it('posts the app, ensure and the manifest text with the run’s grant, and re-reads the answer', async () => {
    const requests: { url: string; body: unknown }[] = [];
    const answer = listing({ problems: [{ code: 'no-screenshots', blocking: false }] });
    const covers = new CivitaiCovers({
      civitaiUrl: 'https://civitai.test/',
      secret: 'runner-secret-for-tests',
      log: quiet,
      fetch: async (input, init) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ listing: answer }), { status: 200 });
      },
    });
    const read = covers.forRun(async () => 'grant-for-tests').assistantListing!;
    expect(await read('my-app', { ensure: true, manifest: { description: 'd' } })).toEqual(answer);
    expect(requests).toEqual([
      {
        url: 'https://civitai.test/api/internal/app-assistant/cover/assistant-listing',
        body: {
          grant: 'grant-for-tests',
          app: 'my-app',
          ensure: true,
          manifest: { description: 'd' },
        },
      },
    ]);
  });

  it('passes civitai’s refusal through, so the gate can say what to do (#12500 R1)', async () => {
    const covers = new CivitaiCovers({
      civitaiUrl: 'https://civitai.test',
      secret: 'runner-secret-for-tests',
      log: quiet,
      fetch: async () =>
        new Response(JSON.stringify({ listing: { refused: 'name_taken' } }), { status: 200 }),
    });
    const read = covers.forRun(async () => 'grant-for-tests').assistantListing!;
    expect(await read('my-app', { ensure: true, manifest: null })).toEqual({
      refused: 'name_taken',
    });
  });

  it('a listing for another app, or a malformed one, is unreadable, never shown', async () => {
    const covers = new CivitaiCovers({
      civitaiUrl: 'https://civitai.test',
      secret: 'runner-secret-for-tests',
      log: quiet,
      fetch: async () =>
        new Response(JSON.stringify({ listing: listing({ app: 'other-app' }) }), { status: 200 }),
    });
    const read = covers.forRun(async () => 'grant-for-tests').assistantListing!;
    await expect(read('my-app', { ensure: false, manifest: null })).rejects.toThrow(
      'Your app’s store listing could not be read right now.'
    );
  });
});
