import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// src/__tests__/setup.ts mocks the client for every unit test; this file needs the real one.
vi.unmock('@civitai/orchestration-client');

import { env } from '~/env/server';
import {
  API_KEY_BUZZ_LIMIT_REACHED,
  OAUTH_ACCESS_TOKEN_PREFIX,
  OFFLINE_BUZZ_CAP_REACHED,
} from '~/server/orchestrator/api-key-buzz-limit-refusal';
import { getWorkflow, submitWorkflow } from '../workflows';
import { createCivitaiClient } from '@civitai/orchestration-client';

/**
 * The over-limit refusal end to end through the REAL `@civitai/orchestration-client`: its
 * response interceptor, its generated fetch client and the body it hands back as `error`.
 * `api-key-buzz-limit-refusal.test.ts` mocks that module, so it cannot see what the client does
 * to an error body. 0.2.8 kept the body only for a 400 and replaced any other error status's body
 * with `{ status, detail: statusText }`, so the orchestrator's 402 `detail: "budgetExceeded"`
 * arrived as `detail: "Payment Required"`, the matcher never fired and the caller got
 * BAD_REQUEST "Payment Required" instead of the cap message.
 *
 * The orchestrator here is a loopback HTTP server, so the real fetch, Response and headers run.
 */

type Reply = { status: number; body: Record<string, unknown> };
let reply: Reply;
let hits: { method?: string; url?: string; authorization?: string }[] = [];
let server: Server;
let previousEndpoint: string | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    req.resume();
    req.on('end', () => {
      res.writeHead(reply.status, { 'Content-Type': 'application/problem+json; charset=utf-8' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  previousEndpoint = env.ORCHESTRATOR_ENDPOINT;
  (env as { ORCHESTRATOR_ENDPOINT?: string }).ORCHESTRATOR_ENDPOINT = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  (env as { ORCHESTRATOR_ENDPOINT?: string }).ORCHESTRATOR_ENDPOINT = previousEndpoint;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  hits = [];
});

// The orchestrator's over-limit reply, as it sends it.
const problem = (status: number, title: string, detail: string) => ({
  type: 'https://tools.ietf.org/html/rfc9110#section-15.5.3',
  title,
  status,
  detail,
});
const OVER_LIMIT: Reply = { status: 402, body: problem(402, 'Payment Required', 'budgetExceeded') };
// A 402 for some other reason: not the cap, so it keeps the generic 4xx mapping.
const OTHER_402: Reply = {
  status: 402,
  body: problem(402, 'Payment Required', 'workflowPaymentDeclined'),
};

const PERSONAL_KEY = 'personal-key';
const OAUTH_TOKEN = `${OAUTH_ACCESS_TOKEN_PREFIX}app-token`;

const caught = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected the orchestrator call to fail');
    },
    (e: unknown) => e
  );

const sites: [string, (token: string) => Promise<unknown>][] = [
  ['submitWorkflow', (token) => submitWorkflow({ token, body: { steps: [] } as never })],
  [
    'submitWorkflow (whatif)',
    (token) => submitWorkflow({ token, body: { steps: [] } as never, query: { whatif: true } }),
  ],
  ['getWorkflow', (token) => getWorkflow({ token, path: { workflowId: 'wf-1' } })],
];

it('runs against the real client, not the setup mock', () => {
  expect(vi.isMockFunction(createCivitaiClient)).toBe(false);
});

describe.each(sites)('%s through the real orchestration client', (_, call) => {
  it("maps an app token's over-limit 402 to FORBIDDEN naming the app's cap", async () => {
    reply = OVER_LIMIT;
    const error = await caught(call(OAUTH_TOKEN));
    // Positive control: the request really reached the stub, sent with this token.
    expect(hits).toHaveLength(1);
    expect(hits[0].authorization).toBe(`Bearer ${OAUTH_TOKEN}`);
    expect(error).toMatchObject({ code: 'FORBIDDEN', message: OFFLINE_BUZZ_CAP_REACHED });
  });

  it("maps a personal key's over-limit 402 to FORBIDDEN naming the key's limit", async () => {
    reply = OVER_LIMIT;
    expect(await caught(call(PERSONAL_KEY))).toMatchObject({
      code: 'FORBIDDEN',
      message: API_KEY_BUZZ_LIMIT_REACHED,
    });
    expect(hits).toHaveLength(1);
  });

  it('leaves a 402 with another detail on the generic 4xx mapping', async () => {
    reply = OTHER_402;
    const error = await caught(call(OAUTH_TOKEN));
    expect(hits).toHaveLength(1);
    expect(error).toMatchObject({ code: 'BAD_REQUEST' });
    expect(error).not.toMatchObject({ code: 'FORBIDDEN' });
  });
});
