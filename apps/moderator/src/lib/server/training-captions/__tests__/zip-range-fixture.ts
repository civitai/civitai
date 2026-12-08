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
