/**
 * Every error a node-level connection emits is counted by kind, through the real node-redis client
 * built by createCacheRedis / createSysRedis, against in-process fake servers (no Redis needed).
 * A byte the decoder does not recognise must count as `decode`; a connection reset as
 * `connection`.
 */
import {
  ClientClosedError,
  ClientOfflineError,
  ConnectionTimeoutError,
  DisconnectsClientError,
  ErrorReply,
  ReconnectStrategyError,
  SocketClosedUnexpectedlyError,
  SocketTimeoutError,
} from 'redis';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createCacheRedis, createSysRedis } from '../client';
import { classifyRedisClientError } from '../client-errors';
import {
  array,
  bulk,
  startFakeRespServer,
  type FakeRespConnection,
} from './helpers/fake-resp-server';

type Labels = { client: string; node: string; kind: string };

// A type byte RESP does not define. Followed by more bytes: the decoder defers the type of a
// chunk's last byte to the next chunk.
const MALFORMED_REPLY = '?malformed\r\n';

let recorded: Labels[] = [];
let throwFromCounter = false;
const noopMetric = {
  inc: () => undefined,
  dec: () => undefined,
  observe: () => undefined,
  set: () => undefined,
};

function installMetrics() {
  (globalThis as any).__civitaiRedisMetrics = new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === 'redisClientErrorCounter'
          ? {
              inc: (labels: Labels) => {
                if (throwFromCounter) throw new Error('counter failure');
                recorded.push(labels);
              },
            }
          : prop === 'then'
          ? undefined
          : { ...noopMetric, labels: () => noopMetric },
    }
  );
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  recorded = [];
  throwFromCounter = false;
  delete (globalThis as any).__civitaiRedisMetrics;
});

beforeAll(() => {
  process.env.REDIS_URL ??= 'redis://127.0.0.1:6379';
  process.env.REDIS_SYS_URL ??= 'redis://127.0.0.1:6379';
});

