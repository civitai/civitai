import { backoffDelay } from '~/utils/backoff';
import { MEDIA_IDLE_TIMEOUT_MS } from '~/utils/file-utils';

/** Reads this far beyond the download are served by their own ranged request instead of waiting. */
const FAR_READ_BYTES = 2 * 1024 * 1024;
/** A far read fetches at least this much and keeps it, so a box header and its body cost one request. */
const SIDE_CHUNK_BYTES = 512 * 1024;
const RESUME_ATTEMPTS = 3;

type Waiter = { end: number; resolve: () => void; reject: (error: unknown) => void };

/**
 * Reads a video the way a media element does: one download from byte 0 into a buffer of the file's
 * known size, serving reads as the bytes arrive. The storage CDN answers a range request made right
 * after a cancelled one slowly (about a second), so reads near the download wait for it rather than
 * restarting it; only reads far ahead (the index at the end of the file, a seek past the download)
 * get their own request, and while one is out the main download steps aside so it gets the link.
 *
 * The download needs no demuxer, so it starts before the player's chunk has loaded.
 */
export class SequentialReader {
  readonly size: number;
  private readonly buffer: Uint8Array;
  private received = 0;
  private waiters: Waiter[] = [];
  private failure: unknown = null;
  private controller: AbortController | null = null;
  private running = false;
  /** Bumped by every start and pause, so a download loop that was stopped can't carry on. */
  private generation = 0;
  private disposed = false;
  private sideInFlight = 0;
  private pausedForSideReads = false;
  private readonly sideChunks: { start: number; data: Uint8Array }[] = [];

  constructor(
    private readonly url: string,
    expectedSize: number,
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init)
  ) {
    this.size = expectedSize;
    this.buffer = new Uint8Array(expectedSize);
  }

  get bytesReceived() {
    return this.received;
  }

  get complete() {
    return this.received >= this.size;
  }

  /** Starts (or resumes, from the next byte) the download. */
  start() {
    if (this.running || this.disposed || this.complete || this.failure) return;
    this.running = true;
    void this.download(++this.generation);
  }

  /** Stops the download and keeps what arrived; `start` carries on from the next byte. */
  pause() {
    this.running = false;
    // A release during a far read: the read finishing must not start the download again.
    this.pausedForSideReads = false;
    this.generation++;
    this.controller?.abort();
    this.controller = null;
  }

  /** Stops for good: pending and later reads reject. */
  dispose() {
    this.disposed = true;
    this.pause();
    this.fail(new DOMException('The reader was disposed', 'AbortError'));
  }

  async read(start: number, end: number): Promise<Uint8Array> {
    end = Math.min(end, this.size);
    if (this.failure) throw this.failure;
    if (end <= this.received) return this.buffer.slice(start, end);
    if (start > this.received + FAR_READ_BYTES) return this.sideRead(start, end);
    await new Promise<void>((resolve, reject) => this.waiters.push({ end, resolve, reject }));
    return this.buffer.slice(start, end);
  }

  private async sideRead(start: number, end: number) {
    const hit = this.sideChunks.find((c) => c.start <= start && end <= c.start + c.data.byteLength);
    if (hit) return hit.data.slice(start - hit.start, end - hit.start);
    const chunkEnd = Math.min(this.size, Math.max(end, start + SIDE_CHUNK_BYTES));
    if (this.running) {
      this.pause();
      this.pausedForSideReads = true;
    }
    this.sideInFlight++;
    try {
      const response = await this.fetchFn(this.url, {
        headers: { Range: `bytes=${start}-${chunkEnd - 1}` },
        credentials: 'omit',
      });
      if (response.status !== 206) throw new Error(`Range request answered ${response.status}`);
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.byteLength < end - start) throw new Error('Range request returned too few bytes');
      this.sideChunks.push({ start, data });
      return data.slice(0, end - start);
    } finally {
      this.sideInFlight--;
      if (this.sideInFlight === 0 && this.pausedForSideReads) {
        this.pausedForSideReads = false;
        this.start();
      }
    }
  }

  private async download(generation: number) {
    const current = () => generation === this.generation && !this.disposed;
    for (let attempt = 0; current() && !this.complete; attempt++) {
      const from = this.received;
      try {
        await this.downloadFrom(from);
        return;
      } catch (error) {
        if (!current()) return;
        // Progress resets the count: only attempts that brought nothing in a row give up.
        if (this.received > from) attempt = -1;
        // A response of another length is another file, and a 4xx won't change on retry.
        const final =
          error instanceof SizeMismatchError ||
          (error instanceof HttpError && error.status >= 400 && error.status < 500);
        if (final || attempt + 1 >= RESUME_ATTEMPTS) {
          this.running = false;
          this.fail(error);
          return;
        }
        await new Promise((r) =>
          setTimeout(r, backoffDelay(Math.max(0, attempt), { baseMs: 500 }))
        );
      }
    }
  }

  private async downloadFrom(from: number) {
    const controller = new AbortController();
    this.controller = controller;
    const response = await this.fetchFn(this.url, {
      headers: { Range: `bytes=${from}-` },
      credentials: 'omit',
      signal: controller.signal,
    });
    if (response.status !== 206 && !(response.status === 200 && from === 0)) {
      throw new HttpError(response.status);
    }
    const length = Number(response.headers.get('Content-Length'));
    if (length !== this.size - from) {
      controller.abort();
      throw new SizeMismatchError(this.size - from, length);
    }
    const body = response.body;
    if (!body) throw new Error('Response has no body');
    const reader = body.getReader();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const armIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => controller.abort(), MEDIA_IDLE_TIMEOUT_MS);
    };
    armIdle();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (this.received + value.byteLength > this.size)
          throw new SizeMismatchError(this.size, -1);
        this.buffer.set(value, this.received);
        this.received += value.byteLength;
        armIdle();
        this.notify();
      }
    } finally {
      clearTimeout(idle);
    }
    if (!this.complete) throw new Error('Download ended early');
  }

  private notify() {
    this.waiters = this.waiters.filter((w) => {
      if (this.received < w.end) return true;
      w.resolve();
      return false;
    });
  }

  private fail(error: unknown) {
    this.failure ??= error;
    for (const w of this.waiters) w.reject(this.failure);
    this.waiters = [];
  }
}

export class HttpError extends Error {
  name = 'HttpError';
  constructor(readonly status: number) {
    super(`Media request answered ${status}`);
  }
}

export class SizeMismatchError extends Error {
  name = 'SizeMismatchError';
  constructor(expected: number, actual: number) {
    super(`Expected ${expected} bytes, the response ${actual < 0 ? 'sent more' : `has ${actual}`}`);
  }
}
