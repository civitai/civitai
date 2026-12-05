import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { spawn } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { createRequire } from 'module';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { DIAG_MARKER } from '../minor-embed';

const script = resolve(__dirname, '../minor-embed.ts');
// Absolute, because the child runs with a temp cwd that has no node_modules.
const tsx = pathToFileURL(createRequire(script).resolve('tsx')).href;
/** Answers the script's media HEADs in-process, so a test never reaches the real edge. */
const mockHead = pathToFileURL(resolve(__dirname, 'mock-head.mjs')).href;
const ECHOED = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** The public prod image base, as in the apps' .env.example: one path segment. */
const PROD_IMAGE_BASE = 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA';

/** Scanned ids 21-44, for the failure bounds. */
const RANGE = Array.from({ length: 24 }, (_, k) => 21 + k);

type Call = { method?: string; url?: string; body: string };
/** A replica with two images, a fake orchestrator answering with `answer`, and a runner for the script. */
async function harness(
  answer: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  heads: Record<string, number | [number, string]> = {}
) {
  const db = await PGlite.create();
  await db.exec(`CREATE TABLE "Image" (id int, url text, type text, ingestion text);
    INSERT INTO "Image" VALUES (11, 'b.jpeg', 'image', 'Scanned'), (12, 'd.jpeg', 'image', 'Scanned'),
      (13, 'x/y.jpeg', 'image', 'Scanned'), (14, 'f.jpeg', 'image', 'Blocked'), (16, 'g.jpeg', 'image', 'Pending');
    INSERT INTO "Image" SELECT n, 'k' || n || '.jpeg', 'image', 'Scanned' FROM generate_series(21, 44) n;`);
  const pg = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
  await pg.start();
  const pgPort = (pg as unknown as { server: { address(): AddressInfo } }).server.address().port;
  cleanup.push(async () => {
    await pg.stop();
    await db.close();
  });

  const calls: Call[] = [];
  const orch = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, body });
      answer(req, res, body);
    });
  });
  await new Promise<void>((r) => orch.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => orch.close(() => r())));

  const dir = mkdtempSync(join(tmpdir(), 'minor-embed-e2e-'));
  cleanup.push(async () => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'sets.csv'),
    `imageId,set\n11,eval\n12,train\n13,train\n14,train\n15,train\n16,train\n${RANGE.map(
      (n) => `${n},train\n`
    ).join('')}`
  );
  const marker = join(dir, 'work', 'remainder-steps.json');
  mkdirSync(join(dir, 'work'));
  // The desk folder the script requires before sending; on win32 it is the desk's own D: folder.
  const desk = join(dir, dirname(DIAG_MARKER));
  if (process.platform !== 'win32') mkdirSync(desk, { recursive: true });
  // The marker the child would count against without the override: the desk's real one on win32, else under cwd.
  const live = process.platform === 'win32' ? DIAG_MARKER : join(dir, DIAG_MARKER);
  const snapshot = () =>
    existsSync(live) ? `${statSync(live).mtimeMs} ${readFileSync(live, 'utf8')}` : 'absent';
  const before = snapshot();
  cleanup.push(async () => expect(snapshot(), 'the live marker was touched').toBe(before));

  const run = (
    outDir: string,
    onlyIds = '11',
    imageBase = PROD_IMAGE_BASE,
    limits = ['--max-steps', '1'],
    markerPath = marker
  ) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        tsx,
        '--import',
        mockHead,
        script,
        ...['--sets', join(dir, 'sets.csv'), '--out', outDir, '--token-env', 'TEST_TOKEN'],
        ...limits,
        ...['--sleep-ms', '0', '--only-ids', onlyIds],
      ],
      {
        cwd: dir,
        env: {
          NODE_ENV: 'test',
          PATH: process.env.PATH,
          TEST_TOKEN: 'static-test-token',
          DATABASE_URL: `postgres://postgres@127.0.0.1:${pgPort}/postgres?sslmode=disable`,
          ORCHESTRATOR_ENDPOINT: `http://127.0.0.1:${(orch.address() as AddressInfo).port}`,
          NEXT_PUBLIC_IMAGE_LOCATION: imageBase,
          MOCK_HEAD: JSON.stringify(heads),
          MINOR_EMBED_MARKER: markerPath,
        },
      }
    );
    let err = '';
    child.stderr.on('data', (chunk) => (err += chunk));
    return new Promise<[unknown, string]>((done) => child.on('exit', (code) => done([code, err])));
  };
  return { dir, calls, run, marker, live, desk };
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

