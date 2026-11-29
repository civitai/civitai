import { describe, expect, it } from 'vitest';
import {
  SequentialReader,
  SizeMismatchError,
} from '~/components/EdgeMedia/seamless-loop/sequential-reader';

const SIZE = 4 * 1024 * 1024;
const byteAt = (i: number) => i % 251;
const bytes = (from: number, to: number) =>
  Uint8Array.from({ length: to - from }, (_, k) => byteAt(from + k));

type Request = {
  range: string;
  push: (data: Uint8Array) => void;
  end: () => void;
  fail: () => void;
};

/**
 * The network: each request gets a body the test feeds by hand. `contentLength` is what the
 * response claims; a range answer serves its bytes at once.
 */
function fakeNetwork({ contentLength }: { contentLength?: (from: number) => number } = {}) {
  const requests: Request[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('Range') ?? '';
    const [, startText, endText] = /bytes=(\d+)-(\d*)/.exec(range) ?? [];
    const start = Number(startText);
    if (endText) {
      const end = Number(endText) + 1;
      return new Response(bytes(start, end), {
        status: 206,
        headers: { 'Content-Length': String(end - start) },
      });
    }
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    init?.signal?.addEventListener('abort', () =>
      controller.error(new DOMException('aborted', 'AbortError'))
    );
    requests.push({
      range,
      push: (data) => controller.enqueue(data),
      end: () => controller.close(),
      fail: () => controller.error(new TypeError('network error')),
    });
    return new Response(body, {
      status: 206,
      headers: { 'Content-Length': String(contentLength?.(start) ?? SIZE - start) },
    });
  }) as typeof fetch;
  return { fetchFn, requests };
}

const nextTick = () => new Promise((r) => setTimeout(r, 0));

describe('the seamless player sequential reader', () => {
  it('answers a read once the download reaches it, from the one download', async () => {
    const { fetchFn, requests } = fakeNetwork();
    const reader = new SequentialReader('https://cdn/v.mp4', SIZE, fetchFn);
    reader.start();
    await nextTick();

    let answered: Uint8Array | null = null;
    void reader.read(100, 200).then((data) => (answered = data));
    requests[0].push(bytes(0, 150));
    await nextTick();
    expect(answered).toBeNull();

    requests[0].push(bytes(150, 300));
    await nextTick();
    expect(answered).toEqual(bytes(100, 200));
    expect(requests).toHaveLength(1);
    reader.dispose();
  });

  it('serves a read far ahead of the download by its own request, and goes on downloading', async () => {
    const { fetchFn, requests } = fakeNetwork();
    const reader = new SequentialReader('https://cdn/v.mp4', SIZE, fetchFn);
    reader.start();
    await nextTick();
    requests[0].push(bytes(0, 1000));
    await nextTick();

    const tail = await reader.read(SIZE - 100, SIZE);
    expect(tail).toEqual(bytes(SIZE - 100, SIZE));
    await nextTick();
    // The main download stepped aside for it and carries on from the next byte.
    expect(requests.map((r) => r.range)).toEqual(['bytes=0-', 'bytes=1000-']);
    reader.dispose();
  });

  it('stays stopped when released while a far read is out', async () => {
    const { fetchFn, requests } = fakeNetwork();
    const reader = new SequentialReader('https://cdn/v.mp4', SIZE, fetchFn);
    reader.start();
    await nextTick();
    requests[0].push(bytes(0, 1000));
    await nextTick();

    const tail = reader.read(SIZE - 100, SIZE);
    // The slide is released (the registry pauses its reader) before the far read returns.
    reader.pause();
    expect(await tail).toEqual(bytes(SIZE - 100, SIZE));
    await nextTick();
    expect(requests.map((r) => r.range)).toEqual(['bytes=0-']);
    reader.dispose();
  });

  it('fails every read when the response is not the stored size', async () => {
    const { fetchFn } = fakeNetwork({ contentLength: () => SIZE + 1 });
    const reader = new SequentialReader('https://cdn/v.mp4', SIZE, fetchFn);
    reader.start();
    await expect(reader.read(0, 10)).rejects.toBeInstanceOf(SizeMismatchError);
  });

  it('resumes a dropped download from the next byte', async () => {
    const { fetchFn, requests } = fakeNetwork();
    const reader = new SequentialReader('https://cdn/v.mp4', SIZE, fetchFn);
    reader.start();
    await nextTick();
    requests[0].push(bytes(0, 5000));
    await nextTick();
    requests[0].fail();

    // The retry waits out its backoff (500 ms for the first attempt).
    for (let i = 0; i < 60 && requests.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    expect(requests.map((r) => r.range)).toEqual(['bytes=0-', 'bytes=5000-']);

    const read = reader.read(4990, 5010);
    requests[1].push(bytes(5000, 6000));
    expect(await read).toEqual(bytes(4990, 5010));
    reader.dispose();
  });
});
