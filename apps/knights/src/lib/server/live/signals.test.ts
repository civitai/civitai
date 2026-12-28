import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { logToAxiom } = vi.hoisted(() => ({ logToAxiom: vi.fn() }));
const env = vi.hoisted(
  () => ({ SIGNALS_ENDPOINT: 'https://signals.test' } as Record<string, string>)
);
vi.mock('$env/dynamic/private', () => ({ env }));
const stored = vi.hoisted(() => ({ current: {} as { signalsDisabled?: boolean } }));
vi.mock('../settings/runtime', () => ({ storedSettings: async () => stored.current }));
vi.mock('../axiom', () => ({ logToAxiom }));

const { getSignalsAccessToken, sendTopic, sendToUser, signalsEnabled } = await import('./signals');

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  logToAxiom.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

const failure = () => logToAxiom.mock.calls.map(([event]) => event);

describe('signal service failures reach Axiom', () => {
  it('logs a topic send the service refuses, and still never throws', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 503 }));
    await expect(
      sendTopic('knights-queue:Knight', 'knights-queue-drop', {})
    ).resolves.toBeUndefined();
    expect(failure()).toEqual([
      expect.objectContaining({
        type: 'error',
        name: 'knights-live-update-failed',
        details: expect.objectContaining({
          path: '/topics/knights-queue%3AKnight/signals/knights-queue-drop',
          status: 503,
        }),
      }),
    ]);
  });

  it('logs a user send that cannot reach the service', async () => {
    fetchMock.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(sendToUser(7, 'knights-player', {})).resolves.toBeUndefined();
    expect(failure()).toEqual([
      expect.objectContaining({
        type: 'error',
        name: 'knights-live-update-failed',
        details: expect.objectContaining({
          path: '/users/7/signals/knights-player',
          error: 'connect ECONNREFUSED',
        }),
      }),
    ]);
  });

  it('logs a token the service will not mint, and the page gets none', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 500 }));
    expect(await getSignalsAccessToken(7)).toBeNull();
    expect(failure()).toEqual([
      expect.objectContaining({
        type: 'error',
        name: 'knights-live-token-failed',
        details: expect.objectContaining({ userId: 7, status: 500 }),
      }),
    ]);
  });

  it('logs nothing when a send succeeds', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 202 }));
    await sendTopic('knights-queue:Knight', 'knights-queue-drop', {});
    expect(logToAxiom).not.toHaveBeenCalled();
  });
});

describe('the live updates kill switch', () => {
  afterEach(() => {
    stored.current = {};
    delete env.KNIGHTS_SIGNALS_DISABLED;
  });

  it('is on when nothing is stored, and follows the switch saved on the moderator page', async () => {
    expect(await signalsEnabled()).toBe(true);
    stored.current = { signalsDisabled: true };
    expect(await signalsEnabled()).toBe(false);
  });

  it('ignores KNIGHTS_SIGNALS_DISABLED', async () => {
    env.KNIGHTS_SIGNALS_DISABLED = 'true';
    expect(await signalsEnabled()).toBe(true);
  });
});
