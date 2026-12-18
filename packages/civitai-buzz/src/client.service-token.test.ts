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

/** A buzz service that accepts only `accepted`, recording every request it receives. */
async function buzz(accepted: string) {
  const received: { method?: string; authorization?: string }[] = [];
  const endpoint = await stub((req, res) => {
    received.push({ method: req.method, authorization: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${accepted}`) return json(res, 401, {});
    json(res, 200, req.method === 'GET' ? { id: 42, balance: 7, lifetimeBalance: 7 } : { ok: 1 });
  });
  return { endpoint, received };
}

async function hubAndBuzz(accepted: string, hubStatus = 200) {
  let minted = 0;
  const hub = await stub((req, res) => {
    if (req.url !== '/api/auth/oauth/token') return json(res, 404, {});
    if (hubStatus !== 200) return json(res, hubStatus, {});
    json(res, 200, { access_token: `token-${++minted}`, expires_in: 900 });
  });
  const service = await buzz(accepted);
  vi.stubEnv('AUTH_HUB_INTERNAL_URL', hub);
  // @civitai/auth reads the hub's address once per module instance.
  vi.resetModules();
  const mod = await import('./client');
  const client = mod.createBuzzClient({ endpoint: service.endpoint, serviceClient, retries: 0 });
  return { client, received: service.received, minted: () => minted, mod };
}

describe('a client with a service client configured', () => {
  it("sends the hub's token with a request", async () => {
    const { client } = await hubAndBuzz('token-1');

    await expect(client.getAccount(42)).resolves.toMatchObject({ balance: 7 });
  });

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

  it('sends nothing when the hub will not mint, and the write is known not to have landed', async () => {
    const { client, received, mod } = await hubAndBuzz('token-1', 400);

    const error = await client.createTransaction(tx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(mod.writeMayHaveLanded(error)).toBe(false);
    expect(received).toHaveLength(0);
  });

  it("uses the app's own token source, and waits for it to drop a refused token", async () => {
    const service = await buzz('fresh');
    let held = 'stale';
    const { createBuzzClient } = await import('./client');
    const client = createBuzzClient({
      endpoint: service.endpoint,
      serviceClient,
      retries: 0,
      serviceToken: () => ({
        token: async () => held,
        invalidate: () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              held = 'fresh';
              resolve();
            }, 10)
          ),
      }),
    });

    await expect(client.getAccount(42)).resolves.toMatchObject({ balance: 7 });
    expect(service.received.map((r) => r.authorization)).toEqual(['Bearer stale', 'Bearer fresh']);
  });
});
