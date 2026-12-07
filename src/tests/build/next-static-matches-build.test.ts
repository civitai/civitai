import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Guard for `scripts/ci/assert-next-static-matches-build.mjs`, the runner-stage check that the
 * shipped server (`.next/standalone`, which carries `.next/BUILD_ID` and `.next/build-manifest.json`)
 * and the shipped client assets (`.next/static`) come from the same `next build`.
 *
 * WHAT BROKE. The two are separate COPY layers. With one reused from a cached layer of an earlier
 * build of the same commit, the image's BUILD_ID named one random id and `.next/static` held only
 * another; browsers got 404 for `/_next/static/<id>/_buildManifest.js`, `_ssgManifest.js` and
 * `_clientMiddlewareManifest.js`, while every page still answered 200.
 *
 * The fixture mirrors the real tree's shape: a BUILD_ID, a build-manifest.json whose
 * `lowPriorityFiles` name the per-id manifests and whose `pages`/`rootMainFiles` name chunks, and
 * a `static/` dir. The gate was also run against the real images: exit 1 on the inconsistent one
 * (the three per-id manifests missing, all 1197 chunks present), exit 0 on a consistent one.
 */

const SCRIPT = join(process.cwd(), 'scripts/ci/assert-next-static-matches-build.mjs');

function run(root: string) {
  return spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' });
}

const CHUNKS = ['static/chunks/0f1e2d3c4b5a6978.js', 'static/chunks/9a8b7c6d5e4f3021.js'];

function write(root: string, rel: string, content = '') {
  const p = join(root, '.next', rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

/**
 * `serverId` goes into BUILD_ID and the build manifest; `staticId` names the directory under
 * `static/`. Equal ids are a consistent image; different ids are the incident.
 */
function makeTree(
  root: string,
  {
    serverId,
    staticId,
    staticChunks = CHUNKS,
    manifest,
  }: { serverId: string; staticId: string; staticChunks?: string[]; manifest?: unknown }
) {
  write(root, 'BUILD_ID', `${serverId}\n`);
  write(
    root,
    'build-manifest.json',
    JSON.stringify(
      manifest ?? {
        pages: { '/_app': [CHUNKS[0]] },
        rootMainFiles: [CHUNKS[1]],
        lowPriorityFiles: [
          `static/${serverId}/_buildManifest.js`,
          `static/${serverId}/_ssgManifest.js`,
          `static/${serverId}/_clientMiddlewareManifest.js`,
        ],
      }
    )
  );
  for (const f of ['_buildManifest.js', '_ssgManifest.js', '_clientMiddlewareManifest.js']) {
    write(root, `static/${staticId}/${f}`, '/* manifest */');
  }
  for (const c of staticChunks) write(root, c, '/* chunk */');
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'next-static-matches-build-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('scripts/ci/assert-next-static-matches-build.mjs', () => {
  it('is red when the static dir is from a different build than BUILD_ID', () => {
    const root = join(dir, 'mixed');
    makeTree(root, { serverId: 'serverBuildId123', staticId: 'staticBuildId456' });

    const res = run(root);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('missing  static/serverBuildId123/_buildManifest.js');
    expect(res.stderr).toContain('missing  static/serverBuildId123/_ssgManifest.js');
    expect(res.stderr).toContain('missing  static/serverBuildId123/_clientMiddlewareManifest.js');
    expect(res.stderr).toContain('FAIL: 3 static file(s)');
  });

  it('is green on a consistent tree', () => {
    const root = join(dir, 'consistent');
    makeTree(root, { serverId: 'sameBuildId789', staticId: 'sameBuildId789' });

    const res = run(root);

    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    // Positive control: it counted the five manifest entries rather than finding nothing to check.
    expect(res.stdout).toContain('static files    : 5 referenced by the server build');
    expect(res.stdout).toContain('OK: static/sameBuildId789/_buildManifest.js');
  });

  it('is red when the ids agree but a referenced chunk is missing (a deterministic id cannot hide a mix)', () => {
    const root = join(dir, 'chunk-missing');
    makeTree(root, {
      serverId: 'sameBuildIdABC',
      staticId: 'sameBuildIdABC',
      staticChunks: [CHUNKS[0]],
    });

    const res = run(root);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`missing  ${CHUNKS[1]}`);
    expect(res.stderr).toContain('FAIL: 1 static file(s)');
  });

  it('checks _buildManifest.js even when the manifest does not list it', () => {
    const root = join(dir, 'unlisted');
    makeTree(root, {
      serverId: 'serverIdDEF',
      staticId: 'otherIdGHI',
      manifest: { pages: { '/_app': [CHUNKS[0]] }, rootMainFiles: [CHUNKS[1]] },
    });

    const res = run(root);

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('missing  static/serverIdDEF/_buildManifest.js');
  });

  describe('exits 2 (never 0) when it cannot observe its input', () => {
    it('no BUILD_ID', () => {
      const root = join(dir, 'no-build-id');
      mkdirSync(join(root, '.next'), { recursive: true });
      const res = run(root);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('BUILD_ID');
    });

    it('no build-manifest.json', () => {
      const root = join(dir, 'no-manifest');
      write(root, 'BUILD_ID', 'someIdJKL');
      const res = run(root);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('build-manifest.json');
    });

    it('a manifest that names no static file', () => {
      const root = join(dir, 'empty-manifest');
      makeTree(root, { serverId: 'idMNO', staticId: 'idMNO', manifest: { pages: {} } });
      const res = run(root);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('names no static/ file');
    });
  });
});
