import { describe, expect, it, vi } from 'vitest';

const refreshBlob = vi.fn();
vi.mock('@civitai/orchestration-client', () => ({
  createCivitaiClient: () => ({ interceptors: { response: { use: () => undefined } } }),
  refreshBlob: (...args: unknown[]) => refreshBlob(...args),
}));

import { elementBackend, type StudioElementHost } from './backend';
import { AutoLabelRefusedError } from '$lib/autolabel-errors';

function host(
  checkTrainingText?: StudioElementHost['checkTrainingText'],
  studioServer?: StudioElementHost['studioServer']
): StudioElementHost {
  return {
    getOrchestratorToken: async () => 'token',
    checkTrainingText,
    studioServer,
    config: { orchestratorEndpoint: 'https://orchestrator.example' },
    hrefFor: () => '/',
    navigate: async () => undefined,
  };
}

const edit = {
  prompt: 'make it red',
  imageUrl: 'https://blob.example/a.png',
  currencies: ['green'],
};
const suggest = {
  beforeUrl: 'https://blob.example/a.png',
  afterUrl: 'https://blob.example/b.png',
  currencies: ['green'],
};

// The paid calls never use the browser's orchestrator token: no token minted means nothing was sent
// to the orchestrator from here.
describe('elementBackend paid helpers go through the Studio server', () => {
  const paid = [
    {
      name: 'editImageSubmit',
      run: (b: ReturnType<typeof elementBackend>) => b.editImageSubmit(edit),
      reply: { workflowId: 'wf-edit' },
      path: '/api/edit-image',
      body: edit,
      result: { workflowId: 'wf-edit' },
    },
    {
      name: 'suggestSubmit',
      run: (b: ReturnType<typeof elementBackend>) => b.suggestSubmit(suggest),
      reply: { workflowId: 'wf-suggest' },
      path: '/api/suggest-instruction',
      body: suggest,
      result: { workflowId: 'wf-suggest' },
    },
    {
      name: 'epochArchive',
      run: (b: ReturnType<typeof elementBackend>) => b.epochArchive('wf 1', 'weights'),
      reply: [{ url: 'https://blob.example/a.zip', entryCount: 2 }],
      path: '/api/epoch-archive?id=wf+1&kind=weights',
      body: {},
      result: [{ url: 'https://blob.example/a.zip', entryCount: 2 }],
    },
  ];

  it.each(paid)('$name posts to $path and mints no orchestrator token', async (c) => {
    const studioServer = vi.fn(async () => Response.json(c.reply));
    const getOrchestratorToken = vi.fn(async () => 'token');
    const backend = elementBackend({ ...host(undefined, studioServer), getOrchestratorToken });
    await expect(c.run(backend)).resolves.toEqual(c.result);
    expect(studioServer).toHaveBeenCalledTimes(1);
    const [path, init] = studioServer.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe(c.path);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual(c.body);
    expect(getOrchestratorToken).not.toHaveBeenCalled();
  });

  it.each(paid)('$name refuses on a host without studioServer, sending nothing', async (c) => {
    const getOrchestratorToken = vi.fn(async () => 'token');
    const backend = elementBackend({ ...host(async () => ({ ok: true })), getOrchestratorToken });
    await expect(c.run(backend)).rejects.toThrow(/unavailable on this page/);
    expect(getOrchestratorToken).not.toHaveBeenCalled();
  });

  it("shows the server's reason for a refused edit prompt", async () => {
    const studioServer = async () =>
      Response.json({ message: 'That prompt is not allowed.' }, { status: 400 });
    await expect(
      elementBackend(host(undefined, studioServer)).editImageSubmit(edit)
    ).rejects.toThrow('That prompt is not allowed.');
  });
});