describe('minor-embed end to end', () => {
  // Desk, 2026-12-04: a 401 mid-run must stop the run (exit 1) and leave the batch's ids `pending`, so they are
  // never re-sent, and the token the orchestrator echoes must not reach the log.
  it('stops on a 401 with exit 1, the batch left pending, and the echoed token redacted', async () => {
    const h = await harness((_req, res) =>
      json(res, 401, { error: 'unauthorized', token: ECHOED })
    );
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out);

    expect(stderr).toContain('STOPPED: HTTP 401 POST');
    expect(status).toBe(1);
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe('imageId,status\n11,pending\n');
    expect(JSON.parse(readFileSync(join(out, 'sent.json'), 'utf8'))).toEqual({ sent: 1 });
    expect(stderr).not.toContain(ECHOED);
    expect(JSON.parse(readFileSync(h.marker, 'utf8'))).toEqual({ steps: 1 });

    // SEC, 2026-12-04: a fresh --out has an empty sent.json, and must still be refused by the marker.
    writeFileSync(h.marker, JSON.stringify({ steps: 7736 }));
    const [again, againErr] = await h.run(join(h.dir, 'fresh-out'));
    expect(againErr).toContain('7736 steps already sent by this build');
    expect(again).toBe(1);
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  }, 60_000);

  // Desk, 2026-12-05: a `pending` row is for a submit whose answer was lost; once the step's outcome is on disk
  // it must go, and a resume must still never re-send a done id.
  it('clears the pending row once the step succeeds, and a resume sends nothing', async () => {
    const h = await harness((_req, res) =>
      json(res, 200, {
        id: 'wf-1',
        status: 'succeeded',
        steps: [{ name: '11', status: 'succeeded', output: { embedding: Array(256).fill(0.5) } }],
      })
    );
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out);
    expect(status).toBe(0);
    expect(stderr).toContain('1/1: 1 ok');
    expect(JSON.parse(h.calls[0].body).ephemeral).toBe(true);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe('imageId,status\n');
    const ids = readFileSync(join(out, 'ids.i32'));
    expect([ids.length, ids.readInt32LE(0)]).toEqual([4, 11]);

    const [again, againErr] = await h.run(out);
    expect(again).toBe(0);
    expect(againErr).toContain('1 done or failed, 0 to go');
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  }, 60_000);

  // Desk, 2026-12-05: clean Scanned ids can fail with no reason. A few failures are recorded and the run goes on;
  // more than 3 in a batch or 20 in a run stops it.
  /** A fake orchestrator that fails the named steps and embeds the rest. */
  const failing = (names: string[]) => (_req: IncomingMessage, res: ServerResponse, body: string) =>
    json(res, 200, {
      id: 'wf',
      status: 'succeeded',
      steps: (JSON.parse(body).steps as { name: string }[]).map(({ name }) =>
        names.includes(name)
          ? { name, status: 'failed' }
          : { name, status: 'succeeded', output: { embedding: Array(256).fill(0.5) } }
      ),
    });
  const ids = (from: number, n: number) => RANGE.slice(from - 21, from - 21 + n).map(String);

  it('records a failed step and goes on to the next batch', async () => {
    const h = await harness(failing(['11']));
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, '11,12', PROD_IMAGE_BASE, [
      ...['--steps', '1', '--max-steps', '2'],
    ]);
    expect(status).toBe(0);
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(2);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe(
      'imageId,status\n11,step-failed:failed\n'
    );
    expect(readFileSync(join(out, 'ids.i32')).length).toBe(4);
    expect(stderr).toContain('step failures: 1');
  }, 60_000);

  it('stops with exit 6 when more than 3 steps fail in one batch', async () => {
    const h = await harness(failing(ids(21, 4)));
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, ids(21, 8).join(','), PROD_IMAGE_BASE, [
      ...['--steps', '4', '--max-steps', '8'],
    ]);
    expect(stderr).toContain('STOPPED on failed steps: 4 of 4 in this batch, 4 in this run');
    expect(status).toBe(6);
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  }, 60_000);

  it('stops with exit 6 once more than 20 steps fail in the run, at most 3 per batch', async () => {
    // 24 ids in batches of 3, every step failing: the 7th batch brings the run to 21.
    const h = await harness(failing(ids(21, 24)));
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, ids(21, 24).join(','), PROD_IMAGE_BASE, [
      ...['--steps', '3', '--max-steps', '24'],
    ]);
    expect(stderr).toContain('STOPPED on failed steps: 3 of 3 in this batch, 21 in this run');
    expect(status).toBe(6);
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(7);
  }, 60_000);

  // SEC, 2026-12-05: an ephemeral workflow that finishes between polls is gone (GET 404). The batch is re-sent
  // once in the run; a second loss stops it, leaving the ids pending until the operator asks with --resend-pending.
  const ok = { id: 'wf-ok', status: 'succeeded' };
  const okSteps = [
    { name: '11', status: 'succeeded', output: { embedding: Array(256).fill(0.5) } },
  ];

  it('re-sends a lost batch once in the run, counting both sends', async () => {
    let posts = 0;
    const h = await harness((req, res) => {
      if (req.method === 'GET') return json(res, 404, {});
      posts++;
      if (posts === 1) return json(res, 200, { id: 'wf-1', status: 'processing' });
      json(res, 200, { ...ok, steps: okSteps });
    });
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, '11', PROD_IMAGE_BASE, ['--max-steps', '2']);
    expect(stderr).toContain(
      'batch lost: ephemeral workflow gone before its result was read (send 1 of 2)'
    );
    expect(status).toBe(0);
    expect(posts).toBe(2);
    expect(JSON.parse(readFileSync(join(out, 'sent.json'), 'utf8'))).toEqual({ sent: 2 });
    expect(JSON.parse(readFileSync(h.marker, 'utf8'))).toEqual({ steps: 2 });
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe('imageId,status\n');
    expect(stderr).toContain('pending ids: 0');
  }, 60_000);

  it('stops with exit 7 on a second loss, and re-sends only under --resend-pending', async () => {
    let posts = 0;
    let lose = true;
    const h = await harness((req, res) => {
      if (req.method === 'GET') return json(res, 404, {});
      posts++;
      if (lose) return json(res, 200, { id: `wf-${posts}`, status: 'processing' });
      json(res, 200, { ...ok, steps: okSteps });
    });
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, '11', PROD_IMAGE_BASE, ['--max-steps', '4']);
    expect(stderr).toContain('STOPPED: 1 ids left pending');
    expect(stderr).toContain('pending ids: 1');
    expect(status).toBe(7);
    expect(posts).toBe(2);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe('imageId,status\n11,pending\n');

    lose = false;
    const [plain, plainErr] = await h.run(out, '11', PROD_IMAGE_BASE, ['--max-steps', '4']);
    expect(plainErr).toContain('0 to go');
    expect(plain).toBe(0);
    expect(posts).toBe(2);

    const [again, againErr] = await h.run(out, '11', PROD_IMAGE_BASE, [
      ...['--max-steps', '4', '--resend-pending'],
    ]);
    expect(again).toBe(0);
    expect(againErr).toContain('pending ids: 0');
    expect(posts).toBe(3);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe('imageId,status\n');
  }, 60_000);

  it('never re-sends a failed id under --resend-pending', async () => {
    const h = await harness((_req, res) => json(res, 500, {}));
    const out = join(h.dir, 'vectors');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'failed.csv'), 'imageId,status\n11,pending\n11,failed\n');
    const [status, stderr] = await h.run(out, '11', PROD_IMAGE_BASE, [
      ...['--max-steps', '2', '--resend-pending'],
    ]);
    expect(stderr).toContain('0 to go');
    expect(status).toBe(0);
    expect(h.calls).toHaveLength(0);
  }, 60_000);

  it('stops a re-send that would pass --max-steps with exit 5, the ids left pending', async () => {
    let posts = 0;
    const h = await harness((req, res) => {
      if (req.method === 'GET') return json(res, 404, {});
      posts++;
      json(res, 200, { id: `wf-${posts}`, status: 'processing' });
    });
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, '11', PROD_IMAGE_BASE, ['--max-steps', '1']);
    expect(stderr).toContain('cap reached: re-send would pass 1. STOPPED: 1 ids left pending');
    expect(status).toBe(5);
    expect(posts).toBe(1);
    expect(JSON.parse(readFileSync(join(out, 'sent.json'), 'utf8'))).toEqual({ sent: 1 });
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe('imageId,status\n11,pending\n');
  }, 60_000);

  // Desk, 2026-12-05: this suite runs on the desk, where DIAG_MARKER is the live step count. Every e2e run counts
  // against a temp marker (the harness also checks the live one after each test); do not drop the override.
  it('counts a sent step in its temp marker, never the live one', async () => {
    const h = await harness((_req, res) => json(res, 500, {}));
    await h.run(join(h.dir, 'vectors'));
    expect(JSON.parse(readFileSync(h.marker, 'utf8'))).toEqual({ steps: 1 });
    if (process.platform !== 'win32') expect(existsSync(h.live)).toBe(false);
  }, 60_000);

  // SEC, 2026-12-05: the temp marker must not lift the desk-only guard; off the desk nothing is sent or counted.
  it.skipIf(process.platform === 'win32')(
    'sends nothing off the desk even with a temp marker',
    async () => {
      const h = await harness((_req, res) => json(res, 500, {}));
      rmSync(h.desk, { recursive: true });
      const [status, stderr] = await h.run(join(h.dir, 'vectors'));
      expect(stderr).toContain('this build sends only from the desk');
      expect(status).toBe(1);
      expect(h.calls).toHaveLength(0);
      expect(existsSync(h.marker)).toBe(false);
    },
    60_000
  );

  it('refuses a marker override outside the temp dir before sending or counting anything', async () => {
    const h = await harness((_req, res) => json(res, 500, {}));
    const outside = resolve(__dirname, 'not-a-marker.json');
    cleanup.push(async () => rmSync(outside, { force: true }));
    const [status, stderr] = await h.run(
      join(h.dir, 'vectors'),
      '11',
      undefined,
      undefined,
      outside
    );
    expect(stderr).toContain('MINOR_EMBED_MARKER is for tests only');
    expect(status).toBe(1);
    expect(h.calls).toHaveLength(0);
    expect(existsSync(outside)).toBe(false);
  }, 60_000);

  // Desk, 2026-12-04: every diag step failed because the base had no path segment, so the url skipped the
  // orchestrator's media cache and the worker's raw fetch 404'd. Such a base must send nothing.
  it('refuses an image base without its path segment before sending or counting anything', async () => {
    const h = await harness((_req, res) => json(res, 500, {}));
    const [status, stderr] = await h.run(join(h.dir, 'vectors'), '11', 'https://image.civitai.com');
    expect(stderr).toContain('3 path segments, need 4');
    expect(status).not.toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(existsSync(h.marker)).toBe(false);
  }, 60_000);

  // SEC, 2026-12-05: one stored key that would go raw is skipped as bad_url; it does not stop the run.
  it('skips a stored key whose url would skip the media cache, sending and counting nothing', async () => {
    const h = await harness((_req, res) => json(res, 500, {}));
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, '13');
    expect(stderr).toContain('1 ids not sent: bad_url 1');
    expect(status).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe('imageId,status\n13,bad_url\n');
    expect(existsSync(h.marker)).toBe(false);
  }, 60_000);

  // Desk, 2026-12-05: every step the full run sent for a Blocked image failed, so only Scanned ids are sent.
  it('sends only Scanned ids, recording the rest without spending a step', async () => {
    const h = await harness((req, res) =>
      json(res, 200, {
        id: 'wf-ok',
        status: 'succeeded',
        steps: [{ name: '11', status: 'succeeded', output: { embedding: Array(256).fill(0.5) } }],
      })
    );
    const out = join(h.dir, 'vectors');
    // One step allowed for a batch of four ids: the cap counts only the id that is sent.
    const [status, stderr] = await h.run(out, '11,14,15,16');
    expect(stderr).toContain(
      '3 ids not sent: skipped-blocked 1, skipped-missing 1, skipped-not-scanned 1'
    );
    expect(status).toBe(0);
    expect(h.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(JSON.parse(h.calls[0].body).steps.map((s: { name: string }) => s.name)).toEqual(['11']);
    expect(JSON.parse(readFileSync(h.marker, 'utf8'))).toEqual({ steps: 1 });
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe(
      'imageId,status\n14,skipped-blocked\n15,skipped-missing\n16,skipped-not-scanned\n'
    );
  }, 60_000);

  // Desk, 2026-12-05: two clean Scanned ids failed because the edge has no media for them (HEAD 404).
  it('skips an id whose media HEAD is 404, spending no step on it', async () => {
    const h = await harness(failing([]), { 'k21.jpeg': 404 });
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, '21,22');
    expect(status).toBe(0);
    expect(JSON.parse(h.calls[0].body).steps.map((s: { name: string }) => s.name)).toEqual(['22']);
    expect(JSON.parse(readFileSync(h.marker, 'utf8'))).toEqual({ steps: 1 });
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe(
      'imageId,status\n21,skipped-no-media\n'
    );
    expect(stderr).toContain('not sent this run: skipped-no-media 1');
  }, 60_000);

  it('does not send an id whose media HEAD is neither 200 nor 404, and records why', async () => {
    const h = await harness(failing([]), { 'k21.jpeg': 503, 'k22.jpeg': 0 });
    const out = join(h.dir, 'vectors');
    const [status] = await h.run(out, '21,22');
    expect(status).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe(
      'imageId,status\n21,skipped-head-503\n22,skipped-head-error\n'
    );
  }, 60_000);

  // Desk, 2026-12-05: the image cacher 301s some variants to a pre-rendered transcode on REDIRECT_HOST. One hop
  // there is followed to check the media; the orchestrator still gets the original url. Ruled by the Lead.
  const B2 = 'https://blobs-b2.civitai.com/file/blobs-managed-public/t21';
  it('follows a 301 to the transcode host and sends the original url, recording host and status', async () => {
    const h = await harness(failing([]), { 'k21.jpeg': [301, B2] });
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, '21');
    expect(status).toBe(0);
    const steps = JSON.parse(h.calls[0].body).steps;
    expect(steps.map((s: { name: string }) => s.name)).toEqual(['21']);
    expect(h.calls[0].body).toContain('k21.jpeg');
    expect(h.calls[0].body).not.toContain('blobs-b2');
    expect(readFileSync(join(out, 'redirects.csv'), 'utf8')).toBe(
      'imageId,host,status\n21,blobs-b2.civitai.com,200\n'
    );
    expect(stderr).not.toContain('t21');
  }, 60_000);

  it('refuses a 301 anywhere else, a second hop, or a target that is not 200', async () => {
    const h = await harness(failing([]), {
      'k21.jpeg': [301, 'https://evil.example/file/blobs-managed-public/t21'],
      'k22.jpeg': [301, 'https://blobs-b2.civitai.com/other/t22'],
      'k23.jpeg': [301, `${B2.slice(0, -3)}t23`],
      t23: [301, `${B2.slice(0, -3)}t23b`],
      'k24.jpeg': [301, `${B2.slice(0, -3)}t24`],
      t24: 404,
    });
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, '21,22,23,24');
    expect(status).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(readFileSync(join(out, 'failed.csv'), 'utf8')).toBe(
      'imageId,status\n21,skipped-head-301\n22,skipped-head-301\n23,skipped-redirect-301\n24,skipped-redirect-404\n'
    );
    expect(readFileSync(join(out, 'redirects.csv'), 'utf8')).toBe(
      'imageId,host,status\n21,evil.example,refused\n22,blobs-b2.civitai.com,refused\n23,blobs-b2.civitai.com,301\n24,blobs-b2.civitai.com,404\n'
    );
    expect(stderr).not.toMatch(/t2[1-4]|other\//);
  }, 60_000);

  it('stops with exit 8 once more than 20 media checks are neither 200 nor 404', async () => {
    const run = ids(21, 21);
    const h = await harness(failing([]), Object.fromEntries(run.map((n) => [`k${n}.jpeg`, 500])));
    const out = join(h.dir, 'vectors');
    const [status, stderr] = await h.run(out, run.join(','), PROD_IMAGE_BASE, [
      ...['--steps', '7', '--max-steps', '21'],
    ]);
    expect(stderr).toContain('STOPPED: 21 media checks gave neither 200 nor 404 in this run');
    expect(status).toBe(8);
    expect(h.calls).toHaveLength(0);
  }, 60_000);
});

