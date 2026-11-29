import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GenerationVideoRefusal,
  stageGenerationOutputVideo,
  VIDEO_STAGE_PART_BYTES,
  type VideoStore,
} from '~/server/services/generation-output-video';

const URL_ = 'https://orchestration.civitai.com/v2/consumer/blobs/v.mp4';
const MP4_HEAD = new Uint8Array([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0,
]);
const KNOWN = { width: 1280, height: 720, duration: 5 };

/** A response body that yields `chunks` one read at a time. */
function respond(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status: 200, headers }))
  );
}

function memoryStore(overrides: Partial<VideoStore> = {}) {
  const calls = { parts: [] as number[], aborted: 0, removed: [] as string[], completed: 0 };
  const store: VideoStore = {
    start: async () => ({ key: '00000000-0000-4000-8000-000000000001', uploadId: 'u' }),
    part: async ({ body, partNumber }) => {
      calls.parts.push(body.byteLength);
      return `etag-${partNumber}`;
    },
    complete: async ({ key }) => {
      calls.completed += 1;
      return { key, backend: 'b' as never };
    },
    abort: async () => void (calls.aborted += 1),
    remove: async (key) => void calls.removed.push(key),
    check: async (_key, known) =>
      known?.duration
        ? { ok: true, width: 1280, height: 720, duration: known.duration }
        : { ok: false, reason: 'unverified' },
    ...overrides,
  };
  return { store, calls };
}

const bytes = (n: number) => new Uint8Array(n);

afterEach(() => vi.unstubAllGlobals());

describe('stageGenerationOutputVideo', () => {
  it('streams the body in parts no smaller than the store needs, and records the size', async () => {
    const total = VIDEO_STAGE_PART_BYTES * 2 + 1000;
    respond([
      MP4_HEAD,
      bytes(VIDEO_STAGE_PART_BYTES),
      bytes(VIDEO_STAGE_PART_BYTES),
      bytes(1000 - MP4_HEAD.length),
    ]);
    const { store, calls } = memoryStore();
    const staged = await stageGenerationOutputVideo({ videoUrl: URL_, known: KNOWN, store });
    expect(staged.metadata).toEqual({ size: total, width: 1280, height: 720, duration: 5 });
    expect(staged.mimeType).toBe('video/mp4');
    // Every part but the last is at least the part size; together they are the whole file.
    expect(calls.parts.slice(0, -1).every((n) => n >= VIDEO_STAGE_PART_BYTES)).toBe(true);
    expect(calls.parts.reduce((a, b) => a + b, 0)).toBe(total);
    expect(calls.completed).toBe(1);
  });

  it('refuses a body over the cap and aborts what it started', async () => {
    respond([MP4_HEAD, bytes(VIDEO_STAGE_PART_BYTES), bytes(VIDEO_STAGE_PART_BYTES)]);
    const { store, calls } = memoryStore();
    await expect(
      stageGenerationOutputVideo({
        videoUrl: URL_,
        known: KNOWN,
        store,
        maxBytes: VIDEO_STAGE_PART_BYTES + 100,
      })
    ).rejects.toMatchObject({ reason: 'too-large' });
    expect(calls.aborted).toBe(1);
    expect(calls.completed).toBe(0);
  });

  it('refuses a declared oversize before storing anything', async () => {
    respond([MP4_HEAD], { 'content-length': String(10_000) });
    const start = vi.fn();
    const { store } = memoryStore({ start });
    await expect(
      stageGenerationOutputVideo({ videoUrl: URL_, known: KNOWN, store, maxBytes: 5_000 })
    ).rejects.toMatchObject({ reason: 'too-large' });
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses bytes that are not a video', async () => {
    respond([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...bytes(20)])]);
    const { store, calls } = memoryStore();
    await expect(
      stageGenerationOutputVideo({ videoUrl: URL_, known: KNOWN, store })
    ).rejects.toBeInstanceOf(GenerationVideoRefusal);
    expect(calls.parts).toEqual([]);
  });

  it('deletes a stored video it could not check, and says so', async () => {
    respond([MP4_HEAD, bytes(100)]);
    const { store, calls } = memoryStore();
    await expect(stageGenerationOutputVideo({ videoUrl: URL_, store })).rejects.toMatchObject({
      reason: 'video-unverified',
    });
    expect(calls.removed).toEqual(['00000000-0000-4000-8000-000000000001']);
  });

  it('deletes a stored video over the upload limits, and refuses it', async () => {
    respond([MP4_HEAD, bytes(100)]);
    const { store, calls } = memoryStore({ check: async () => ({ ok: false, reason: 'limits' }) });
    await expect(
      stageGenerationOutputVideo({ videoUrl: URL_, known: KNOWN, store })
    ).rejects.toMatchObject({ reason: 'video-limits' });
    expect(calls.removed).toEqual(['00000000-0000-4000-8000-000000000001']);
  });

  it('never fetches an off-allowlist host', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      stageGenerationOutputVideo({
        videoUrl: 'https://example.com/v.mp4',
        store: memoryStore().store,
      })
    ).rejects.toThrow('allowed generation host');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
