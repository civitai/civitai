import net from 'node:net';

/** One accepted connection: its socket and every command it has sent, in order. */
export type FakeRespConnection = { socket: net.Socket; commands: string[][] };

/** The raw RESP to write back for a command, or undefined to write nothing. */
export type FakeRespHandler = (command: string[], conn: FakeRespConnection) => string | undefined;

export const bulk = (s: string) => `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
export const array = (items: string[]) => `*${items.length}\r\n${items.join('')}`;

/**
 * A TCP server that speaks just enough RESP 2 for node-redis to connect: it parses the
 * multi-bulk commands a client sends and writes whatever `handler` returns. Lets a test drive the
 * real client into states a real Redis server will not produce on demand.
 */
export async function startFakeRespServer(handler: FakeRespHandler) {
  const connections: FakeRespConnection[] = [];
  const server = net.createServer((socket) => {
    const conn: FakeRespConnection = { socket, commands: [] };
    connections.push(conn);
    let buffer = Buffer.alloc(0);
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const parsed = parseCommand(buffer);
        if (!parsed) return;
        buffer = buffer.subarray(parsed.consumed);
        conn.commands.push(parsed.command);
        const reply = handler(parsed.command, conn);
        if (reply !== undefined && !socket.destroyed) socket.write(reply);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of connections) c.socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function parseCommand(buf: Buffer): { command: string[]; consumed: number } | undefined {
  if (buf.length === 0) return undefined;
  if (buf[0] !== 0x2a /* '*' */) throw new Error(`fake RESP server: unexpected byte ${buf[0]}`);
  let pos = 0;
  const line = () => {
    const end = buf.indexOf('\r\n', pos);
    if (end === -1) return undefined;
    const s = buf.toString('utf8', pos, end);
    pos = end + 2;
    return s;
  };
  const header = line();
  if (header === undefined) return undefined;
  const count = Number(header.slice(1));
  const command: string[] = [];
  for (let i = 0; i < count; i++) {
    const len = line();
    if (len === undefined) return undefined;
    const n = Number(len.slice(1));
    if (buf.length < pos + n + 2) return undefined;
    command.push(buf.toString('utf8', pos, pos + n));
    pos += n + 2;
  }
  return { command, consumed: pos };
}
