import { createInflateRaw, constants as zlibConstants } from 'node:zlib';
import { CAPTION_LIMITS, type TrainingCaption } from '$lib/training-captions';
import { cleanText } from '$lib/training-tags';

/**
 * Reads the caption `.txt` entries of a remote zip with HTTP range requests: the end-of-central-directory
 * record, the central directory, then each caption entry. Image entries are never requested; a crafted zip
 * can pull a bounded number of neighbouring bytes into the server, never into a response.
 *
 * Fails closed: a server that answers a range request with anything but a matching 206 makes the whole
 * read `unavailable`. There is deliberately no whole-file fallback.
 */

export class ZipRangeUnavailable extends Error {}

type Fetch = typeof fetch;

export type ZipCaptionsResult =
  | { status: 'ok'; captions: TrainingCaption[]; captionFiles: number; truncated: boolean }
  | { status: 'unavailable'; reason: string };

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const EOCD_LEN = 22;
const ZIP64_LOCATOR_LEN = 20;
const MAX32 = 0xffffffff;

/** Bounds on reading the zip's structure, separate from the caption caps. */
export const ZIP_READ_LIMITS = {
  /** Bounds the directory requests in one read, at `directoryChunk` bytes each. */
  centralDirectoryBytes: 4 * 1024 * 1024,
  entries: 50_000,
  /** Compressed bytes read for one caption; enough to inflate `CAPTION_LIMITS.captionBytes` of text. */
  compressedCaptionBytes: 2560,
  /** Directory bytes fetched per request: the most non-directory bytes a crafted zip can make us read. */
  directoryChunk: 16 * 1024,
  /** A record's name, extra and comment: far above any real writer's, far below an image. */
  recordName: 1024,
  recordExtra: 4096,
  recordComment: 1024,
  /** Bytes fetched for captions in one read; reads past it are not made. */
  captionFetchBytes: 4 * 1024 * 1024,
  /** Caption range requests in one read; captions past it are left out, as past the byte bound. */
  captionRequests: 1000,
  /** Caption entries that sit back to back share one request while the bytes between them stay this small. */
  coalesceGap: 4096,
  coalesceSpan: 64 * 1024,
  concurrency: 16,
} as const;

const RANGE_TIMEOUT_MS = 15_000;
const READ_DEADLINE_MS = 60_000;

/** GET `[start, end]` inclusive. Anything but a 206 for that range (clipped at end of file) is refused and its body cancelled. */
async function rangeGet(
  fetchFn: Fetch,
  url: string,
  range: { start: number; end: number } | { suffix: number }
): Promise<{ bytes: Buffer; start: number; total: number }> {
  const header = 'suffix' in range ? `bytes=-${range.suffix}` : `bytes=${range.start}-${range.end}`;
  const res = await fetchFn(url, {
    headers: { range: header },
    signal: AbortSignal.timeout(RANGE_TIMEOUT_MS),
  });
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
  const [first, last, size] = match ? match.slice(1).map(Number) : [NaN, NaN, NaN];
  // Exactly the range asked for, clipped only at the end of the file: a server that sends more (a
  // suffix answered with the whole file, say) is refused before its body is read.
  const wantFirst = 'suffix' in range ? Math.max(0, size - range.suffix) : range.start;
  const wantLast = 'suffix' in range ? size - 1 : Math.min(range.end, size - 1);
  const ok = res.status === 206 && first === wantFirst && last === wantLast;
  if (!ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new ZipRangeUnavailable(`range request answered ${res.status}`);
  }
  const expected = last - first + 1;
  const bytes = await readAtMost(res.body, expected);
  if (bytes.length !== expected) throw new ZipRangeUnavailable('range body length mismatch');
  return { bytes, start: first, total: size };
}

