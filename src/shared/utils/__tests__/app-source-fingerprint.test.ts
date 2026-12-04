import { describe, expect, it } from 'vitest';
import {
  allFilesDigest,
  sourceFingerprint,
  stableManifestJson,
} from '~/shared/utils/app-source-fingerprint';

/**
 * "Work on this app" drift: the server fingerprints a version's files, the App Assistant page its
 * workspace export, and the notice shows when they differ. A fingerprint that moves for something
 * the seed or the export changes on its own would show the notice on every arrival; one that
 * misses a real edit would hide it.
 */

const enc = (text: string) => new TextEncoder().encode(text);
const MANIFEST = {
  blockId: 'tide-journal',
  name: 'Tide Journal',
  version: '0.1.2',
  iframe: { src: 'https://stamp-6101.apps-host.test/', minHeight: 300 },
  scopes: ['apps:storage'],
};
const files = (over: Record<string, string> = {}, manifest: object = MANIFEST) =>
  Object.entries({
    'block.manifest.json': JSON.stringify(manifest),
    'src/main.ts': 'export const tide = 1;\n',
    'README.md': '# Tide Journal\n',
    ...over,
  }).map(([path, content]) => ({ path, content: enc(content) }));

describe('sourceFingerprint', () => {
  it('is pinned: the server and the page must compute the same value from the same files', async () => {
    // A cached server value outlives a deploy (a day); a change here makes every cached one read
    // as drift until it expires.
    expect(await sourceFingerprint(files())).toBe(
      '8dcf063743793b3788934c3ac2ccc8bd2ca2eacfddae8815f008f9669ee7bbd4'
    );
  });

  it('ignores what the seed and the export change on their own', async () => {
    const base = await sourceFingerprint(files());
    // The seed rewrites the manifest without iframe.src, pretty-printed, keys in another order.
    const { iframe: _iframe, ...rest } = MANIFEST;
    const rewritten = JSON.stringify(
      {
        scopes: rest.scopes,
        version: rest.version,
        iframe: { minHeight: 300 },
        name: rest.name,
        blockId: rest.blockId,
      },
      null,
      2
    );
    const seeded = files({ 'block.manifest.json': rewritten });
    // The export: secrets, dependencies, build output, platform build files, scratch, zips.
    const exported = [
      ...seeded,
      { path: '.env', content: enc('SECRET=6102') },
      { path: '.env.example', content: enc('SECRET=') },
      { path: 'node_modules/x/index.js', content: enc('module.exports = 1;') },
      { path: 'dist/app.js', content: enc('built();') },
      { path: 'Dockerfile', content: enc('FROM scratch') },
      { path: 'nginx.conf', content: enc('server {}') },
      { path: 'scratch/probe.ts', content: enc('probe();') },
      { path: 'tide-journal.zip', content: enc('PK') },
      { path: 'src/', content: enc('') },
    ];
    expect(await sourceFingerprint([...exported].reverse())).toBe(base);
  });

  it('an iframe holding only the stamped src is the same as no iframe', async () => {
    const { iframe: _iframe, ...noIframe } = MANIFEST;
    expect(
      await sourceFingerprint(files({}, { ...noIframe, iframe: { src: MANIFEST.iframe.src } }))
    ).toBe(await sourceFingerprint(files({}, noIframe)));
  });

  it('a one-byte change, a new file, a removed file and a rename each count', async () => {
    const base = await sourceFingerprint(files());
    const changed = [
      files({ 'src/main.ts': 'export const tide = 2;\n' }),
      files({ 'src/extra.ts': '' }),
      files().filter((f) => f.path !== 'README.md'),
      files().map((f) => (f.path === 'README.md' ? { ...f, path: 'docs/README.md' } : f)),
      files({}, { ...MANIFEST, version: '0.1.3' }),
      files({}, { ...MANIFEST, iframe: { src: MANIFEST.iframe.src, minHeight: 301 } }),
    ];
    const prints = await Promise.all(changed.map((f) => sourceFingerprint(f)));
    for (const print of prints) expect(print).not.toBe(base);
    expect(new Set(prints).size).toBe(prints.length);
  });

  it('a manifest that is not JSON is compared as bytes', async () => {
    const a = await sourceFingerprint(files({ 'block.manifest.json': '{ not json' }));
    const b = await sourceFingerprint(files({ 'block.manifest.json': '{ not json ' }));
    expect(a).not.toBe(b);
  });
});

describe('allFilesDigest', () => {
  const file = (path: string, content: string) => ({ path, content: enc(content) });

  it('moves when a file is renamed, its bytes unchanged', async () => {
    expect(await allFilesDigest([file('src/a.ts', 'same\n')])).not.toBe(
      await allFilesDigest([file('src/b.ts', 'same\n')])
    );
  });

  it('moves when a file the fingerprint leaves out changes', async () => {
    expect(await allFilesDigest([file('scratch/probe.ts', 'one\n')])).not.toBe(
      await allFilesDigest([file('scratch/probe.ts', 'two\n')])
    );
  });

  it('does not depend on the order the files come in', async () => {
    const list = [file('src/a.ts', 'a\n'), file('Dockerfile', 'FROM x\n')];
    expect(await allFilesDigest(list)).toBe(await allFilesDigest([...list].reverse()));
  });
});

describe('stableManifestJson', () => {
  it('sorts keys at every depth and drops undefined values', () => {
    expect(stableManifestJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[2,{"y":2,"z":1}]},"b":1}'
    );
  });
});
