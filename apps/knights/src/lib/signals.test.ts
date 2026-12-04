import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A stand-in for the SignalR hub connection: the WebSocket is the process boundary.
type Deferred = { resolve: () => void; reject: (error: Error) => void };
const hub = vi.hoisted(() => {
  const state = {
    state: 'Disconnected' as string,
    invokes: [] as { method: string; topic: string; call: Deferred }[],
    reconnecting: [] as (() => void)[],
    reconnected: [] as (() => void)[],
    close: [] as (() => void)[],
    start: null as Deferred | null,
  };
  const connection = {
    get state() {
      return state.state;
    },
    on: () => undefined,
    invoke: (method: string, topic: string) =>
      new Promise<void>((resolve, reject) => {
        state.invokes.push({ method, topic, call: { resolve, reject } });
      }),
    onreconnecting: (fn: () => void) => state.reconnecting.push(fn),
    onreconnected: (fn: () => void) => state.reconnected.push(fn),
    onclose: (fn: () => void) => state.close.push(fn),
    start: () =>
      new Promise<void>((resolve, reject) => {
        state.start = { resolve, reject };
      }),
  };
  return { state, connection };
});
vi.mock('@microsoft/signalr', () => {
  class HubConnectionBuilder {
    withUrl() {
      return this;
    }
    withAutomaticReconnect() {
      return this;
    }
    build() {
      return hub.connection;
    }
  }
  return { HubConnectionBuilder, HttpTransportType: { WebSockets: 1 } };
});
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$env/dynamic/public', () => ({
  env: { PUBLIC_SIGNALS_ENDPOINT: 'https://signals.test' },
}));

const flush = () => new Promise((done) => setTimeout(done, 0));

let signals: typeof import('./signals');
// The tab, for its visibility; a new one per test, so no earlier test's listener hears its events.
let page: EventTarget & { visibilityState: string };

beforeEach(async () => {
  vi.resetModules();
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('document', page);
  Object.assign(hub.state, {
    state: 'Disconnected',
    invokes: [],
    reconnecting: [],
    reconnected: [],
    close: [],
    start: null,
  });
  signals = await import('./signals');
});

async function open() {
  signals.connectSignals();
  hub.state.state = 'Connected';
  hub.state.start!.resolve();
  await flush();
}

const answer = async (method: string, topic: string) => {
  for (const call of hub.state.invokes.filter((c) => c.method === method && c.topic === topic)) {
    call.call.resolve();
  }
  await flush();
};

describe('signalsAt', () => {
  it('counts a topic as subscribed only once the hub confirms it', async () => {
    const leave = signals.joinTopic('knights-queue:Knight');
    await open();

    expect(signals.signalsAt(['knights-queue:Knight'])).toEqual({
      connected: true,
      subscribed: false,
    });
    await answer('subscribe', 'knights-queue:Knight');
    expect(signals.signalsAt(['knights-queue:Knight'])).toEqual({
      connected: true,
      subscribed: true,
    });
    leave();
  });

  it('needs every topic asked about to be confirmed', async () => {
    signals.joinTopic('knights-queue:Knight');
    signals.joinTopic('knights-queue:Templar');
    await open();
    await answer('subscribe', 'knights-queue:Knight');

    expect(signals.signalsAt(['knights-queue:Knight', 'knights-queue:Templar']).subscribed).toBe(
      false
    );
    await answer('subscribe', 'knights-queue:Templar');
    expect(signals.signalsAt(['knights-queue:Knight', 'knights-queue:Templar']).subscribed).toBe(
      true
    );
  });

  it('forgets every confirmation while reconnecting, and counts them again as the hub re-confirms', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();
    await answer('subscribe', 'knights-queue:Knight');

    hub.state.state = 'Reconnecting';
    hub.state.reconnecting.forEach((fn) => fn());
    expect(signals.signalsAt(['knights-queue:Knight'])).toEqual({
      connected: false,
      subscribed: false,
    });

    hub.state.state = 'Connected';
    hub.state.reconnected.forEach((fn) => fn());
    expect(signals.signalsAt(['knights-queue:Knight']).subscribed).toBe(false);
    await answer('subscribe', 'knights-queue:Knight');
    expect(signals.signalsAt(['knights-queue:Knight'])).toEqual({
      connected: true,
      subscribed: true,
    });
  });

  it('forgets every confirmation when the connection closes', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();
    await answer('subscribe', 'knights-queue:Knight');

    hub.state.state = 'Disconnected';
    hub.state.close.forEach((fn) => fn());
    expect(signals.signalsAt(['knights-queue:Knight'])).toEqual({
      connected: false,
      subscribed: false,
    });
  });

  it('drops a topic once it is left, and ignores a confirmation that arrives after leaving', async () => {
    const leave = signals.joinTopic('knights-queue:Knight');
    await open();
    await answer('subscribe', 'knights-queue:Knight');
    leave();
    expect(signals.signalsAt(['knights-queue:Knight']).subscribed).toBe(false);

    const leaveAgain = signals.joinTopic('knights-queue:Templar');
    leaveAgain();
    await answer('subscribe', 'knights-queue:Templar');
    expect(signals.signalsAt(['knights-queue:Templar']).subscribed).toBe(false);
  });

  it('does not count a subscription the hub refused', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();
    hub.state.invokes.find((c) => c.topic === 'knights-queue:Knight')!.call.reject(new Error('no'));
    await flush();
    expect(signals.signalsAt(['knights-queue:Knight']).subscribed).toBe(false);
  });

  it('ignores a confirmation asked for before a reconnect, and counts the one asked for after it', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();
    const before = hub.state.invokes.find((c) => c.topic === 'knights-queue:Knight')!;

    hub.state.state = 'Reconnecting';
    hub.state.reconnecting.forEach((fn) => fn());
    hub.state.state = 'Connected';
    hub.state.reconnected.forEach((fn) => fn());
    before.call.resolve();
    await flush();
    expect(signals.signalsAt(['knights-queue:Knight']).subscribed).toBe(false);

    hub.state.invokes.at(-1)!.call.resolve();
    await flush();
    expect(signals.signalsAt(['knights-queue:Knight']).subscribed).toBe(true);
  });

  it('never reports subscribed when there is no topic to wait on', async () => {
    await open();
    expect(signals.signalsAt([])).toEqual({ connected: true, subscribed: false });
  });

  it('reports not connected before the connection opens', () => {
    signals.joinTopic('knights-queue:Knight');
    expect(signals.signalsAt(['knights-queue:Knight'])).toEqual({
      connected: false,
      subscribed: false,
    });
  });
});

