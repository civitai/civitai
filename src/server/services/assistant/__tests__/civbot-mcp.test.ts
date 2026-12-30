import { PassThrough } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as CivitaiRedis from '@civitai/redis';
import type * as FliptClient from '~/server/flipt/client';

// A real hub session: the site verifies the cookie's token with this key and asks the hub (faked
// below) who it names. Set before `@civitai/auth` reads its environment.
const hubKey = await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  process.env.AUTH_JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  process.env.AUTH_JWT_ISSUER = 'http://hub.test';
  return privateKey;
});

// src/__tests__/setup.ts mocks the client for every unit test; the submit here needs the real one.
vi.unmock('@civitai/orchestration-client');
vi.mock('@civitai/next-axiom', () => ({
  withAxiom:
    (handler: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      handler(...args),
}));
// `@civitai/auth` reads the shared session cache through its own Redis client: the same fake.
vi.mock('@civitai/redis', async (importOriginal) => {
  const { redisMock } = await import('~/__tests__/mocks/redis.mock');
  return {
    ...(await importOriginal<typeof CivitaiRedis>()),
    createCacheRedis: () => redisMock.redis,
  };
});
// The `civbot` flag on for everyone, through the rule of `flag.segment`; every other flag as Flipt
// would answer with no rule.
const flag = vi.hoisted(() => ({ segment: 'signed-in' }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: async () => undefined,
  getFliptVariantDetailSync: (key: string) =>
    key === 'civbot' ? { match: true, variantKey: 'on', segmentKeys: [flag.segment] } : null,
  isFliptSync: () => null,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import { relayCivBotMcp, type CivBotCaller } from '~/server/services/assistant/civbot-mcp';
import { civBotDevBearer } from '~/server/services/assistant/civbot-token';
import { createRealApiPair } from '~/server/utils/__tests__/real-api-response';
import { hostSessionCookieName, sessionCookieName } from '@civitai/auth';
import { sign } from 'node:crypto';
import mcpRoute from '~/pages/api/assistant/mcp';
import tokenRoute from '~/pages/api/assistant/token';

/**
 * CivBot's MCP endpoint: real runs are submitted by the site with the generator's prompt checks, the
 * generation switch and the domain's content rules; everything else reaches the orchestrator's MCP
 * server unchanged. The gates run for real; only the HTTP to the orchestrator and to the prompt
 * classifier is faked (docs/features/civbot.md → Generation).
 */

const ORCHESTRATOR = 'http://orchestrator.test';
const CLASSIFIER = 'http://classifier.test/moderate';
const WORKFLOW_ID = '42-20261229120000123';
const TOKEN = 'civbot-token';

type Sent = { url: string; method: string; headers: Headers; body: string };
const sent: Sent[] = [];
const defaults = {
  flagged: false,
  mcp: (): Response => Response.json({ jsonrpc: '2.0', id: 1, result: { content: [] } }),
  submit: (): Response =>
    Response.json({
      id: WORKFLOW_ID,
      status: 'unassigned',
      steps: [{ name: '0', $type: 'textToImage', status: 'unassigned' }],
    }),
};
const fake = { ...defaults };

const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : new Request(String(input), init);
  const entry = {
    url: request.url,
    method: request.method,
    headers: request.headers,
    body: request.method === 'GET' ? '' : await request.text(),
  };
  sent.push(entry);
  if (entry.url === CLASSIFIER)
    return Response.json({
      results: [
        {
          flagged: fake.flagged,
          categories: { violence: fake.flagged },
          category_scores: { violence: fake.flagged ? 0.99 : 0.01 },
        },
      ],
    });
  if (entry.url === 'http://hub.test/api/auth/identity')
    return Response.json({ id: 42, username: 'tester', isModerator: false });
  if (entry.url === `${ORCHESTRATOR}/mcp/v2`) return fake.mcp();
  if (entry.url.startsWith(`${ORCHESTRATOR}/v2/consumer/workflows`)) return fake.submit();
  throw new Error(`unexpected fetch ${entry.url}`);
});
vi.stubGlobal('fetch', fetchStub);
afterAll(() => vi.unstubAllGlobals());

/** The cookies of a signed-in browser session for user 42. */
function sessionCookies(): Record<string, string> {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${encode({ alg: 'ES256', typ: 'JWT' })}.${encode({
    sub: '42',
    iss: 'http://hub.test',
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = sign('sha256', Buffer.from(unsigned), {
    key: hubKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  const token = `${unsigned}.${signature}`;
  return Object.fromEntries(
    [hostSessionCookieName(false), sessionCookieName(false)].map((name) => [name, token])
  );
}

const submits = () => sent.filter((s) => s.url.startsWith(`${ORCHESTRATOR}/v2/consumer/workflows`));
const mcpCalls = () => sent.filter((s) => s.url === `${ORCHESTRATOR}/mcp/v2`);

/**
 * CivBot's stored settings (`civbot` is the brake; the audience is everyone unless given), and
 * whether the caller's account is a moderator.
 */
function givenCivBot(
  settings: Record<string, boolean | string>,
  { moderator = false }: { moderator?: boolean } = {}
) {
  dbMock.dbWrite.keyValue.findUnique.mockImplementation(async () => ({
    key: 'civbot-settings',
    value: { audience: 'everyone', ...settings },
  }));
  dbMock.dbRead.user.findUnique.mockImplementation(async () => ({ isModerator: moderator }));
}

function givenSwitch(mode: 'enabled' | 'disabled') {
  redisMock.sysRedis.hGet.mockImplementation(async (_key: string, field: string) =>
    field === 'generation:status' ? JSON.stringify({ mode, message: 'Generation is paused' }) : null
  );
}

type Answer = { status: number; headers: Record<string, string>; body: string };

/** Calls the relay with a JSON-RPC message, collecting what it answers (streamed or not). */
async function call(
  message: unknown,
  { domain = 'red', method = 'POST' }: { domain?: CivBotCaller['domain']; method?: string } = {}
): Promise<Answer> {
  const req = {
    method,
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: message,
  } as unknown as NextApiRequest;
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  const answer = { status: 200, headers: {} as Record<string, string> };
  const res = Object.assign(stream, {
    headersSent: false,
    status(code: number) {
      answer.status = code;
      return res;
    },
    setHeader(name: string, value: string) {
      answer.headers[name.toLowerCase()] = String(value);
      return res;
    },
    flushHeaders: () => undefined,
    json(value: unknown) {
      stream.end(JSON.stringify(value));
      return res;
    },
    send(value: string) {
      stream.end(value);
      return res;
    },
  }) as unknown as NextApiResponse;
  const ended = new Promise((resolve) => stream.on('finish', resolve));
  await relayCivBotMcp(req, res, {
    user: { id: 42, isModerator: false, tier: 'free' } as CivBotCaller['user'],
    token: TOKEN,
    domain,
  });
  await ended;
  return { ...answer, body: Buffer.concat(chunks).toString() };
}

const toolCall = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: 9,
  method: 'tools/call',
  params: { name, arguments: args },
});

const runStep = (extra: Record<string, unknown> = {}) =>
  toolCall('run_step', {
    stepType: 'textToImage',
    input: { prompt: 'a quiet harbour at dusk' },
    whatif: false,
    waitForCompletion: false,
    tags: ['chat-cvt'],
    metadataJson: JSON.stringify({ job: 'job-1', conversation: 'c-1' }),
    ...extra,
  });

const resultOf = (answer: Answer) =>
  (JSON.parse(answer.body) as { id: unknown; result: Record<string, unknown> }).result as {
    content: { type: string; text: string }[];
    structuredContent?: { workflowId?: string };
    isError?: boolean;
  };

const submittedBody = () => JSON.parse(submits()[0].body) as Record<string, unknown>;

beforeEach(() => {
  sent.length = 0;
  fetchStub.mockClear();
  Object.assign(fake, defaults);
  resetEnv();
  setEnv({
    ORCHESTRATOR_ENDPOINT: ORCHESTRATOR,
    ORCHESTRATOR_MODE: 'prod',
    EXTERNAL_MODERATION_ENDPOINT: CLASSIFIER,
    EXTERNAL_MODERATION_TOKEN: 'classifier-token',
  });
  installFakeCacheRedis();
  givenSwitch('enabled');
  flag.segment = 'signed-in';
  givenCivBot({ civbot: true, generation: true });
});

describe('a real run is submitted by the site', () => {
  it('submits run_step over REST with the caller token, tags and metadata, and answers with the workflow id', async () => {
    const answer = await call(runStep());

    expect(answer.status).toBe(200);
    expect(mcpCalls()).toHaveLength(0);
    expect(submits()).toHaveLength(1);
    expect(submits()[0].headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    const body = submittedBody();
    expect(body.steps).toEqual([
      { $type: 'textToImage', input: { prompt: 'a quiet harbour at dusk' } },
    ]);
    expect(body.tags).toEqual(expect.arrayContaining(['chat-cvt']));
    expect(body.metadata).toEqual({ job: 'job-1', conversation: 'c-1' });
    expect(body).not.toHaveProperty('allowMatureContent');

    const result = resultOf(answer);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ workflowId: WORKFLOW_ID });
    expect(result.content[0].text).toContain(WORKFLOW_ID);
  });

  it('refuses mature content on the green domain', async () => {
    await call(runStep(), { domain: 'green' });
    expect(submittedBody()).toMatchObject({ allowMatureContent: false });
  });

  it('submits each run_workflow step', async () => {
    const steps = [
      { $type: 'textToImage', input: { prompt: 'a lighthouse' } },
      { $type: 'videoGen', input: { prompt: 'waves rolling in' } },
    ];
    const answer = await call(toolCall('run_workflow', { steps: { steps }, whatif: false }));
    expect(submittedBody().steps).toEqual(steps);
    expect(resultOf(answer).structuredContent).toEqual({ workflowId: WORKFLOW_ID });
  });

  it('a run that waits gets the steps back in the line the element parses', async () => {
    fake.submit = () =>
      Response.json({
        id: WORKFLOW_ID,
        status: 'succeeded',
        steps: [
          { name: '0', $type: 'transcription', status: 'succeeded', output: { text: 'hello' } },
        ],
      });
    // A step type on neither switch's list runs only with both on.
    givenCivBot({ civbot: true, generation: true, training: true });
    const answer = await call(
      toolCall('run_step', { stepType: 'transcription', input: { mediaUrl: 'x' }, whatif: false })
    );
    const [line, steps] = resultOf(answer).content[0].text.split('\n');
    expect(line).toBe(`Workflow ${WORKFLOW_ID} succeeded.`);
    expect(JSON.parse(steps)).toEqual([
      { name: '0', stepType: 'transcription', status: 'succeeded', output: { text: 'hello' } },
    ]);
    expect(submits()[0].url).toContain('wait=');
  });

  it('a refused prompt comes back as a tool error and nothing is submitted', async () => {
    fake.flagged = true;
    const result = resultOf(await call(runStep(), { domain: 'green' }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Your prompt was flagged: violence/);
    expect(submits()).toHaveLength(0);
  });

  it('the generation switch refuses the run before anything is submitted', async () => {
    givenSwitch('disabled');
    const result = resultOf(await call(runStep()));
    expect(result).toMatchObject({ isError: true, content: [{ text: 'Generation is paused' }] });
    expect(submits()).toHaveLength(0);
  });

  it('a model version on a base model that restricts mature output holds the run to PG-13', async () => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValueOnce([
      {
        id: 100,
        baseModel: 'Fibo 2.0',
        status: 'Published',
        availability: 'Public',
        usageControl: 'Download',
        model: { userId: 7 },
      },
    ]);
    await call(
      runStep({
        input: { prompt: 'a quiet harbour', model: 'urn:air:other:checkpoint:civitai:1@100' },
      })
    );
    expect(submittedBody()).toMatchObject({ nsfwLevel: 'pg13', allowMatureContent: false });
  });

  it('a model version the user cannot generate with is refused, and nothing is submitted', async () => {
    dbMock.dbRead.modelVersion.findMany.mockResolvedValueOnce([]);
    const result = resultOf(
      await call(
        runStep({
          input: { prompt: 'a quiet harbour', model: 'urn:air:other:checkpoint:civitai:1@100' },
        })
      )
    );
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: 'model version 100 is not available for generation' }],
    });
    expect(submits()).toHaveLength(0);
  });

  it('a refused submit is a tool error, never a success without an id', async () => {
    fake.submit = () =>
      Response.json({ title: 'Insufficient buzz', detail: 'Not enough Buzz' }, { status: 403 });
    const result = resultOf(await call(runStep()));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(submits()).toHaveLength(1);
  });

  it('a submit whose outcome is unknown is a protocol error saying the run may be queued', async () => {
    fake.submit = () => Response.json({ title: 'Server error' }, { status: 503 });
    const answer = JSON.parse((await call(runStep())).body) as Record<string, unknown>;
    expect(answer).not.toHaveProperty('result');
    expect(answer).toMatchObject({ id: 9, error: { message: expect.stringMatching(/queued/) } });
    expect(submits()).toHaveLength(1);
  });
});