describe('minor-embed step limit', () => {
  // Desk, 2026-12-04: the diagnostic build may never send more than 1 step, whatever the command says.
  const start = async (out: string, maxSteps: string) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        script,
        ...['--sets', '/nonexistent.csv', '--out', out],
        '--max-steps',
        maxSteps,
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
    return [status, stderr] as const;
  };

  it('refuses a --max-steps over the build limit before reading anything', async () => {
    const [status, stderr] = await start('/nonexistent', '7737');
    expect(stderr).toContain(
      "--max-steps 7737 less 0 already sent is over this build's 7736-step limit"
    );
    expect(status).toBe(1);
  }, 60_000);

  // Desk, 2026-12-05: the full run resumes in the pilot's out dir, whose sent.json already holds 64. Its
  // --max-steps counts those, so the build limit applies only to what this run may add on top of them.
  it('holds a resumed run to the build limit on top of what its out dir already sent', async () => {
    const out = mkdtempSync(join(tmpdir(), 'minor-embed-resume-'));
    cleanup.push(async () => rmSync(out, { recursive: true, force: true }));
    writeFileSync(join(out, 'sent.json'), JSON.stringify({ sent: 64 }));
    const [over, overErr] = await start(out, '7801');
    expect(overErr).toContain(
      "--max-steps 7801 less 64 already sent is over this build's 7736-step limit"
    );
    expect(over).toBe(1);
    // Past the limit check, the next refusal is the missing endpoint.
    const [, okErr] = await start(out, '7800');
    expect(okErr).not.toContain('step limit');
    expect(okErr).toContain('ORCHESTRATOR_ENDPOINT required');
  }, 60_000);
});
