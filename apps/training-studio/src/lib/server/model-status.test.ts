import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mainAppCustomModelTrainable, mainAppModelLive } from './model-status';

const mainApp = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

beforeEach(() => {
  vi.stubEnv('CIVITAI_URL', 'https://civitai.test');
  vi.stubGlobal('fetch', mainApp);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  mainApp.mockReset();
});

describe('mainAppModelLive', () => {
  it('asks the main app as the user and returns its answer', async () => {
    mainApp.mockResolvedValue(Response.json({ live: false }));
    await expect(mainAppModelLive('session=abc')(77)).resolves.toBe(false);
    const [url, init] = mainApp.mock.calls[0]!;
    expect(url).toBe('https://civitai.test/api/training-studio/model-status?id=77');
    expect(new Headers(init.headers).get('cookie')).toBe('session=abc');
  });

  it("asks about the run's own version when it has one", async () => {
    mainApp.mockResolvedValue(Response.json({ live: false }));
    await expect(mainAppModelLive('session=abc')(77, 770)).resolves.toBe(false);
    expect(mainApp.mock.calls[0]![0]).toBe(
      'https://civitai.test/api/training-studio/model-status?id=77&versionId=770'
    );
  });

  // Decision: no answer is not "deleted". The run page keeps the link on a rejection, so a failed
  // check must reject rather than resolve false.
  it.each([
    ['an error status', () => new Response('down', { status: 503 })],
    ['a body without an answer', () => Response.json({})],
  ])('rejects on %s', async (_label, answer) => {
    mainApp.mockResolvedValue(answer());
    await expect(mainAppModelLive('session=abc')(77)).rejects.toThrow();
  });
});

describe('mainAppCustomModelTrainable', () => {
  it('asks the main app about the version as the user and returns its answer', async () => {
    mainApp.mockResolvedValue(Response.json({ trainable: false }));
    await expect(mainAppCustomModelTrainable('session=abc')(42)).resolves.toBe(false);
    const [url, init] = mainApp.mock.calls[0]!;
    expect(url).toBe('https://civitai.test/api/training-studio/model-status?customVersionId=42');
    expect(new Headers(init.headers).get('cookie')).toBe('session=abc');
  });

  // An older main app reads the query as a missing model id; that must not block every custom base.
  it('lets the submit through when the main app does not know the question', async () => {
    mainApp.mockResolvedValue(Response.json({ error: 'Invalid model id.' }, { status: 400 }));
    await expect(mainAppCustomModelTrainable('session=abc')(42)).resolves.toBe(true);
  });

  it.each([
    ['an error status', () => new Response('down', { status: 503 })],
    ['a body without an answer', () => Response.json({})],
  ])('rejects on %s', async (_label, answer) => {
    mainApp.mockResolvedValue(answer());
    await expect(mainAppCustomModelTrainable('session=abc')(42)).rejects.toThrow();
  });
});
