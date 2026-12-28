import { afterEach, describe, expect, it, vi } from 'vitest';
import { mayQuantize, readVersion, shareQuant } from './main-app-api';

const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal('fetch', fetchMock);
afterEach(() => fetchMock.mockReset());

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const askedPermission = (call: number) =>
  new URL(String(fetchMock.mock.calls[call]![0])).searchParams.get('permission');

describe('readVersion', () => {
  it('reads a 404 as a version the user cannot see', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Model not found' }, 404));
    await expect(readVersion('t', 20)).resolves.toBeNull();
  });

  it('throws on a rejected token rather than calling the version missing', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Unauthorized' }, 401));
    await expect(readVersion('t', 20)).rejects.toThrow('401');
  });
});

describe('mayQuantize', () => {
  it('uses the Quantize answer when the main app gives one', async () => {
    fetchMock.mockResolvedValueOnce(json({ 20: false }));
    await expect(mayQuantize('t', 5, 20)).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(askedPermission(0)).toBe('Quantize');
  });

  it('asks for Download when the main app does not know Quantize yet', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ error: 'bad' }, 400))
      .mockResolvedValueOnce(json({ 20: true }));
    await expect(mayQuantize('t', 5, 20)).resolves.toBe(true);
    expect(askedPermission(1)).toBe('Download');
  });

  it('denies when the answer leaves the version out', async () => {
    fetchMock.mockResolvedValueOnce(json({ 21: true }));
    await expect(mayQuantize('t', 5, 20)).resolves.toBe(false);
  });

  it('throws rather than allowing when the check fails', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 500));
    await expect(mayQuantize('t', 5, 20)).rejects.toThrow();
  });
});

describe('shareQuant', () => {
  it('posts the workflow as the user and returns the new id', async () => {
    fetchMock.mockResolvedValueOnce(json({ id: 7 }));
    await expect(shareQuant('t', 'wf1')).resolves.toEqual({ ok: true, id: 7 });
    const init = fetchMock.mock.calls[0]![1]!;
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer t');
    expect(JSON.parse(String(init.body))).toEqual({ workflowId: 'wf1' });
  });

  it('passes the server conflict message through', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Already shared by @tidewright.' }, 409));
    await expect(shareQuant('t', 'wf1')).resolves.toEqual({
      ok: false,
      status: 409,
      error: 'Already shared by @tidewright.',
    });
  });

  it('passes through a service refusal that carries only a message', async () => {
    fetchMock.mockResolvedValueOnce(json({ message: 'Sharing quants is not available' }, 403));
    await expect(shareQuant('t', 'wf1')).resolves.toEqual({
      ok: false,
      status: 403,
      error: 'Sharing quants is not available',
    });
  });

  it('reads a missing share route as not available yet', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Not found', { status: 404 }));
    await expect(shareQuant('t', 'wf1')).resolves.toMatchObject({
      ok: false,
      error: "Sharing isn't available yet.",
    });
  });
});
