import JSZip from 'jszip';

/** Repeated through every fake dataset image, stored uncompressed, so its bytes can be found in the zip. */
export const IMAGE_MARKER = 'IMGBYTES';

export async function datasetZip(
  files: Record<string, string | Uint8Array>,
  compression: 'STORE' | 'DEFLATE' = 'STORE'
): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(files)) zip.file(name, body);
  return zip.generateAsync({ type: 'nodebuffer', compression });
}

export const fakeImage = (n = 2000) => IMAGE_MARKER.repeat(Math.ceil(n / IMAGE_MARKER.length));

/** Every offset where the image marker starts in `buf`. */
export function imageMarkerOffsets(buf: Buffer): number[] {
  const out: number[] = [];
  for (let i = buf.indexOf(IMAGE_MARKER); i >= 0; i = buf.indexOf(IMAGE_MARKER, i + 1)) out.push(i);
  return out;
}

/**
 * A storage server for `buf`: honours `Range` with a 206 and Content-Range, records every byte range it
 * served, and with `ranges: false` answers every request with the whole file as a 200, as a server
 * without range support does.
 */
export function rangeServer(buf: Buffer, { ranges = true }: { ranges?: boolean } = {}) {
  const served: [number, number][] = [];
  const state = { cancelled: 0, wholeFile: 0 };
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const header = new Headers(init?.headers).get('range');
    const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header) : null;
    if (!ranges || !m) {
      state.wholeFile++;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(buf));
          c.close();
        },
        cancel() {
          state.cancelled++;
        },
      });
      return new Response(body, { status: 200 });
    }
    let start: number;
    let end: number;
    if (m[1] === '') {
      start = Math.max(0, buf.length - Number(m[2]));
      end = buf.length - 1;
    } else {
      start = Number(m[1]);
      end = Math.min(Number(m[2]), buf.length - 1);
    }
    if (start > end || start >= buf.length) return new Response(null, { status: 416 });
    served.push([start, end]);
    return new Response(new Uint8Array(buf.subarray(start, end + 1)), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${buf.length}` },
    });
  }) as typeof fetch;
  return { fetchFn, served, state };
}

type HandEntry = { name: string; size: number; offset: number };

/**
 * A stored zip written by hand, so a test can make it lie: extra directory entries pointing anywhere,
 * or an end record claiming another directory offset and size.
 */
export function handZip(
  files: { name: string; data: Buffer; localExtra?: number }[],
  opts: { extraDirectory?: HandEntry[]; cdOffset?: number; cdSize?: number; entries?: number } = {}
): Buffer {
  const parts: Buffer[] = [];
  const dir: Buffer[] = [];
  let off = 0;
  for (const f of files) {
    const h = localHeader(f.name, f.data.length, f.localExtra);
    dir.push(directoryEntry({ name: f.name, size: f.data.length, offset: off }));
    const b = Buffer.concat([h, f.data]);
    parts.push(b);
    off += b.length;
  }
  for (const e of opts.extraDirectory ?? []) dir.push(directoryEntry(e));
  const cd = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(opts.entries ?? dir.length, 8);
  end.writeUInt16LE(opts.entries ?? dir.length, 10);
  end.writeUInt32LE(opts.cdSize ?? cd.length, 12);
  end.writeUInt32LE(opts.cdOffset ?? off, 16);
  return Buffer.concat([...parts, cd, end]);
}

/** A central directory record for a stored entry. */
export function directoryEntry({ name, size, offset }: HandEntry): Buffer {
  const n = Buffer.from(name);
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt32LE(size, 20);
  h.writeUInt32LE(size, 24);
  h.writeUInt16LE(n.length, 28);
  h.writeUInt32LE(offset, 42);
  return Buffer.concat([h, n]);
}

/** A stored entry's local header for `name` holding `size` bytes, with `extra` zero bytes of extra field. */
export function localHeader(name: string, size: number, extra = 0): Buffer {
  const n = Buffer.from(name);
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt32LE(size, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(n.length, 26);
  h.writeUInt16LE(extra, 28);
  return Buffer.concat([h, n, Buffer.alloc(extra)]);
}

/** A server that answers every range request with the whole file as a 206, claiming all of it. */
export function wholeFileAs206(buf: Buffer) {
  const state = { served: 0 };
  const fetchFn = (async () => {
    state.served++;
    return new Response(new Uint8Array(buf), {
      status: 206,
      headers: { 'content-range': `bytes 0-${buf.length - 1}/${buf.length}` },
    });
  }) as unknown as typeof fetch;
  return { fetchFn, state };
}
