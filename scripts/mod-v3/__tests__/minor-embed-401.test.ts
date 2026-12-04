import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { spawn } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';

// Desk, 2026-12-04: a 401 mid-run must stop the run (exit 1) and leave the batch's ids `pending`, so they are
// never re-sent, and the token the orchestrator echoes must not reach the log.
const script = resolve(__dirname, '../minor-embed.ts');
// Absolute, because the child runs with a temp cwd that has no node_modules.
const tsx = pathToFileURL(createRequire(script).resolve('tsx')).href;
const ECHOED = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

// The step marker is a fixed 'D:/...' path; off Windows that resolves under the child's cwd, so the test runs in
// a temp dir with no override the script would have to honour. On Windows it would be the desk's real marker.
describe.skipIf(process.platform === 'win32')('minor-embed on a 401', () => {
  it('stops with exit 1, the batch left pending, and the echoed token redacted', async () => {
    const db = await PGlite.create();
    await db.exec(`CREATE TABLE "Image" (id int, url text, type text);
      INSERT INTO "Image" VALUES (11, 'a/b.jpeg', 'image'), (12, 'c/d.jpeg', 'image');`);
    const pg = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
    await pg.start();
    const pgPort = (pg as unknown as { server: { address(): AddressInfo } }).server.address().port;
    cleanup.push(async () => {
      await pg.stop();
      await db.close();
    });

    let posts = 0;
    const orch = createServer((req, res) => {
      if (req.method === 'POST') posts++;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized', token: ECHOED }));
    });
    await new Promise<void>((r) => orch.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => orch.close(() => r())));

    const dir = mkdtempSync(join(tmpdir(), 'minor-embed-401-'));
    cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'sets.csv'), 'imageId,set\n11,eval\n12,train\n');
    const out = join(dir, 'vectors');
    mkdirSync(join(dir, 'D:/mod-v3-minor/work'), { recursive: true });
    const marker = join(dir, 'D:/mod-v3-minor/work/diag-steps.json');

    const run = (outDir: string) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          tsx,
          script,
          ...['--sets', join(dir, 'sets.csv'), '--out', outDir, '--token-env', 'TEST_TOKEN'],
          ...['--max-steps', '3', '--sleep-ms', '0'],
        ],
        {
          cwd: dir,
          env: {
            NODE_ENV: 'test',
            PATH: process.env.PATH,
            TEST_TOKEN: 'static-test-token',
            DATABASE_URL: `postgres://postgres@127.0.0.1:${pgPort}/postgres?sslmode=disable`,
            ORCHESTRATOR_ENDPOINT: `http://127.0.0.1:${(orch.address() as AddressInfo).port}`,
            NEXT_PUBLIC_IMAGE_LOCATION: 'https://images.invalid',
          },
        }
      );
      let err = '';
      child.stderr.on('data', (chunk) => (err += chunk));
      return new Promise<[unknown, string]>((done) =>
        child.on('exit', (code) => done([code, err]))
      );
    };
    const [status, stderr] = await run(out);

    expect(stderr).toContain('STOPPED: HTTP 401 POST');
    expect(status).toBe(1);
    expect(posts).toBe(1);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe(
      'imageId,status\n11,pending\n12,pending\n'
    );
    expect(JSON.parse(readFileSync(join(out, 'sent.json'), 'utf8'))).toEqual({ sent: 2 });
    expect(stderr).not.toContain(ECHOED);
    // Seeded at 1 (the first probe's step) plus this batch of 2.
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ steps: 3 });

    // SEC, 2026-12-04: a fresh --out has an empty sent.json, and must still be refused by the marker.
    const [again, againErr] = await run(join(dir, 'fresh-out'));
    expect(againErr).toContain('3 steps already sent by this build');
    expect(again).toBe(1);
    expect(posts).toBe(1);
  }, 60_000);
});

describe('minor-embed step limit', () => {
  // Desk, 2026-12-04: the diagnostic build may never send more than 3 steps, whatever the command says.
  it('refuses a --max-steps over the build limit before reading anything', async () => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        script,
        '--sets',
        '/nonexistent.csv',
        '--out',
        '/nonexistent',
        '--max-steps',
        '4',
      ],
      {
        env: {
          NODE_ENV: 'test',
          PATH: process.env.PATH,
          DATABASE_URL: 'postgres://none:1/x',
          NEXT_PUBLIC_IMAGE_LOCATION: 'https://images.invalid',
        },
      }
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const status = await new Promise((done) => child.on('exit', done));
    expect(stderr).toContain("--max-steps 4 is over this build's 3-step limit");
    expect(status).toBe(1);
  }, 60_000);
});
