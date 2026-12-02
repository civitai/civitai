import { browser } from '$app/environment';
import { env } from '$env/dynamic/public';
import { HubConnectionBuilder, HttpTransportType, type HubConnection } from '@microsoft/signalr';
import type { PressSignals } from '$lib/press';

// One SignalR connection per tab, opened by /play and kept for the life of the tab. Best effort: /play works the same without
// it, so every failure here is silent.

type Handler = (payload: unknown) => void;

const handlers = new Map<string, Set<Handler>>();
const bound = new Set<string>();
const topics = new Map<string, number>();
// The hub stops sending a topic to a connection whose last subscribe is older than this, its topic expiry, and says
// nothing when it does; renewing well inside it keeps the topic flowing.
const TOPIC_EXPIRY_MS = 90_000;
const TOPIC_KEEP_ALIVE_MS = 50_000;
// When the hub last confirmed each topic on the current connection; `topics` is only what was asked for.
const confirmed = new Map<string, number>();
// Subscribes the hub has not answered yet, by when they were asked: a renewal does not queue behind a slow hub.
const pending = new Map<string, number>();
// Bumped when the hub may have dropped its subscriptions (reconnecting, close). SignalR keeps the same HubConnection across
// an automatic reconnect, so a subscribe still pending from before it is told apart by its epoch, not its connection.
let epoch = 0;
let connection: HubConnection | null = null;

function bind(conn: HubConnection, event: string) {
  if (bound.has(event)) return;
  bound.add(event);
  conn.on(event, (payload: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(payload);
  });
}

async function fetchToken(): Promise<string> {
  const res = await fetch('/api/signals-token');
  if (!res.ok) throw new Error('signals token request failed');
  const { accessToken } = (await res.json()) as { accessToken?: string | null };
  if (!accessToken) throw new Error('no signals access token');
  return accessToken;
}

const invoke = (method: 'subscribe' | 'unsubscribe', topic: string) => {
  if (connection?.state !== 'Connected') return;
  const asked = epoch;
  if (method === 'subscribe') pending.set(topic, Date.now());
  const settled = () => {
    if (asked === epoch) pending.delete(topic);
  };
  connection.invoke(method, topic).then(() => {
    settled();
    // A confirmation that lands after the topic was left, or after a reconnect or close since it was asked, does not count.
    if (method === 'subscribe' && topics.has(topic) && asked === epoch)
      confirmed.set(topic, Date.now());
  }, settled);
};

// A subscribe the hub never answered is given up on after an expiry, or its topic would never be renewed again.
const awaitingHub = (topic: string) =>
  Date.now() - (pending.get(topic) ?? -Infinity) < TOPIC_EXPIRY_MS;

const renew = () => {
  for (const topic of topics.keys()) if (!awaitingHub(topic)) invoke('subscribe', topic);
};

/** Opens the connection once; a no-op on the server or without `PUBLIC_SIGNALS_ENDPOINT`. */
export function connectSignals() {
  if (!browser || connection) return;
  const endpoint = env.PUBLIC_SIGNALS_ENDPOINT?.replace(/\/+$/, '');
  if (!endpoint) return;

  const conn = new HubConnectionBuilder()
    .withUrl(`${endpoint}/hub`, {
      accessTokenFactory: fetchToken,
      // With skipNegotiation the WebSocket transport asks for a token on every (re)start, so an expired one is re-minted.
      skipNegotiation: true,
      transport: HttpTransportType.WebSockets,
    })
    // Every retry mints a token: a sub-second schedule would hammer the token route.
    .withAutomaticReconnect([0, 2, 10, 18, 30, 45, 60, 90].map((seconds) => seconds * 1000))
    .build();
  connection = conn;
  for (const event of handlers.keys()) bind(conn, event);
  // Topic subscriptions live on the hub's side of the connection, so a reconnected one asks for them again.
  const resubscribe = () => {
    for (const topic of topics.keys()) invoke('subscribe', topic);
  };
  const dropSubscriptions = () => {
    epoch += 1;
    confirmed.clear();
    pending.clear();
  };
  const keepAlive = setInterval(renew, TOPIC_KEEP_ALIVE_MS);
  // Browsers may run a hidden tab's timers as rarely as once a minute, so it can come back with its topics expired.
  const onVisible = () => {
    if (document.visibilityState === 'visible') renew();
  };
  document.addEventListener('visibilitychange', onVisible);
  conn.onreconnecting(dropSubscriptions);
  conn.onreconnected(resubscribe);
  // A connection that failed to open, or gave up reconnecting, is forgotten so the next /play visit tries again.
  const forget = () => {
    if (connection === conn) {
      connection = null;
      bound.clear();
      dropSubscriptions();
      clearInterval(keepAlive);
      document.removeEventListener('visibilitychange', onVisible);
    }
  };
  conn.onclose(forget);
  conn.start().then(resubscribe, forget);
}

/** Subscribes to a named event; returns an unsubscribe. Safe before `connectSignals()`: it binds when the connection opens. */
export function onSignal(event: string, handler: Handler): () => void {
  let set = handlers.get(event);
  if (!set) {
    set = new Set();
    handlers.set(event, set);
    if (connection) bind(connection, event);
  }
  set.add(handler);
  return () => set.delete(handler);
}

/** Joins a topic for as long as the returned function is not called; counted, so two callers can share one topic. */
export function joinTopic(topic: string): () => void {
  const count = (topics.get(topic) ?? 0) + 1;
  topics.set(topic, count);
  if (count === 1) invoke('subscribe', topic);
  let left = false;
  return () => {
    if (left) return;
    left = true;
    const remaining = (topics.get(topic) ?? 1) - 1;
    if (remaining > 0) return void topics.set(topic, remaining);
    topics.delete(topic);
    confirmed.delete(topic);
    invoke('unsubscribe', topic);
  };
}

/** The connection right now: open, and every one of `wanted` confirmed by the hub (never true for no topics). */
export function signalsAt(wanted: readonly string[]): PressSignals {
  const connected = connection?.state === 'Connected';
  const subscribed =
    connected &&
    wanted.length > 0 &&
    wanted.every((topic) => Date.now() - (confirmed.get(topic) ?? -Infinity) < TOPIC_EXPIRY_MS);
  return { connected, subscribed };
}
