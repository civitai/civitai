import type { Server } from 'node:http';
import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { Adapter, Change, Entity } from '~/server/registry-adapter/protocol';
import { createRegistryServer } from '~/server/registry-adapter/serve';

/**
 * Backpressure over a socket that does not take a write at once, as a kernel with a full send
 * buffer does. From Node 24.22 an `http` response decides `write()`'s return value in BYTES, while
 * a socket counts a string it is handed in CHARACTERS (`decodeStrings: false`). A non-ASCII frame
 * over the response's high-water mark in bytes but under the socket's in characters makes the
 * response answer `false` while the socket never asks for a drain, so the response's 'drain'
 * never fires: a stream waiting on it stalls until the next write (the 15 s heartbeat) or ends
 * with `slow_consumer`. A loopback socket rarely shows it; this one completes every write a turn
 * of the event loop later, so it does every time.
 */

const APPS = 'urn:schema:apps.civitai.com:app@v1';
/** 40 000 characters and 80 000 bytes: over 64 KiB in bytes, under it in characters. */
const NON_ASCII = 'é'.repeat(40_000);
const ENTITIES = 6;
const SLOW_CONSUMER_MS = 3_000;

function entity(i: number): Entity {
  return {
    urn: `urn:apps.civitai.com:app/doc-${i}`,
    schemas: [APPS],
    rev: `rev-${i}`,
    body: { text: NON_ASCII },
  };
}

const SNAPSHOT = Array.from({ length: ENTITIES }, (_, i) => entity(i));

async function* noChanges(): AsyncGenerator<Change> {
  yield* [];
}

const adapter: Adapter = {
  namespace: 'apps.civitai.com',
  serves: (schema) => schema === APPS,
  // eslint-disable-next-line local-rules/no-unbounded-paging-fake -- a snapshot is one call, not a page loop
  snapshot: async () => ({ cursor: 'c1.snapshot-cursor', entities: SNAPSHOT }),
  changes: async () => noChanges(),
};

/**
 * Feeds `server` one request over a socket stand-in that, like `net.Socket`, keeps strings as
 * strings (`decodeStrings: false`) and finishes each write asynchronously. Resolves once the
 * response ends, with what was written and how long it took.
 */
function inject(server: Server, path: string) {
  const chunks: (string | Buffer)[] = [];
  const started = Date.now();
  return new Promise<{ text: string; ms: number; nonAsciiStrings: number }>((resolve) => {
    let finished = false;
    // On `end` the response ends the socket; on `slow_consumer` it destroys it.
    const finish = () => {
      if (finished) return;
      finished = true;
      const text = Buffer.concat(
        chunks.map((c) => (typeof c === 'string' ? Buffer.from(c, 'utf8') : c))
      ).toString('utf8');
      const nonAsciiStrings = chunks.filter(
        (c) => typeof c === 'string' && Buffer.byteLength(c, 'utf8') !== c.length
      ).length;
      resolve({ text, ms: Date.now() - started, nonAsciiStrings });
    };
    const socket = new Duplex({
      decodeStrings: false,
      read() {
        // The request is pushed below; nothing else arrives.
      },
      write(chunk: string | Buffer, _encoding, callback) {
        chunks.push(chunk);
        setImmediate(callback);
      },
      final(callback) {
        callback();
        finish();
      },
    });
    Object.assign(socket, {
      remoteAddress: '127.0.0.1',
      setTimeout: () => socket,
      setNoDelay: () => socket,
      setKeepAlive: () => socket,
    });
    socket.on('close', finish);
    server.emit('connection', socket);
    socket.push(`GET ${path} HTTP/1.1\r\nhost: registry.test\r\nconnection: close\r\n\r\n`);
  });
}

describe('the HTTP/SSE binding under backpressure', () => {
  it('🔴 streams non-ASCII frames over 64 KiB without waiting on a drain that never comes', async () => {
    const server = createRegistryServer(adapter, { slowConsumerMs: SLOW_CONSUMER_MS });
    const res = await inject(server, `/subscribe?schema=${encodeURIComponent(APPS)}`);

    expect(res.text.match(/^event: upsert$/gm)?.length).toBe(ENTITIES);
    expect(res.text).toContain(NON_ASCII);
    expect(res.text).toContain('event: end\ndata: {}\n\n');
    // A lost drain ends the stream at SLOW_CONSUMER_MS; a healthy one takes milliseconds. The
    // `slow_consumer` frame itself is not asserted: this stand-in drops it when it is destroyed.
    expect(res.ms).toBeLessThan(1_000);
  });

  // Invariant guard, not regression coverage on its own: holds on every Node version. It keeps
  // the rule above in force if CI ever runs a Node without the byte/character mismatch.
  it('hands the socket no non-ASCII string: event frames go out as Buffers', async () => {
    const server = createRegistryServer(adapter, { slowConsumerMs: SLOW_CONSUMER_MS });
    const res = await inject(server, `/subscribe?schema=${encodeURIComponent(APPS)}`);
    expect(res.text).toContain(NON_ASCII);
    expect(res.nonAsciiStrings).toBe(0);
  });
});