describe('elementBackend auto-label payer', () => {
  const items = [{ key: 'a.png', mediaUrl: 'https://blob.example/a.png' }];

  it('never submits with the user token when the host offers no system-paid path', async () => {
    const getOrchestratorToken = vi.fn(async () => 'user-token');
    const backend = elementBackend({ ...host(), getOrchestratorToken });
    await expect(backend.autoLabelSubmit(items, 'tag', 'image')).rejects.toBeInstanceOf(
      AutoLabelRefusedError
    );
    await expect(backend.autoLabelSubmit(items, 'tag', 'image')).rejects.toThrow(/unavailable/);
    expect(getOrchestratorToken).not.toHaveBeenCalled();
  });

  it("uses the host's auto-label when it offers one", async () => {
    const autoLabelSubmit = vi.fn(async () => ({ workflowId: 'wf-sys' }));
    const getOrchestratorToken = vi.fn(async () => 'user-token');
    const backend = elementBackend({ ...host(), getOrchestratorToken, autoLabelSubmit });
    await expect(backend.autoLabelSubmit(items, 'tag', 'image')).resolves.toEqual({
      workflowId: 'wf-sys',
    });
    expect(autoLabelSubmit).toHaveBeenCalledWith(items, 'tag', 'image');
    expect(getOrchestratorToken).not.toHaveBeenCalled();
  });
});

describe('elementBackend modelLive', () => {
  it("answers with the host's check", async () => {
    const modelLive = vi.fn(async () => false);
    await expect(elementBackend({ ...host(), modelLive }).modelLive(77, 770)).resolves.toBe(false);
    expect(modelLive).toHaveBeenCalledWith(77, 770);
  });

  it('keeps the link on a host without the hook', async () => {
    await expect(elementBackend(host()).modelLive(77)).resolves.toBe(true);
  });
});

describe('elementBackend keep training', () => {
  it('sends the Studio server the continuation', async () => {
    const studioServer = vi.fn(async () => Response.json({ workflowId: 'wf-next' }));
    await expect(
      elementBackend(host(undefined, studioServer)).continueRun('wf', 1, 2, ['blue'], 0)
    ).resolves.toBe('wf-next');
    const [path, init] = studioServer.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe('/api/continue-training');
    expect(JSON.parse(String(init.body))).toEqual({
      workflowId: 'wf',
      fromEpoch: 1,
      addEpochs: 2,
      currencies: ['blue'],
      matureCount: 0,
    });
  });

  it("turns the server's reprice refusal into the mature count", async () => {
    const studioServer = async () =>
      Response.json({ message: 'm', matureCount: 3 }, { status: 409 });
    await expect(
      elementBackend(host(undefined, studioServer)).continueRun('wf', 1, 2, ['green'], 0)
    ).rejects.toMatchObject({ matureCount: 3 });
  });

  it("shows the host's reason for a refusal it made before forwarding", async () => {
    const studioServer = async () =>
      Response.json({ error: 'Verify your email address to do this' }, { status: 403 });
    const backend = elementBackend(host(undefined, studioServer));
    await expect(backend.continueRun('wf', 1, 2, ['green'], 0)).rejects.toThrow(
      'Verify your email address to do this'
    );
    await expect(backend.continueQuote('wf', 1, 2, ['green'])).rejects.toThrow(
      'Verify your email address to do this'
    );
  });

  it('prices and starts nothing on a host page without the Studio server', async () => {
    const backend = elementBackend(host(async () => ({ ok: true })));
    await expect(backend.continueQuote('wf', 1, 2, ['green'])).rejects.toThrow(/unavailable/);
    await expect(backend.continueRun('wf', 1, 2, ['green'], 0)).rejects.toThrow(/unavailable/);
    expect(backend.datasetRating).toBeUndefined();
  });
});

