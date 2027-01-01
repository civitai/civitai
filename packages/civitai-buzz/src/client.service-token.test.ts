import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
// vitest is the workspace root's dev dependency; package test files run from the root suite.
// eslint-disable-next-line import/no-extraneous-dependencies
import { afterEach, describe, expect, it, vi } from 'vitest';

const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

async function stub(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
};

const serviceClient = { clientId: 'client', clientSecret: 'secret', resource: 'https://buzz.test' };
const tx = { fromAccountId: 1, toAccountId: 2, amount: 5, externalTransactionId: 'k-1' };
const CLIENT_ENV = [
  'SERVICE_CLIENT_ID',
  'SERVICE_CLIENT_SECRET',
  'BUZZ_CLIENT_ID',
  'BUZZ_CLIENT_SECRET',
  'BUZZ_RESOURCE',
] as const;

/** A buzz service that accepts only `accepted` (none: every request is refused), recording each request. */
async function buzz(accepted?: string) {
  const received: { method?: string; authorization?: string }[] = [];
  const endpoint = await stub((req, res) => {
    received.push({ method: req.method, authorization: req.headers.authorization });
    if (!accepted || req.headers.authorization !== `Bearer ${accepted}`) return json(res, 401, {});
    json(res, 200, req.method === 'GET' ? { id: 42, balance: 7, lifetimeBalance: 7 } : { ok: 1 });
  });
  return { endpoint, received };
}

/** A hub minting token-1, token-2, … (or refusing with `hubStatus`), and fresh modules that read it. */
async function withHub(hubStatus = 200) {
  let minted = 0;
  const hub = await stub((req, res) => {
    if (req.url !== '/api/auth/oauth/token') return json(res, 404, {});
    if (hubStatus !== 200) return json(res, hubStatus, {});
    json(res, 200, { access_token: `token-${++minted}`, expires_in: 900 });
  });
  for (const name of CLIENT_ENV) vi.stubEnv(name, undefined);
  vi.stubEnv('AUTH_HUB_INTERNAL_URL', hub);
  // @civitai/auth reads the hub's address, and ./env its config, once per module instance.
  vi.resetModules();
  const mod = await import('./index');
  return { mod, minted: () => minted };
}

async function hubAndBuzz(accepted?: string, hubStatus?: number) {
  const { mod, minted } = await withHub(hubStatus);
  const service = await buzz(accepted);
  const client = mod.createBuzzClient({ endpoint: service.endpoint, serviceClient, retries: 0 });
  return { client, received: service.received, minted, mod };
}

describe('a client with a service client configured', () => {
  it('answers a read with a fresh token when the service refuses the one it holds', async () => {
    const { client, minted } = await hubAndBuzz('token-2');

    await expect(client.getAccount(42)).resolves.toMatchObject({ balance: 7 });
    expect(minted()).toBe(2);
  });

  it('sends a refused write once more, with a fresh token', async () => {
    const { client, received } = await hubAndBuzz('token-2');

    await expect(client.createTransaction(tx)).resolves.toMatchObject({ ok: 1 });
    expect(received.map((r) => [r.method, r.authorization])).toEqual([
      ['POST', 'Bearer token-1'],
      ['POST', 'Bearer token-2'],
    ]);
  });

  it('sends a request at most twice when the service refuses every token', async () => {
    const { client, received, minted } = await hubAndBuzz(undefined);

    await expect(client.createTransaction(tx)).rejects.toMatchObject({ status: 401 });
    expect(received.map((r) => r.authorization)).toEqual(['Bearer token-1', 'Bearer token-2']);
    expect(minted()).toBe(2);
  });

  it('sends nothing when the hub will not mint, and the write is known not to have landed', async () => {
    const { client, received, mod } = await hubAndBuzz('token-1', 400);

    const error = await client.createTransaction(tx).catch((e: unknown) => e);
    expect(mod.writeMayHaveLanded(error)).toBe(false);
    expect(received).toHaveLength(0);
  });

  it('treats any failure to get a token as a write that never left', async () => {
    const { mod } = await withHub();
    const service = await buzz('fresh');
    const client = mod.createBuzzClient({
      endpoint: service.endpoint,
      serviceClient,
      retries: 0,
      serviceToken: () => ({
        token: () => Promise.reject(new Error('cache unreachable')),
        invalidate: () => {},
      }),
    });

    const error = await client.createTransaction(tx).catch((e: unknown) => e);
    expect(mod.writeMayHaveLanded(error)).toBe(false);
    expect(service.received).toHaveLength(0);
  });

  it("uses the app's own token source, and waits for it to replace a refused token", async () => {
    const { mod } = await withHub();
    const service = await buzz('fresh');
    let held = 'stale';
    const invalidated: (string | undefined)[] = [];
    const client = mod.createBuzzClient({
      endpoint: service.endpoint,
      serviceClient,
      retries: 0,
      serviceToken: () => ({
        token: async () => held,
        invalidate: (rejected) =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              invalidated.push(rejected);
              held = 'fresh';
              resolve();
            }, 10)
          ),
      }),
    });

    await expect(client.getAccount(42)).resolves.toMatchObject({ balance: 7 });
    expect(service.received.map((r) => r.authorization)).toEqual(['Bearer stale', 'Bearer fresh']);
    expect(invalidated).toEqual(['stale']);
  });
});