/** Reads the body, refusing it the moment it runs past `limit` bytes. */
async function readAtMost(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new ZipRangeUnavailable('range body longer than requested');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

type Entry = {
  name: string;
  nameLen: number;
  extraLen: number;
  method: number;
  flags: number;
  compressedSize: number;
  size: number;
  offset: number;
};

/** Little-endian u64 that must fit a JS number. */
function u64(buf: Buffer, at: number): number {
  const v = buf.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipRangeUnavailable('zip64 value too large');
  return Number(v);
}

async function readDirectoryLocation(fetchFn: Fetch, url: string) {
  // Only the fixed-size tail: a zip comment would push the record further back, and searching for it
  // means reading bytes that may belong to the last entry, so a commented zip is refused instead.
  // shortcut: no zip comment support; dataset zips are written without one.
  const tail = await rangeGet(fetchFn, url, { suffix: EOCD_LEN + ZIP64_LOCATOR_LEN });
  const buf = tail.bytes;
  const at = buf.length - EOCD_LEN;
  if (at < 0 || buf.readUInt32LE(at) !== EOCD_SIG || buf.readUInt16LE(at + 20) !== 0)
    throw new ZipRangeUnavailable('no end-of-central-directory record at the end');
  let entries = buf.readUInt16LE(at + 10);
  let size = buf.readUInt32LE(at + 12);
  let offset = buf.readUInt32LE(at + 16);
  // The directory ends where the end record (or the zip64 record) begins; a record pointing anywhere
  // else would make the directory read cover entry data.
  let cdEnd = tail.start + at;

  if (entries === 0xffff || size === MAX32 || offset === MAX32) {
    const loc = at - ZIP64_LOCATOR_LEN;
    if (loc < 0 || buf.readUInt32LE(loc) !== ZIP64_LOCATOR_SIG)
      throw new ZipRangeUnavailable('zip64 locator missing');
    const z64At = u64(buf, loc + 8);
    // The zip64 record must sit right before its locator (no extensible data), as writers emit it.
    if (z64At + 56 !== tail.start + loc) throw new ZipRangeUnavailable('zip64 record out of place');
    const z64 = await rangeGet(fetchFn, url, { start: z64At, end: z64At + 55 });
    if (z64.bytes.readUInt32LE(0) !== ZIP64_EOCD_SIG)
      throw new ZipRangeUnavailable('zip64 record missing');
    entries = u64(z64.bytes, 32);
    size = u64(z64.bytes, 40);
    offset = u64(z64.bytes, 48);
    cdEnd = z64At;
  }
  if (entries > ZIP_READ_LIMITS.entries || size > ZIP_READ_LIMITS.centralDirectoryBytes)
    throw new ZipRangeUnavailable('central directory over the read bound');
  if (offset + size !== cdEnd) throw new ZipRangeUnavailable('central directory out of place');
  return { entries, size, offset, total: tail.total };
}

/**
 * The central directory's bytes, fetched in small chunks and checked record by record as they arrive,
 * so a directory that is really entry data stops within one chunk.
 */
async function readDirectoryBytes(
  fetchFn: Fetch,
  url: string,
  offset: number,
  size: number,
  entries: number
) {
  const buf = Buffer.alloc(size);
  let have = 0;
  let next = 0; // offset of the next record not yet checked
  let records = 0;
  let chunk = 1024;
  const L = ZIP_READ_LIMITS;
  while (have < size) {
    const end = Math.min(size, have + chunk);
    (await rangeGet(fetchFn, url, { start: offset + have, end: offset + end - 1 })).bytes.copy(
      buf,
      have
    );
    have = end;
    chunk = L.directoryChunk;
    while (next + 46 <= have) {
      // Every record is counted: one the end record leaves out would skip the overlap check.
      if (++records > entries) throw new ZipRangeUnavailable('more directory records than counted');
      if (buf.readUInt32LE(next) !== CD_SIG)
        throw new ZipRangeUnavailable('malformed central directory');
      const [name, extra, comment] = [28, 30, 32].map((at) => buf.readUInt16LE(next + at));
      if (name > L.recordName || extra > L.recordExtra || comment > L.recordComment)
        throw new ZipRangeUnavailable('oversized directory record');
      next += 46 + name + extra + comment;
    }
  }
  if (next !== size || records !== entries)
    throw new ZipRangeUnavailable('directory records do not match the end record');
  return buf;
}

function parseDirectory(buf: Buffer, count: number): Entry[] {
  const out: Entry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG)
      throw new ZipRangeUnavailable('malformed central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    let compressedSize = buf.readUInt32LE(p + 20);
    let size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let offset = buf.readUInt32LE(p + 42);
    const nameEnd = p + 46 + nameLen;
    const extraEnd = nameEnd + extraLen;
    if (extraEnd + commentLen > buf.length)
      throw new ZipRangeUnavailable('malformed central directory');
    const name = buf.toString('utf8', p + 46, nameEnd);

    // Zip64 extended information: present fields appear in this order, only for values saturated above.
    if (size === MAX32 || compressedSize === MAX32 || offset === MAX32) {
      let e = nameEnd;
      while (e + 4 <= extraEnd) {
        const id = buf.readUInt16LE(e);
        const len = buf.readUInt16LE(e + 2);
        if (id === 0x0001) {
          const wanted = [size, compressedSize, offset].filter((v) => v === MAX32).length * 8;
          if (len < wanted || e + 4 + len > extraEnd)
            throw new ZipRangeUnavailable('malformed zip64 field');
          let q = e + 4;
          if (size === MAX32) (size = u64(buf, q)), (q += 8);
          if (compressedSize === MAX32) (compressedSize = u64(buf, q)), (q += 8);
          if (offset === MAX32) offset = u64(buf, q);
          break;
        }
        e += 4 + len;
      }
    }
    out.push({ name, nameLen, extraLen, method, flags, compressedSize, size, offset });
    p = extraEnd + commentLen;
  }
  return out;
}

