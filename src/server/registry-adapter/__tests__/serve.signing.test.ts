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

function signingWithKey(resourceUrl?: string) {
  const seed = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d as string;
  const retired = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x as string;
  const config = parseSigningConfig({
    REGISTRY_ADAPTER_SIGNING_KEY: seed,
    REGISTRY_ADAPTER_SIGNING_RETIRED_KEYS: retired,
  });
  return { publication: signingPublication(config.key!, config.retired, resourceUrl), retired };
}

const resource = { resource: 'https://apps.civitai.com', issuers: ['https://auth.example'] };

describe('signing keys on the HTTP binding', () => {
  it('🔴 with a key: /.well-known/jwks.json lists the current and retired keys, with CORS', async () => {
    const { publication, retired } = signingWithKey();
    const res = await get('/.well-known/jwks.json', { signing: publication });
    expect(res.status).toBe(200);
    expect(res.cors).toBe('*');
    expect(res.cache).toBe('public, max-age=300');
    const keys = res.body.keys as Array<Record<string, unknown>>;
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual({
      kty: 'OKP',
      crv: 'Ed25519',
      x: keys[0].x,
      kid: jwkThumbprint(keys[0].x as string),
      alg: 'EdDSA',
      use: 'sig',
    });
    expect(keys[1]).toMatchObject({ x: retired, kid: jwkThumbprint(retired) });
  });

  it('🔴 with a key and NO auth resource: the metadata is served, naming the JWKS', async () => {
    const { publication } = signingWithKey();
    const res = await get('/.well-known/oauth-protected-resource', { signing: publication });
    expect(res.status).toBe(200);
    expect(res.cors).toBe('*');
    expect(res.body).toEqual({
      resource: 'https://apps.civitai.com',
      jwks_uri: 'https://apps.civitai.com/.well-known/jwks.json',
      resource_signing_alg_values_supported: ['EdDSA'],
    });
  });

  it('with a key and an auth resource: both extensions in one document', async () => {
    const { publication } = signingWithKey('https://apps.civitai.com');
    const res = await get('/.well-known/oauth-protected-resource', {
      resource,
      signing: publication,
    });
    expect(res.body).toEqual({
      resource: 'https://apps.civitai.com',
      authorization_servers: ['https://auth.example'],
      bearer_methods_supported: ['header'],
      jwks_uri: 'https://apps.civitai.com/.well-known/jwks.json',
      resource_signing_alg_values_supported: ['EdDSA'],
    });
  });

  it('without a key: the metadata is what it was (invariant)', async () => {
    const res = await get('/.well-known/oauth-protected-resource', { resource });
    expect(res.body).toEqual({
      resource: 'https://apps.civitai.com',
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
