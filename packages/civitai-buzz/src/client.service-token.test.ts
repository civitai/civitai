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

async function hubAndBuzz(accepted: string) {
  let minted = 0;
  const hub = await stub((req, res) => {
    if (req.url !== '/api/auth/oauth/token') return json(res, 404, {});
    json(res, 200, { access_token: `token-${++minted}`, expires_in: 900 });
  });
  const endpoint = await stub((req, res) =>
    req.headers.authorization === `Bearer ${accepted}`
      ? json(res, 200, { id: 42, balance: 7, lifetimeBalance: 7 })
      : json(res, 401, {})
  );
  vi.stubEnv('AUTH_HUB_INTERNAL_URL', hub);
  // @civitai/auth reads the hub's address once per module instance.
  vi.resetModules();
  const { createBuzzClient } = await import('./client');
  const serviceClient = {
    clientId: 'client',
    clientSecret: 'secret',
    resource: 'https://buzz.test',
  };
  return createBuzzClient({ endpoint, serviceClient, retries: 0 });
}

describe('a client with a service client configured', () => {
  it("sends the hub's token with a request", async () => {
    const client = await hubAndBuzz('token-1');

    await expect(client.getAccount(42)).resolves.toMatchObject({ balance: 7 });
  });

  it('gets a fresh token after the service refuses the one it holds', async () => {
    const client = await hubAndBuzz('token-2');

    await expect(client.getAccount(42)).rejects.toMatchObject({ status: 401 });
    await expect(client.getAccount(42)).resolves.toMatchObject({ balance: 7 });
  });
});