// Rule and interval: TOPIC_EXPIRY_MS in signals.ts.
describe('topic keep-alive', () => {
  const subscribes = (topic: string) =>
    hub.state.invokes.filter((c) => c.method === 'subscribe' && c.topic === topic).length;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => vi.useRealTimers());

  it('subscribes again to every joined topic before the hub expires it', async () => {
    signals.joinTopic('knights-queue:Knight');
    signals.joinTopic('knights-queue:Templar');
    await open();
    await answer('subscribe', 'knights-queue:Knight');
    await answer('subscribe', 'knights-queue:Templar');

    vi.advanceTimersByTime(50_000);
    expect(subscribes('knights-queue:Knight')).toBe(2);
    expect(subscribes('knights-queue:Templar')).toBe(2);
  });

  it('does not pile a renewal onto a subscribe the hub has not answered yet', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();

    vi.advanceTimersByTime(50_000);
    expect(subscribes('knights-queue:Knight')).toBe(1);
  });

  it('gives up on a subscribe the hub never answers once it is older than the expiry', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();

    vi.advanceTimersByTime(50_000);
    expect(subscribes('knights-queue:Knight')).toBe(1);
    vi.advanceTimersByTime(50_000);
    expect(subscribes('knights-queue:Knight')).toBe(2);
  });

  it('renews on the next tick after the hub refuses a subscribe', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();
    hub.state.invokes[0].call.reject(new Error('no'));
    await flush();

    vi.advanceTimersByTime(50_000);
    expect(subscribes('knights-queue:Knight')).toBe(2);
  });

  it('stops counting a topic as subscribed once its last confirmation is older than the expiry', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();
    await answer('subscribe', 'knights-queue:Knight');

    hub.state.state = 'Reconnecting'; // no renewal goes out, so none can be confirmed
    vi.advanceTimersByTime(89_000);
    hub.state.state = 'Connected';
    expect(signals.signalsAt(['knights-queue:Knight']).subscribed).toBe(true);
    vi.advanceTimersByTime(2_000);
    expect(signals.signalsAt(['knights-queue:Knight']).subscribed).toBe(false);
  });

  it('keeps a renewed topic subscribed past the first expiry', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();
    await answer('subscribe', 'knights-queue:Knight');

    vi.advanceTimersByTime(50_000);
    await answer('subscribe', 'knights-queue:Knight');
    vi.advanceTimersByTime(50_000);
    expect(subscribes('knights-queue:Knight')).toBe(3);
    expect(signals.signalsAt(['knights-queue:Knight']).subscribed).toBe(true);
  });

  it('subscribes again at once when a hidden tab is shown, since hidden tabs throttle the timer', async () => {
    signals.joinTopic('knights-queue:Knight');
    await open();
    await answer('subscribe', 'knights-queue:Knight');

    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    expect(subscribes('knights-queue:Knight')).toBe(1);
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    expect(subscribes('knights-queue:Knight')).toBe(2);
  });
});