// Mature-content gating of the user's own dataset (Foreman task fxc18t3srpq8; Blue-paid restriction
// from #9439): a run whose mature content is restricted serves a mature dataset item as the blocked
// placeholder, so only civitai.red (`buzzMode: 'yellow'`) reads outside the run.
describe('elementBackend datasetBlob: unblurred dataset only on the yellow domain', () => {
  const runUrl = 'https://orchestrator.example/v2/consumer/blobs/ABC123.png?workflowId=wf-1';
  const signedUrl = 'https://orchestrator.example/v2/consumer/blobs/ABC123.png?sig=s';
  const air = 'urn:air:other:other:civitai-r2:blob@ABC123.png';
  const elementHost = (buzzMode?: 'yellow' | 'green'): StudioElementHost => ({
    ...host(),
    config: { orchestratorEndpoint: 'https://orchestrator.example', buzzMode },
  });

  it('reads the blob itself, outside the run, on the yellow domain', async () => {
    refreshBlob.mockClear();
    refreshBlob.mockResolvedValueOnce({
      data: {
        url: 'https://orchestrator.example/v2/consumer/blobs/ABC123.png?sig=s',
        nsfwLevel: 'x',
      },
    });
    const fetchMock = vi.fn(async () => new Response(new Blob(['raw'], { type: 'image/png' })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { blob, nsfwLevel } = await elementBackend(elementHost('yellow')).datasetBlob(
        air,
        'wf-1'
      );
      expect(await blob.text()).toBe('raw');
      expect(nsfwLevel).toBe('x');
      expect(refreshBlob).toHaveBeenCalledTimes(1);
      expect(refreshBlob.mock.calls[0]![0]).toMatchObject({ path: { blobId: 'ABC123.png' } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(signedUrl);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['the signed URL answers 403', { data: { url: signedUrl } }, 403],
    ['the browser refuses the signed URL', { data: { url: signedUrl } }, 'throw'],
    ['refreshBlob returns no URL', { data: undefined, response: { status: 404 } }, 200],
  ] as const)(
    'falls back to the run read on the yellow domain when %s',
    async (_, reply, signed) => {
      refreshBlob.mockClear();
      refreshBlob.mockResolvedValueOnce(reply);
      const fetchMock = vi.fn(async (url: string) => {
        if (url === signedUrl) {
          if (signed === 'throw') throw new TypeError('Failed to fetch');
          return new Response('<html>denied</html>', { status: signed });
        }
        return new Response(new Blob(['placeholder']));
      });
      vi.stubGlobal('fetch', fetchMock);
      try {
        const { blob } = await elementBackend(elementHost('yellow')).datasetBlob(air, 'wf-1');
        expect(await blob.text()).toBe('placeholder');
        expect(fetchMock).toHaveBeenLastCalledWith(runUrl, {
          headers: { Authorization: 'Bearer token' },
        });
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('rejects with the unavailable message when both reads fail', async () => {
    refreshBlob.mockClear();
    refreshBlob.mockResolvedValueOnce({ data: { url: signedUrl } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 403 }))
    );
    try {
      await expect(elementBackend(elementHost('yellow')).datasetBlob(air, 'wf-1')).rejects.toThrow(
        'Dataset image unavailable (403)'
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([['green' as const], [undefined]])('reads through the run on a %s host', async (mode) => {
    refreshBlob.mockClear();
    const fetchMock = vi.fn(async () => new Response(new Blob(['placeholder'])));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await elementBackend(elementHost(mode)).datasetBlob(air, 'wf-1');
      expect(refreshBlob).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith(runUrl, {
        headers: { Authorization: 'Bearer token' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('elementBackend sampleBlob: always through the run', () => {
  const runUrl = 'https://orchestrator.example/v2/consumer/blobs/S1.png?workflowId=wf-1';
  const sample = 'https://orchestrator.example/v2/consumer/blobs/S1.png?sig=s&exp=x';

  // Samples are generated output: a non-member's mature samples stay blurred on a Blue-paid run, even
  // on the yellow domain where the user's own dataset reads unblurred.
  it.each([['yellow' as const], ['green' as const]])(
    'never reads a sample outside the run on a %s host',
    async (buzzMode) => {
      refreshBlob.mockClear();
      const fetchMock = vi.fn(async () => new Response(new Blob(['placeholder'])));
      vi.stubGlobal('fetch', fetchMock);
      try {
        const blob = await elementBackend({
          ...host(),
          config: { orchestratorEndpoint: 'https://orchestrator.example', buzzMode },
        }).sampleBlob(sample, 'wf-1');
        expect(await blob.text()).toBe('placeholder');
        expect(refreshBlob).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledWith(runUrl, {
          headers: { Authorization: 'Bearer token' },
        });
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );
});
