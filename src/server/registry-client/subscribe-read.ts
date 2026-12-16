import type { RelayEntity } from '~/server/services/blocks/recipe-runs.origin-sig';
import { outboundFetch } from '~/server/utils/fetch-timeout';

/**
 * How a relay `/subscribe` stream is read.
 * - `live`: a subscription read up to `live` (complete) or `end`/`error` (incomplete). A malformed
 *   frame is skipped, so its URN counts as missing.
 * - `view`: a view answer, complete only at `end`. A `delete`, an `error`, an unknown event or a
 *   frame that does not parse refuses the whole answer.
 */
export type SubscribeMode = 'live' | 'view';

export type StreamDone = 'live' | 'ended' | 'complete' | 'refused';

/**
 * The records an event stream holds so far: each `upsert` sets its entity (`urn`, `schemas`, `rev`,
 * `body`, `meta`) under its URN, so the last upsert is the one checked; in `live` mode each `delete`
 * drops it. See `SubscribeMode` for when it is done.
 */
export function parseSubscribeStream(
  text: string,
  records = new Map<string, RelayEntity>(),
  mode: SubscribeMode = 'live'
): {
  records: Map<string, RelayEntity>;
  done: StreamDone | null;
  /** Why a `view` answer was refused. */
  reason?: string;
  /** The partial last frame, to prepend to the next chunk. */
  rest: string;
} {
  const view = mode === 'view';
  const refuse = (reason: string) => ({ records, done: 'refused' as const, reason, rest: '' });
  // The last frame may be partial until its blank line arrives.
  const frames = text.split(/\r?\n\r?\n/);
  const rest = frames.pop() ?? '';
  for (const frame of frames) {
    let event = 'message';
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (view) {
      if (event === 'end') return { records, done: 'complete', rest };
      // A view answer goes on past `live` to its `end`.
      if (event === 'live') continue;
      if (event === 'error') return refuse('error_event');
      if (event === 'delete') return refuse('delete_event');
      if (event !== 'upsert') {
        if (!data.length) continue; // an SSE comment or keep-alive
        return refuse(`unknown_event:${event.slice(0, 32)}`);
      }
    } else {
      if (event === 'live') return { records, done: 'live', rest };
      if (event === 'end' || event === 'error') return { records, done: 'ended', rest };
      if ((event !== 'upsert' && event !== 'delete') || !data.length) continue;
    }
    let payload: { urn?: unknown; entity?: Partial<RelayEntity> & { urn?: unknown } };
    try {
      payload = JSON.parse(data.join('\n'));
    } catch {
      if (view) return refuse('unparseable_frame');
      continue; // its URN then counts as missing, so the read is incomplete
    }
    if (event === 'delete') {
      if (typeof payload?.urn === 'string') records.delete(payload.urn);
      continue;
    }
    const entity = payload?.entity;
    if (typeof entity?.urn !== 'string') {
      if (view) return refuse('upsert_without_urn');
      continue;
    }
    if (entity.body && typeof entity.body === 'object') {
      records.set(entity.urn, {
        urn: entity.urn,
        schemas: entity.schemas,
        rev: entity.rev,
        body: entity.body as Record<string, unknown>,
        meta: entity.meta && typeof entity.meta === 'object' ? entity.meta : undefined,
      });
    } else {
      if (view) return refuse('upsert_without_body');
      // A later upsert with no body must not leave an earlier body standing for the URN.
      records.delete(entity.urn);
    }
  }
  return { records, done: null, rest };
}

export interface ReadSubscribeOptions {
  mode: SubscribeMode;
  /** Passed to `outboundFetch`: covers headers and body, unless the global timeout off-switch is on. */
  timeoutMs: number;
  /** Stop and report `too_large` once the body passes this many bytes. Undefined: no cap. */
  maxBytes: number | undefined;
  /** Own stop on the whole read that ignores the global off-switch. Undefined: none. */
  wallClockMs: number | undefined;
}

export type ReadSubscribeResult =
  | { kind: 'http'; status: number }
  | {
      kind: 'stream';
      records: Map<string, RelayEntity>;
      /** Null when the stream closed before a terminal event. */
      done: StreamDone | null;
      reason?: string;
      bytes: number;
    }
  | { kind: 'stopped'; reason: 'too_large' | 'wall_clock'; bytes: number };

/**
 * One `/subscribe` read: the request, then the body parsed frame by frame until the stream is done
 * or closes. A network error or the `outboundFetch` deadline throws.
 */
export async function readSubscribe(
  url: string,
  opts: ReadSubscribeOptions
): Promise<ReadSubscribeResult> {
  const controller = new AbortController();
  let wallClockHit = false;
  const timer =
    opts.wallClockMs === undefined
      ? undefined
      : setTimeout(() => {
          wallClockHit = true;
          controller.abort();
        }, opts.wallClockMs);
  let bytes = 0;
  try {
    const res = await outboundFetch(url, {
      timeoutMs: opts.timeoutMs,
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      controller.abort();
      return { kind: 'http', status: res.status };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const records = new Map<string, RelayEntity>();
    // Each frame is parsed once: only the partial tail is carried into the next chunk.
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        bytes += value.byteLength;
        if (opts.maxBytes !== undefined && bytes > opts.maxBytes) {
          controller.abort();
          return { kind: 'stopped', reason: 'too_large', bytes };
        }
        rest += decoder.decode(value, { stream: true });
      }
      const parsed = parseSubscribeStream(done ? `${rest}\n\n` : rest, records, opts.mode);
      rest = parsed.rest;
      if (parsed.done || done) {
        controller.abort();
        return { kind: 'stream', records, done: parsed.done, reason: parsed.reason, bytes };
      }
    }
  } catch (error) {
    controller.abort();
    if (wallClockHit) return { kind: 'stopped', reason: 'wall_clock', bytes };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
