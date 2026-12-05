import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { Adapter } from '~/server/registry-adapter/protocol';
import type { ServeOptions } from '~/server/registry-adapter/serve';
import { createRegistryServer } from '~/server/registry-adapter/serve';
import {
  jwkThumbprint,
  parseSigningConfig,
  signingPublication,
} from '~/server/registry-adapter/signing';

const adapter: Adapter = {
  namespace: 'apps.civitai.com',
  serves: () => false,
  // eslint-disable-next-line local-rules/no-unbounded-paging-fake -- never called: no schema is served
  snapshot: async () => ({ cursor: 'c1.x', entities: [] }),
  // eslint-disable-next-line @typescript-eslint/no-empty-function -- never called: no schema is served
  changes: async () => (async function* () {})(),
};

let server: Server | undefined;
afterEach(
  () => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
);

async function get(path: string, opts: ServeOptions) {
  server = createRegistryServer(adapter, opts);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return {
    status: res.status,
    cors: res.headers.get('access-control-allow-origin'),
    cache: res.headers.get('cache-control'),
    body: (await res.json()) as Record<string, unknown>,
  };
}

/** A publication of a key made in the test, and that key's public `x`. */
function signingWithKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'jwk' }).d as string;
  const config = parseSigningConfig({ REGISTRY_ADAPTER_SIGNING_KEY: seed });
  return {
    publication: signingPublication(config.key!),
    x: publicKey.export({ format: 'jwk' }).x as string,
  };
}

const resource = { resource: 'https://apps.civitai.com/', issuers: ['https://auth.example'] };

describe('signing keys on the HTTP binding', () => {
  it('🔴 with a key: /.well-known/jwks.json lists the current key, with CORS', async () => {
    const { publication, x } = signingWithKey();
    const res = await get('/.well-known/jwks.json', { resource, signing: publication });
    expect(res).toEqual({
      status: 200,
      cors: '*',
      cache: 'public, max-age=300',
      body: {
        keys: [{ kty: 'OKP', crv: 'Ed25519', x, kid: jwkThumbprint(x), alg: 'EdDSA', use: 'sig' }],
      },
    });
  });

  it('🔴 with a key and no auth resource: the JWKS is still served', async () => {
    const { publication, x } = signingWithKey();
    const res = await get('/.well-known/jwks.json', { signing: publication });
    expect(res.status).toBe(200);
    expect(res.body.keys).toEqual([expect.objectContaining({ x, kid: jwkThumbprint(x) })]);
  });

  it('with a key and no auth resource: no metadata, as today', async () => {
    const { publication } = signingWithKey();
    expect(
      await get('/.well-known/oauth-protected-resource', { signing: publication })
    ).toMatchObject({ status: 400, body: { error: 'bad_request' } });
  });

  it('🔴 with a key and an auth resource: the metadata names the JWKS under the resource', async () => {
    const { publication } = signingWithKey();
    const res = await get('/.well-known/oauth-protected-resource', {
      resource,
      signing: publication,
    });
    expect(res.cors).toBe('*');
    expect(res.body).toEqual({
      resource: 'https://apps.civitai.com/',
      authorization_servers: ['https://auth.example'],
      bearer_methods_supported: ['header'],
      jwks_uri: 'https://apps.civitai.com/.well-known/jwks.json',
      resource_signing_alg_values_supported: ['EdDSA'],
    });
  });

  it('without a key: the metadata is what it was (invariant)', async () => {
    const res = await get('/.well-known/oauth-protected-resource', { resource });
    expect(res.body).toEqual({
      resource: 'https://apps.civitai.com/',
      authorization_servers: ['https://auth.example'],
      bearer_methods_supported: ['header'],
    });
  });

  it('without a key: no JWKS route, and no metadata without a resource (invariant)', async () => {
    expect(await get('/.well-known/jwks.json', { resource })).toMatchObject({
      status: 400,
      body: { error: 'bad_request', message: 'no route /.well-known/jwks.json' },
    });
    expect(await get('/.well-known/oauth-protected-resource', {})).toMatchObject({
      status: 400,
      body: { error: 'bad_request' },
    });
  });
});
