import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Read at import by db.ts and per call by the orchestrator client. A pinned dev token keeps the
// route off the DB and Redis, so only the two HTTP services below are faked.
vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: 'postgres://unused@127.0.0.1:1/unused',
    ORCHESTRATOR_MODE: 'dev',
    ORCHESTRATOR_ACCESS_TOKEN: 'pinned',
    ORCHESTRATOR_ENDPOINT: 'https://orchestrator.test',
    CIVITAI_URL: 'https://civitai.test',
  });
});

const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal('fetch', fetchMock);
afterEach(() => fetchMock.mockReset());

let POST: typeof import('./+server')['POST'];
beforeAll(async () => {
  ({ POST } = await import('./+server'));
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const version = {
  id: 20,
  name: 'v2.0',
  modelId: 10,
  air: 'urn:air:sdxl:checkpoint:civitai:10@20',
  baseModel: 'ZImageTurbo',
  model: { name: 'Lanternfall XL', type: 'Checkpoint' },
  files: [
    { id: 2, sizeKB: 6_000_000, primary: true, metadata: { format: 'SafeTensor', fp: 'fp16' } },
  ],
};

const workflow = (output: Record<string, unknown>) => ({
  id: 'wf1',
  status: 'succeeded',
  metadata: {
    modelVersionId: 20,
    modelId: 10,
    modelName: 'Lanternfall XL',
    versionName: 'v2.0',
    sourceSizeKB: 1,
  },
  steps: [
    {
      $type: 'modelQuantization',
      status: 'succeeded',
      input: { format: 'fp8' },
      output: { model: output },
    },
  ],
});

/** Fakes the orchestrator and the main app; returns the paths each was asked for. */
function serve(opts: {
  model: Record<string, unknown>;
  version?: number | Record<string, unknown>;
  allowed?: boolean;
  failing?: 'permission' | 'blob' | 'gone';
}) {
  const asked: string[] = [];
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    asked.push(`${url.host}${url.pathname}`);
    if (url.host === 'orchestrator.test') {
      if (url.pathname.includes('blob'))
        return opts.failing === 'blob'
          ? json({ detail: 'down' }, 500)
          : opts.failing === 'gone'
          ? json({ detail: 'not found' }, 404)
          : json({ url: 'https://files.test/q.safetensors' });
      return json(workflow(opts.model));
    }
    if (url.pathname.startsWith('/api/v1/model-versions/'))
      return opts.version === 404
        ? json({ error: 'Model not found' }, 404)
        : json({ ...version, ...(typeof opts.version === 'object' ? opts.version : {}) });
    if (url.pathname === '/api/v1/permissions/check') {
      // Only Download is the right question for a download; anything else fails loudly.
      if (opts.failing === 'permission' || url.searchParams.get('permission') !== 'Download')
        return json({ error: 'boom' }, 500);
      return json({ 20: opts.allowed ?? true });
    }
    return json({ error: 'unexpected' }, 500);
  });
  return asked;
}

async function download() {
  const event = { params: { id: 'wf1' }, locals: { user: { id: 5 }, devPreview: false } };
  try {
    const res = await POST(event as unknown as Parameters<typeof POST>[0]);
    return { status: res.status, body: await res.json() };
  } catch (err) {
    const e = err as { status?: number };
    if (typeof e.status !== 'number') throw err;
    return { status: e.status, body: null };
  }
}

const ready = { id: 'b1', available: true };
const askedForBlob = (asked: string[]) => asked.some((p) => p.includes('blob'));

// The rule pinned here, "a quant is downloadable only while its source is", is stated in
// civitai/civitai#12396 under "Download needs access to the source".
describe('POST /api/quants/[id]/download', () => {
  it('returns a fresh url for a ready quant the user may still download', async () => {
    serve({ model: ready });
    await expect(download()).resolves.toMatchObject({
      status: 200,
      body: {
        url: 'https://files.test/q.safetensors',
        notice: {
          before: expect.stringContaining('converted from the original fp16 to fp8.'),
          license: { name: 'Apache 2.0' },
          filePath: '/licenses/z-image-LICENSE.txt',
        },
      },
    });
  });

  it('still serves a paid quant of a base model that new quants are refused for', async () => {
    serve({ model: ready, version: { baseModel: 'SDXL 1.0' } });
    await expect(download()).resolves.toEqual({
      status: 200,
      body: { url: 'https://files.test/q.safetensors', notice: null },
    });
  });

  it('refuses when the user can no longer see the source version', async () => {
    const asked = serve({ model: ready, version: 404 });
    await expect(download()).resolves.toMatchObject({ status: 403 });
    expect(askedForBlob(asked)).toBe(false);
  });

  it('refuses when the main app no longer lets the user have the source', async () => {
    const asked = serve({ model: ready, allowed: false });
    await expect(download()).resolves.toMatchObject({ status: 403 });
    expect(askedForBlob(asked)).toBe(false);
  });

  it('still serves a quant whose source is no longer quantizable', async () => {
    const fp8 = [
      { id: 2, sizeKB: 1, primary: true, metadata: { format: 'SafeTensor', fp: 'fp8' } },
    ];
    serve({ model: ready, version: { files: fp8 } });
    await expect(download()).resolves.toMatchObject({ status: 200 });
  });

  it('answers 502, never a url, when the access check fails', async () => {
    const asked = serve({ model: ready, failing: 'permission' });
    await expect(download()).resolves.toMatchObject({ status: 502 });
    expect(askedForBlob(asked)).toBe(false);
  });

  it('answers 502 when the orchestrator cannot refresh the file', async () => {
    serve({ model: ready, failing: 'blob' });
    await expect(download()).resolves.toMatchObject({ status: 502 });
  });

  it('answers 410 when the orchestrator no longer has the file', async () => {
    serve({ model: ready, failing: 'gone' });
    await expect(download()).resolves.toMatchObject({ status: 410 });
  });

  it('refuses a blocked quant', async () => {
    serve({ model: { id: 'b1', available: true, blockedReason: 'policy' } });
    await expect(download()).resolves.toMatchObject({ status: 403 });
  });

  it('answers 410 for an expired quant', async () => {
    serve({ model: { id: 'b1', available: false } });
    await expect(download()).resolves.toMatchObject({ status: 410 });
  });
});
