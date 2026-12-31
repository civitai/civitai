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
let quote: typeof import('../quote/+server')['GET'];
beforeAll(async () => {
  ({ POST } = await import('./+server'));
  ({ GET: quote } = await import('../quote/+server'));
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const version = {
  id: 20,
  name: 'v2.0',
  modelId: 10,
  air: 'urn:air:sdxl:checkpoint:civitai:10@20',
  baseModel: 'SDXL 1.0',
  model: { name: 'Lanternfall XL', type: 'Checkpoint' },
  files: [
    { id: 2, sizeKB: 6_000_000, primary: true, metadata: { format: 'SafeTensor', fp: 'fp16' } },
  ],
};

/**
 * Fakes the orchestrator and the main app. `permission` answers the permission check per permission
 * asked: a boolean, or an HTTP status. Returns whether a workflow was submitted.
 */
function serve(opts: {
  version?: 404 | 503 | Record<string, unknown>;
  permission: Partial<Record<'Quantize' | 'Download', boolean | number>>;
  /** The primary file's weight precision, or the HTTP status its read answers. Defaults to fp16. */
  precision?: string | number;
  /** The orchestrator's answer to the submit, as an HTTP status; a workflow when omitted. */
  orchestrator?: number;
}) {
  const seen = { submitted: false };
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === 'orchestrator.test') {
      seen.submitted = true;
      if (opts.orchestrator) return json({ title: 'orchestrator says no' }, opts.orchestrator);
      return json({
        id: 'wf1',
        status: 'processing',
        steps: [{ $type: 'modelQuantization', status: 'processing', input: { format: 'fp8' } }],
      });
    }
    if (url.pathname.startsWith('/api/v1/model-versions/'))
      return typeof opts.version === 'number'
        ? json({ error: 'Model not found' }, opts.version)
        : json({ ...version, ...opts.version });
    if (url.pathname === '/api/v1/model-files/2/tensor-metadata')
      return typeof opts.precision === 'number'
        ? json({ error: 'no' }, opts.precision)
        : json({ precision: opts.precision ?? 'fp16' });
    if (url.pathname === '/api/v1/permissions/check') {
      const answer = opts.permission[url.searchParams.get('permission') as 'Quantize'];
      if (typeof answer === 'number') return json({ error: 'no' }, answer);
      if (answer === undefined) return json({ error: 'unexpected permission' }, 500);
      return json({ 20: answer });
    }
    return json({ error: 'unexpected' }, 500);
  });
  return seen;
}

async function submit(format = 'fp8') {
  const request = new Request('http://quant.test/api/quants', {
    method: 'POST',
    body: JSON.stringify({ modelVersionId: 20, format }),
  });
  const event = { request, locals: { user: { id: 5 }, devPreview: false } };
  try {
    const res = await POST(event as unknown as Parameters<typeof POST>[0]);
    return { status: res.status };
  } catch (err) {
    const e = err as { status?: number };
    if (typeof e.status !== 'number') throw err;
    return { status: e.status };
  }
}

describe('formats per model family', () => {
  it.each([
    ['SDXL 1.0', ['int8_convrot', 'fp8'], ['int4', 'nvfp4']],
    ['Illustrious', ['int8_convrot', 'fp8'], ['int4', 'nvfp4']],
    ['SD 1.5', ['int8_convrot', 'fp8', 'nvfp4'], ['int4']],
    ['ZImageTurbo', ['int8_convrot', 'fp8', 'nvfp4', 'int4'], []],
    ['Flux.1 D', [], ['int8_convrot', 'fp8', 'nvfp4', 'int4']],
  ])('%s: starts %j, and refuses %j spending nothing', async (baseModel, taken, refused) => {
    for (const format of taken) {
      const seen = serve({ version: { baseModel }, permission: { Quantize: true } });
      expect([format, await submit(format)]).toEqual([format, { status: 200 }]);
      expect(seen.submitted).toBe(true);
    }
    for (const format of refused) {
      const seen = serve({ version: { baseModel }, permission: { Quantize: true } });
      expect([format, await submit(format)]).toEqual([format, { status: 403 }]);
      expect(seen.submitted).toBe(false);
    }
  });

  it('refuses the price of a format it would not start', async () => {
    const seen = serve({ permission: { Quantize: true } });
    const url = new URL('http://quant.test/api/quote?modelVersionId=20&format=int4');
    const event = { url, locals: { user: { id: 5 }, devPreview: false } };
    await expect(
      (async () => quote(event as unknown as Parameters<typeof quote>[0]))()
    ).rejects.toMatchObject({ status: 403 });
    expect(seen.submitted).toBe(false);
  });
});

describe('POST /api/quants', () => {
  it('submits a quant the main app allows', async () => {
    const seen = serve({ permission: { Quantize: true } });
    await expect(submit()).resolves.toEqual({ status: 200 });
    expect(seen.submitted).toBe(true);
  });

  it('asks for Download when the main app does not know Quantize yet', async () => {
    const seen = serve({ permission: { Quantize: 400, Download: true } });
    await expect(submit()).resolves.toEqual({ status: 200 });
    expect(seen.submitted).toBe(true);
  });

  // The main app keeps a paid submit disarmed after a 502, and offers it again after a 422.
  it('answers 422 to an orchestrator refusal, and 502 when the workflow may have been charged', async () => {
    serve({ permission: { Quantize: true }, orchestrator: 400 });
    await expect(submit()).resolves.toEqual({ status: 422 });
    serve({ permission: { Quantize: true }, orchestrator: 503 });
    await expect(submit()).resolves.toEqual({ status: 502 });
  });

  it('refuses, and spends nothing, when the main app says no', async () => {
    const seen = serve({ permission: { Quantize: false } });
    await expect(submit()).resolves.toEqual({ status: 403 });
    expect(seen.submitted).toBe(false);
  });

  it('refuses, and spends nothing, a version the user cannot see', async () => {
    const seen = serve({ version: 404, permission: { Quantize: true } });
    await expect(submit()).resolves.toEqual({ status: 404 });
    expect(seen.submitted).toBe(false);
  });

  // Nothing was submitted, so the main app may offer the paid submit again.
  it('answers a 4xx, and spends nothing, when the main app cannot be read', async () => {
    const seen = serve({ version: 503, permission: { Quantize: true } });
    const { status } = await submit();
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(seen.submitted).toBe(false);
  });

  // The model page's button reads the weights too; `metadata.fp` is a label the uploader can edit.
  it.each([
    ['a missing', { format: 'SafeTensor' }],
    ['a wrong', { format: 'SafeTensor', fp: 'fp8' }],
  ])('takes a full-precision file with %s precision label', async (_label, metadata) => {
    const files = [{ id: 2, sizeKB: 1, primary: true, metadata }];
    const seen = serve({ version: { files }, permission: { Quantize: true } });
    await expect(submit()).resolves.toEqual({ status: 200 });
    expect(seen.submitted).toBe(true);
  });

  it.each([
    ['is already quantized', 'fp8', 403],
    ['has a format with no precision', 400, 403],
    ['header read failed, perhaps for a moment', 422, 424],
    ['could not be read right now', 503, 424],
  ])('refuses, and spends nothing, when the file %s', async (_label, precision, status) => {
    const seen = serve({ precision, permission: { Quantize: true } });
    await expect(submit()).resolves.toEqual({ status });
    expect(seen.submitted).toBe(false);
  });
});