async function waitFor<T>(fn: () => T | undefined | false, what: string, ms = 4000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const count = (kind: string) => recorded.filter((l) => l.kind === kind).length;

async function startCluster(logs: string[] = []) {
  const discovery = new Set<FakeRespConnection>();
  let port = 0;
  // Connections opened after the slot map was first served: the node connections.
  let firstNodeConnIndex: number | undefined;
  const server = await startFakeRespServer((cmd, conn) => {
    const name = cmd.join(' ').toUpperCase();
    if (name === 'CLUSTER SLOTS') {
      discovery.add(conn);
      firstNodeConnIndex ??= server.connections.length;
      return `*1\r\n*3\r\n:0\r\n:16383\r\n*2\r\n${bulk('127.0.0.1')}:${port}\r\n`;
    }
    if (name === 'PING') return '+PONG\r\n';
    return '+OK\r\n';
  });
  port = server.port;
  cleanups.push(() => server.close());
  const client = createCacheRedis({
    url: `redis://127.0.0.1:${port}`,
    cluster: true,
    clusterSelfHealEnabled: false,
    log: (msg: string) => void logs.push(msg),
  });
  cleanups.push(() => (client as any).destroy?.());
  // A node connection opens after discovery has the slot map. Picking any connection that has
  // not (yet) asked for it would race the discovery connection's own handshake.
  const nodeConn = await waitFor(
    () =>
      firstNodeConnIndex !== undefined &&
      server.connections
        .slice(firstNodeConnIndex)
        .find((c) => !discovery.has(c) && c.commands.length > 0),
    'a cluster node connection'
  );
  await new Promise((r) => setTimeout(r, 50));
  return { port, nodeConn };
}

describe('cluster client', () => {
  it('counts an unknown reply type as decode and a reset as connection', async () => {
    installMetrics();
    const { port, nodeConn } = await startCluster();

    nodeConn.socket.write(MALFORMED_REPLY);
    await waitFor(() => count('decode') > 0, 'a decode count');
    expect(recorded).toContainEqual({
      client: 'cluster',
      node: `127.0.0.1:${port}`,
      kind: 'decode',
    });

    nodeConn.socket.resetAndDestroy();
    await waitFor(() => count('connection') > 0, 'a connection count');
    expect(count('decode')).toBe(1);
  });

  it('a throwing counter neither escapes the socket handler nor stops the log line', async () => {
    installMetrics();
    throwFromCounter = true;
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => void uncaught.push(e);
    process.prependListener('uncaughtException', onUncaught);
    cleanups.push(() => process.off('uncaughtException', onUncaught));

    const logs: string[] = [];
    const { nodeConn } = await startCluster(logs);
    nodeConn.socket.write(MALFORMED_REPLY);

    await waitFor(
      () => logs.some((l) => l.startsWith('Redis client error') && l.includes('kind=decode')),
      'the decode log line'
    );
    expect(uncaught).toEqual([]);
  });
});

describe('single-node client', () => {
  it('counts a malformed reply as decode, labelled as a cache client', async () => {
    installMetrics();
    const server = await startFakeRespServer((cmd) =>
      cmd[0].toUpperCase() === 'PING' ? '+PONG\r\n' : '+OK\r\n'
    );
    cleanups.push(() => server.close());
    const client = createCacheRedis({ url: `redis://127.0.0.1:${server.port}`, cluster: false });
    cleanups.push(() => (client as any).destroy?.());

    const conn = await waitFor(
      () => server.connections.find((c) => c.commands.length > 0),
      'a connection'
    );
    await new Promise((r) => setTimeout(r, 50));

    conn.socket.write(MALFORMED_REPLY);
    await waitFor(() => count('decode') > 0, 'a decode count');
    expect(recorded).toContainEqual({
      client: 'cache',
      node: `127.0.0.1:${server.port}`,
      kind: 'decode',
    });
  });
});

describe('sentinel client', () => {
  it('counts the master connection errors by their unwrapped cause', async () => {
    installMetrics();
    const master = await startFakeRespServer((cmd) =>
      cmd[0].toUpperCase() === 'PING' ? '+PONG\r\n' : '+OK\r\n'
    );
    cleanups.push(() => master.close());
    const sentinel = await startFakeRespServer((cmd) => {
      const [c, sub] = cmd.map((s) => s.toUpperCase());
      if (c === 'SENTINEL' && sub === 'MASTER') {
        return array(
          [
            'name',
            'mymaster',
            'ip',
            '127.0.0.1',
            'port',
            String(master.port),
            'flags',
            'master',
          ].map(bulk)
        );
      }
      if (c === 'SENTINEL') return '*0\r\n';
      if (c === 'PSUBSCRIBE') {
        return cmd
          .slice(1)
          .map((p, i) => array([bulk('psubscribe'), bulk(p), `:${i + 1}\r\n`]))
          .join('');
      }
      if (c === 'PING') return '+PONG\r\n';
      return '+OK\r\n';
    });
    cleanups.push(() => sentinel.close());

    const client = createSysRedis({
      sysUrl: `redis://127.0.0.1:${master.port}`,
      sysSentinels: `127.0.0.1:${sentinel.port}`,
      sysSentinelName: 'mymaster',
      sysSelfHealEnabled: false,
    });
    cleanups.push(() => (client as any).destroy?.());

    const masterConn = await waitFor(
      () => master.connections.find((c) => c.commands.length > 0),
      'a master connection'
    );
    await new Promise((r) => setTimeout(r, 50));

    masterConn.socket.write(MALFORMED_REPLY);
    await waitFor(() => count('decode') > 0, 'a decode count');
    expect(recorded).toContainEqual({
      client: 'sys',
      node: `127.0.0.1:${master.port}`,
      kind: 'decode',
    });

    masterConn.socket.resetAndDestroy();
    await waitFor(() => count('connection') > 0, 'a connection count');
    expect(count('decode')).toBe(1);
  });
});

describe('classifyRedisClientError', () => {
  it("recognises the installed client's own connection errors", () => {
    const reset = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
      syscall: 'read',
    });
    for (const err of [
      new ConnectionTimeoutError(),
      new SocketTimeoutError(10_000),
      new SocketClosedUnexpectedlyError(),
      new ClientClosedError(),
      new ClientOfflineError(),
      new DisconnectsClientError(),
      new ReconnectStrategyError(new Error('gave up'), reset),
      reset,
    ]) {
      expect(classifyRedisClientError(err), err.message).toBe('connection');
    }
  });

  it('an oversized string is decode; a server error reply is unknown', () => {
    const tooLong = Object.assign(
      new Error('Cannot create a string longer than 0x1fffffe8 characters'),
      {
        code: 'ERR_STRING_TOO_LONG',
      }
    );
    expect(classifyRedisClientError(tooLong)).toBe('decode');
    expect(classifyRedisClientError(new ErrorReply('ERR something'))).toBe('unknown');
  });
});
