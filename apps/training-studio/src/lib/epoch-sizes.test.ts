import { describe, expect, it, vi } from 'vitest';
import { formatBytes, remoteSize } from './epoch-sizes';

const answer = (status: number, headers: Record<string, string>, body: BodyInit | null = null) =>
  vi.fn<typeof fetch>(async () => new Response(body, { status, headers }));

describe('remoteSize', () => {
  it('reads the total from a ranged answer and asks for one byte', async () => {
    const fetchImpl = answer(206, { 'content-range': 'bytes 0-0/145159536' }, 'x');
    expect(await remoteSize('https://blob/a', fetchImpl)).toBe(145159536);
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get('range')).toBe('bytes=0-0');
  });

  it('falls back to the length when the store ignores the range, without reading the body', async () => {
    const cancel = vi.fn(async () => undefined);
    const body = new ReadableStream({ cancel });
    const fetchImpl = answer(200, { 'content-length': '5000' }, body);
    expect(await remoteSize('https://blob/a', fetchImpl)).toBe(5000);
    expect(cancel).toHaveBeenCalled();
  });

  it('is null when the answer names no size', async () => {
    expect(await remoteSize('https://blob/a', answer(403, {}))).toBeNull();
    expect(
      await remoteSize('https://blob/a', answer(206, { 'content-range': 'bytes 0-0/*' }, 'x'))
    ).toBeNull();
  });
});

describe('formatBytes', () => {
  it('labels each scale', () => {
    expect(formatBytes(145159536)).toBe('138.4 MB');
    expect(formatBytes(3 * 1024 ** 3)).toBe('3.00 GB');
    expect(formatBytes(10)).toBe('1 KB');
  });
});