/** A caption file: a `.txt` that is not a directory, macOS resource fork or hidden file. */
export function isCaptionEntry(name: string): boolean {
  if (!/\.txt$/i.test(name) || name.endsWith('/')) return false;
  const base = name.split('/').pop() ?? '';
  return !name.startsWith('__MACOSX/') && !base.startsWith('.');
}

/**
 * Decodes caption bytes as UTF-8 text, or null when they are not text: a NUL byte, or more than one
 * invalid sequence, means binary content behind a `.txt` name, which is never passed on.
 */
export function decodeCaption(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const bad = (text.match(/�/g) ?? []).length;
  // A cut at the byte cap can split one multi-byte character; that is the only tolerated damage.
  if (bad > 1) return null;
  // Line breaks become spaces; other controls and bidi overrides, which can reorder the mod UI, go.
  return cleanText(text.replace(/�$/, '').replace(/[\r\n\t]+/g, ' '), CAPTION_LIMITS.captionBytes)
    .text;
}

type CaptionRead = { text: string | null; cut: boolean; skipped?: true };
type CaptionPlan = { index: number; entry: Entry; region: number; dataWanted: number; end: number };
type ReadBounds = { bytes: number; requests: number };

/** What to fetch for one caption: its header and up to `dataWanted` data bytes, ending at byte `end` (inclusive). */
function planCaption(index: number, entry: Entry, region: number): CaptionPlan | CaptionRead {
  if (entry.flags & 0x1) return { text: null, cut: false }; // encrypted
  if (entry.method !== 0 && entry.method !== 8) return { text: null, cut: false };
  const dataWanted =
    entry.method === 0
      ? Math.min(entry.compressedSize, CAPTION_LIMITS.captionBytes)
      : Math.min(entry.compressedSize, ZIP_READ_LIMITS.compressedCaptionBytes);
  // Never past the next entry's first byte: the local header's own extra field may differ in length
  // from the directory's, so the guess is bounded and topped up below.
  const end = Math.min(entry.offset + 30 + entry.nameLen + 64 + dataWanted, region) - 1;
  if (end < entry.offset + 29) throw new ZipRangeUnavailable('entry has no room for a header');
  return { index, entry, region, dataWanted, end };
}

/**
 * Groups plans, in offset order, into shared requests: a plan joins the one before only when no other
 * entry lies between them, so a shared range never covers another entry's bytes.
 */