describe('a client without a service client', () => {
  it('sends no token, and does not resend a refused request', async () => {
    const { mod } = await withHub();
    const service = await buzz(undefined);
    const client = mod.createBuzzClient({ endpoint: service.endpoint, retries: 0 });

    await expect(client.getAccount(42)).rejects.toMatchObject({ status: 401 });
    expect(service.received).toEqual([{ method: 'GET', authorization: undefined }]);
  });
});

describe('the service client env', () => {
  it.each([
    ['only the id', { BUZZ_CLIENT_ID: 'client' }],
    ['the id and secret', { BUZZ_CLIENT_ID: 'client', BUZZ_CLIENT_SECRET: 'secret' }],
    ['only the resource', { BUZZ_RESOURCE: 'https://buzz.test' }],
  ])('refuses %s without the rest', async (_, set: Record<string, string>) => {
    const { mod } = await withHub();
    for (const [name, value] of Object.entries(set)) vi.stubEnv(name, value);

    expect(() => mod.loadBuzzEnv()).toThrow(/BUZZ_RESOURCE/);
  });

  it('sends the token when all three are set, and none when none are', async () => {
    const { mod } = await withHub();
    vi.stubEnv('BUZZ_CLIENT_ID', 'client');
    vi.stubEnv('BUZZ_CLIENT_SECRET', 'secret');
    vi.stubEnv('BUZZ_RESOURCE', 'https://buzz.test');
    const service = await buzz('token-1');

    const client = mod.createBuzzClient({ endpoint: service.endpoint, retries: 0 });
    await expect(client.getAccount(42)).resolves.toMatchObject({ balance: 7 });

    const unset = await withHub();
    expect(unset.mod.loadBuzzEnv().serviceClient).toBeNull();
  });

  it("sends the app's shared client's token once BUZZ_RESOURCE is set, and none before", async () => {
    const before = await withHub();
    vi.stubEnv('SERVICE_CLIENT_ID', 'client');
    vi.stubEnv('SERVICE_CLIENT_SECRET', 'secret');
    expect(before.mod.loadBuzzEnv().serviceClient).toBeNull();

    const { mod } = await withHub();
    vi.stubEnv('SERVICE_CLIENT_ID', 'client');
    vi.stubEnv('SERVICE_CLIENT_SECRET', 'secret');
    vi.stubEnv('BUZZ_RESOURCE', 'https://buzz.test');
    const service = await buzz('token-1');

    const client = mod.createBuzzClient({ endpoint: service.endpoint, retries: 0 });
    await expect(client.getAccount(42)).resolves.toMatchObject({ balance: 7 });
  });
});