describe('everything else reaches the orchestrator unchanged', () => {
  it.each([
    ['whatif absent', { stepType: 'textToImage', input: { prompt: 'p' } }],
    ['whatif true', { stepType: 'textToImage', input: { prompt: 'p' }, whatif: true }],
  ])('pricing with %s is forwarded with the caller token', async (_label, args) => {
    const message = toolCall('run_step', args);
    fake.mcp = () =>
      Response.json({
        jsonrpc: '2.0',
        id: 9,
        result: { content: [], structuredContent: { cost: { total: 4 } } },
      });
    const answer = await call(message);
    expect(submits()).toHaveLength(0);
    expect(mcpCalls()).toHaveLength(1);
    expect(JSON.parse(mcpCalls()[0].body)).toEqual(toolCall('run_step', { ...args, whatif: true }));
    expect(mcpCalls()[0].headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(resultOf(answer).structuredContent).toEqual({ cost: { total: 4 } });
  });

  it('streams an event-stream answer through as it came', async () => {
    const stream = `event: message\nid: 1\ndata: {"jsonrpc":"2.0","id":3,"result":{}}\n\n`;
    fake.mcp = () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    const answer = await call({ jsonrpc: '2.0', id: 3, method: 'initialize', params: {} });
    expect(answer.headers['content-type']).toBe('text/event-stream');
    expect(answer.body).toBe(stream);
  });

  it('drops web_search and fetch_page from the tool list', async () => {
    const tools = [
      { name: 'run_step', inputSchema: {}, outputSchema: { type: 'object' } },
      { name: 'web_search', inputSchema: {} },
      { name: 'fetch_page', inputSchema: {} },
      { name: 'find_services', inputSchema: {} },
    ];
    fake.mcp = () =>
      new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools } })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      );
    const answer = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const data = answer.body.split('\n').find((line) => line.startsWith('data: '));
    const listed = JSON.parse(data!.slice(6)).result.tools as { name: string }[];
    expect(listed.map((tool) => tool.name)).toEqual(['run_step', 'find_services']);
  });

  it('refuses a body that is not one JSON-RPC object', async () => {
    for (const body of ['{"jsonrpc":"2.0","method":"tools/call"}', [runStep()]]) {
      const answer = await call(body);
      expect(answer.status).toBe(400);
    }
    expect(sent).toHaveLength(0);
  });

  it('refuses tools/call spelt in another case, forwarding nothing', async () => {
    const answer = await call({ ...runStep(), method: 'Tools/Call' });
    expect(answer.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['arguments that are not an object', toolCall('run_step', 'x' as never)],
    ['a job tool name in another case', toolCall('Run_Step', { stepType: 'textToImage' })],
    [
      'both a stepType and steps',
      toolCall('run_workflow', { stepType: 'imageGen', steps: [{ $type: 'imageGen' }] }),
    ],
    ['a re-cased step type CivBot never runs', toolCall('run_step', { stepType: 'WDTAGGING' })],
    [
      'a re-cased whatif',
      toolCall('run_step', { stepType: 'textToImage', input: {}, WhatIf: false }),
    ],
    [
      'a tool name that is not text',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: ['run_step'] } },
    ],
  ])('refuses %s, forwarding nothing', async (_label, message) => {
    givenCivBot({ civbot: true, generation: true, training: true });
    expect(resultOf(await call(message)).isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it.each(['web_search', 'fetch_page'])('refuses a call to %s', async (name) => {
    const result = resultOf(await call(toolCall(name, { query: 'x' })));
    expect(result.isError).toBe(true);
    expect(mcpCalls()).toHaveLength(0);
  });
});

describe('the caller', () => {
  it('is refused when the bearer token resolves to no user, and nothing is forwarded', async () => {
    const { req, res } = createRealApiPair({
      method: 'POST',
      url: '/api/assistant/mcp',
      // No API key contains a colon, so this token matches no key without a lookup.
      headers: { authorization: 'Bearer unknown:token', host: 'civitai.com' },
    });
    (req as { body?: unknown }).body = runStep();

    await mcpRoute(req, res);

    expect(res.statusCode).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['development', 200],
    ['production', 401],
  ])('with the dev key and a signed-in session, in %s, answers %i', async (nodeEnv, status) => {
    setEnv({ CIVBOT_DEV_TOKEN: 'dev:key' });
    vi.stubEnv('NODE_ENV', nodeEnv);
    try {
      const { req, res } = createRealApiPair({
        method: 'POST',
        url: '/api/assistant/mcp',
        headers: { authorization: 'Bearer dev:key', host: 'civitai.com' },
        cookies: sessionCookies(),
      });
      // Answered by the route itself, so the status is the whole outcome.
      (req as { body?: unknown }).body = toolCall('web_search', { query: 'x' });

      await mcpRoute(req, res);

      expect(res.statusCode).toBe(status);
      expect(mcpCalls()).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('takes the dev key in place of a token only in development', () => {
    setEnv({ CIVBOT_DEV_TOKEN: 'dev:key' });
    expect(civBotDevBearer('dev:key')).toBeNull();
    vi.stubEnv('NODE_ENV', 'development');
    try {
      expect(civBotDevBearer('dev:key')).toBe('dev:key');
      expect(civBotDevBearer('another')).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('CivBot switches', () => {
  const pricing = () =>
    toolCall('run_step', { stepType: 'textToImage', input: { prompt: 'p' }, whatif: true });

  it('a capability turned off refuses the run and its price, and nothing reaches the orchestrator', async () => {
    givenCivBot({ civbot: true, generation: false });
    for (const message of [runStep(), pricing()]) {
      const result = resultOf(await call(message));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Generation is turned off in CivBot/);
    }
    expect(sent).toHaveLength(0);
  });

  it('refuses a step type CivBot never runs, with every switch on', async () => {
    givenCivBot({
      civbot: true,
      posting: true,
      modelCreation: true,
      generation: true,
      training: true,
    });
    const result = resultOf(
      await call(toolCall('run_step', { stepType: 'wdTagging', input: {}, whatif: false }))
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/does not run wdTagging jobs/);
    expect(sent).toHaveLength(0);
  });

  it('the brake refuses a user', async () => {
    givenCivBot({ civbot: false, generation: true });
    const result = resultOf(await call(runStep()));
    expect(result).toMatchObject({ isError: true, content: [{ text: 'CivBot is off right now' }] });
    expect(sent).toHaveLength(0);
  });

  it('the brake and the switches leave a moderator every capability', async () => {
    givenCivBot({ civbot: false, generation: false }, { moderator: true });
    const result = resultOf(await call(runStep()));
    expect(result.structuredContent).toEqual({ workflowId: WORKFLOW_ID });
    expect(submits()).toHaveLength(1);
  });
});

describe('the audience', () => {
  beforeEach(() => {
    flag.segment = 'testers';
  });

  const mint = async () => {
    setEnv({ CIVBOT_DEV_TOKEN: 'dev:key' });
    vi.stubEnv('NODE_ENV', 'development');
    try {
      const { req, res } = createRealApiPair({
        url: '/api/assistant/token',
        headers: { host: 'civitai.com' },
        cookies: sessionCookies(),
      });
      await tokenRoute(req, res);
      return res.statusCode;
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it('refuses a tester while the audience is mods, on the token and MCP routes', async () => {
    givenCivBot({ civbot: true, audience: 'mods', generation: true });
    expect(await mint()).toBe(404);
    const result = resultOf(await call(runStep()));
    expect(result).toMatchObject({ isError: true, content: [{ text: 'CivBot is not available' }] });
    expect(sent.filter((s) => s.url.startsWith(ORCHESTRATOR))).toHaveLength(0);
  });

  it('admits a tester once the audience is testers, on the token and MCP routes', async () => {
    givenCivBot({ civbot: true, audience: 'testers', generation: true });
    expect(await mint()).toBe(200);
    expect(resultOf(await call(runStep())).structuredContent).toEqual({ workflowId: WORKFLOW_ID });
  });
});