function coalesce(plans: CaptionPlan[]): CaptionPlan[][] {
  const groups: CaptionPlan[][] = [];
  for (const p of [...plans].sort((a, b) => a.entry.offset - b.entry.offset)) {
    const g = groups.at(-1);
    const last = g?.at(-1);
    if (
      g &&
      last &&
      last.region === p.entry.offset &&
      p.entry.offset - last.end - 1 <= ZIP_READ_LIMITS.coalesceGap &&
      p.end - g[0].entry.offset + 1 <= ZIP_READ_LIMITS.coalesceSpan
    )
      g.push(p);
    else groups.push([p]);
  }
  // The captions first in name order are read first, so a cut leaves the longest readable prefix.
  return groups.sort(
    (a, b) => Math.min(...a.map((p) => p.index)) - Math.min(...b.map((p) => p.index))
  );
}

/** Claims one request of `bytes` against the read's bounds, or false once either is spent. */
function claim(left: ReadBounds, bytes: number): boolean {
  if (left.bytes <= 0 || left.requests <= 0) return false;
  left.bytes -= bytes;
  left.requests -= 1;
  return true;
}

async function readGroup(
  fetchFn: Fetch,
  url: string,
  group: CaptionPlan[],
  left: ReadBounds
): Promise<CaptionRead[]> {
  const start = group[0].entry.offset;
  const end = group.at(-1)!.end;
  if (!claim(left, end - start + 1))
    return group.map(() => ({ text: null, cut: false, skipped: true }));
  const got = await rangeGet(fetchFn, url, { start, end });
  const out: CaptionRead[] = [];
  // Each slice stops at its own plan's end: the bytes between two entries in a shared range may
  // belong to no declared entry, so they must never reach caption text.
  for (const p of group)
    out.push(
      await readCaption(
        fetchFn,
        url,
        p,
        got.bytes.subarray(p.entry.offset - start, p.end - start + 1),
        left
      )
    );
  return out;
}

async function readCaption(
  fetchFn: Fetch,
  url: string,
  { entry, region, dataWanted }: CaptionPlan,
  h: Buffer,
  left: ReadBounds
): Promise<CaptionRead> {
  const cap = CAPTION_LIMITS.captionBytes;
  if (h.length < 30 || h.readUInt32LE(0) !== LOCAL_SIG)
    throw new ZipRangeUnavailable('bad local header');
  const localName = h.toString('utf8', 30, 30 + h.readUInt16LE(26));
  if (localName !== entry.name)
    throw new ZipRangeUnavailable('local header does not match directory');
  const dataStart = 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
  const dataEnd = dataStart + dataWanted;
  if (entry.offset + dataEnd > region) throw new ZipRangeUnavailable('entry overruns its region');
  let raw = h.subarray(dataStart, dataEnd);
  if (raw.length < dataWanted) {
    if (!claim(left, dataWanted - raw.length)) return { text: null, cut: false, skipped: true };
    const more = await rangeGet(fetchFn, url, {
      start: entry.offset + dataStart + raw.length,
      end: entry.offset + dataEnd - 1,
    });
    raw = Buffer.concat([raw, more.bytes]);
  }

  // One byte past the cap, so a longer caption still reads as cut.
  const plain = entry.method === 0 ? raw : await inflateAtMost(raw, cap + 1);
  if (plain === null) return { text: null, cut: false };
  const cut = entry.size > cap || plain.length > cap;
  return { text: decodeCaption(plain.subarray(0, cap)), cut };
}

/**
 * Inflates up to `limit` bytes and stops there, or null for a stream that is not deflate. A stream cut
 * short at the compressed-byte bound is accepted. Stopping at the limit keeps a deflate bomb to one
 * output chunk of work, and its start is still shown, cut, like any long caption.
 */
export function inflateAtMost(raw: Buffer, limit: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const z = createInflateRaw({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (v: Buffer | null) => {
      if (settled) return;
      settled = true;
      z.destroy();
      resolve(v);
    };
    z.on('data', (c: Buffer) => {
      chunks.push(c);
      size += c.length;
      if (size >= limit) settle(Buffer.concat(chunks).subarray(0, limit));
    });
    z.on('end', () => settle(Buffer.concat(chunks)));
    z.on('error', () => settle(null));
    z.end(raw);
  });
}

