import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pushError = vi.hoisted(() => vi.fn());
vi.mock('@grafana/faro-web-sdk', () => ({ faro: { api: { pushError } } }));
const showNotification = vi.hoisted(() => vi.fn());
vi.mock('@mantine/notifications', () => ({ showNotification, hideNotification: vi.fn() }));

import { downloadGeneratorImages, notifyGeneratorImportFailures } from '~/utils/generator-import';

const asset = (name: string, type: 'image' | 'video' = 'video') =>
  ({
    url: `https://orchestrator.example.com/signed/${name}.mp4?sig=SECRET`,
    type,
    label: name,
  } as never);

describe('downloadGeneratorImages', () => {
  beforeEach(() => {
    pushError.mockClear();
    showNotification.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports a failed download instead of silently dropping it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/ok')) return new Response(new Blob(['v'], { type: 'video/mp4' }));
        if (url.includes('/expired')) return new Response('denied', { status: 403 });
        throw new TypeError('network error');
      })
    );

    const { files, failedCount } = await downloadGeneratorImages([
      asset('ok'),
      asset('expired'),
      asset('offline'),
    ]);

    expect(files).toHaveLength(1);
    expect(files[0].file.type).toBe('video/mp4');
    expect(failedCount).toBe(2);
    expect(pushError).toHaveBeenCalledTimes(2);
    const [, options] = pushError.mock.calls[0];
    expect(options.type).toBe('orchestrator_media_fetch_failed');
    // Host only: the path and query carry a signed token.
    expect(JSON.stringify(options)).not.toContain('SECRET');
    expect(options.context.host).toBe('orchestrator.example.com');
  });

  it('still names an image as a jpg import, and keeps its generator output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Blob(['i'], { type: 'image/png' })))
    );
    const generatedOutput = { workflowId: 'wf-1', blobId: 'blob-1' };
    const { files } = await downloadGeneratorImages([
      { ...(asset('pic', 'image') as object), generatedOutput } as never,
    ]);

    expect(files[0].file.name).toMatch(/^generator_import_\d+_0\.jpg$/);
    expect(files[0].file.type).toBe('image/png');
    expect(files[0].generatedOutput).toEqual(generatedOutput);
  });
});

describe('notifyGeneratorImportFailures', () => {
  beforeEach(() => showNotification.mockClear());

  it('stays quiet when nothing failed', () => {
    notifyGeneratorImportFailures(0);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it.each([
    [1, "1 file from the generator didn't load"],
    [2, "2 files from the generator didn't load"],
  ])('says how many failed (%i)', (count, title) => {
    notifyGeneratorImportFailures(count);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0][0].title).toBe(title);
  });
});