/**
 * Refuses a zip whose entries, as the directory declares them, overlap each other or the directory.
 * Without this a caption entry could point into an image entry's data, and reading the "caption"
 * would fetch image bytes.
 */
export function assertNoOverlap(entries: Entry[], directoryOffset: number) {
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  let free = 0;
  for (const e of sorted) {
    if (e.offset < free) throw new ZipRangeUnavailable('overlapping entries');
    free = e.offset + 30 + e.nameLen + e.extraLen + e.compressedSize;
  }
  if (free > directoryOffset) throw new ZipRangeUnavailable('entry overlaps the directory');
}

// The first failure stops new items from starting.
async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try {
        out[i] = await fn(items[i]);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

export async function readZipCaptions(
  storageFetch: Fetch,
  url: string
): Promise<ZipCaptionsResult> {
  // One deadline for the whole read, and on return every request still in flight, or about to start,
  // is aborted: a failed caption read must not leave the other workers fetching.
  const done = new AbortController();
  const deadline = setTimeout(() => done.abort(), READ_DEADLINE_MS);
  const fetchFn: Fetch = (input, init) =>
    storageFetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([done.signal, init.signal]) : done.signal,
    });
  try {
    const dir = await readDirectoryLocation(fetchFn, url);
    const cd = await readDirectoryBytes(fetchFn, url, dir.offset, dir.size, dir.entries);
    const entries = parseDirectory(cd, dir.entries);

    assertNoOverlap(entries, dir.offset);
    // Each entry's region ends where the next entry (or the directory) begins.
    const starts = [...new Set(entries.map((e) => e.offset)), dir.offset].sort((a, b) => a - b);
    const regionEnd = (offset: number) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= offset) lo = mid + 1;
        else hi = mid;
      }
      return starts[lo] > offset ? starts[lo] : dir.offset;
    };

    const all = entries.filter((e) => isCaptionEntry(e.name));
    const picked = all
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, CAPTION_LIMITS.files);
    const read: CaptionRead[] = new Array(picked.length);
    const plans: CaptionPlan[] = [];
    picked.forEach((e, i) => {
      const plan = planCaption(i, e, regionEnd(e.offset));
      if ('entry' in plan) plans.push(plan);
      else read[i] = plan;
    });
    const left = {
      bytes: ZIP_READ_LIMITS.captionFetchBytes,
      requests: ZIP_READ_LIMITS.captionRequests,
    };
    const groups = coalesce(plans);
    const results = await mapLimit(groups, ZIP_READ_LIMITS.concurrency, (g) =>
      readGroup(fetchFn, url, g, left)
    );
    groups.forEach((g, gi) => g.forEach((p, pi) => (read[p.index] = results[gi][pi])));

    let total = 0;
    let truncated = all.length > picked.length;
    const captions: TrainingCaption[] = [];
    for (let i = 0; i < picked.length; i++) {
      const { text, cut, skipped } = read[i];
      if (skipped) {
        truncated = true;
        break;
      }
      if (text !== null) {
        const bytes = Buffer.byteLength(text, 'utf8');
        if (total + bytes > CAPTION_LIMITS.totalBytes) {
          truncated = true;
          break;
        }
        total += bytes;
      }
      captions.push({ file: cleanText(picked[i].name, 300).text, text, cut });
    }
    return { status: 'ok', captions, captionFiles: all.length, truncated };
  } catch (e) {
    // A network failure or timeout is as unavailable as a refused zip: a caller never gets a 500.
    const reason =
      e instanceof ZipRangeUnavailable
        ? e.message
        : // Only the error's name: a fetch error's text may carry the signed dataset URL.
          `storage read failed: ${e instanceof Error ? e.name : typeof e}`;
    return { status: 'unavailable', reason };
  } finally {
    clearTimeout(deadline);
    done.abort();
  }
}
