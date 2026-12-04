import { createHash, createHmac } from 'node:crypto';
import type { HookInput, ReadDoc, ReadInput } from '../contract.ts';

export const SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

export function sha256(s: string): string {
  return createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
}

export function hmac(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

/** A complete, valid hook input. Field values are pairwise distinct so a test can tell which one
 *  a hook read. */
export function hookInput(over: Partial<HookInput> = {}): HookInput {
  return {
    op: 'put',
    collection: 'cards',
    key: 'key-7f3a',
    before: { title: 'old title', locked: false },
    after: { title: 'new title', locked: false },
    doc: {
      version: 4,
      author: { kind: 'user', isViewer: true },
      counters: {},
      marks: {},
    },
    tally: null,
    viewer: { userId: 4242 },
    app: { blockId: 'app-storage-demo' },
    from: null,
    ...over,
  };
}

export function hookInputJson(over: Partial<HookInput> = {}): string {
  return JSON.stringify(hookInput(over));
}

/** A signed `POST /v1/check` body for `source`, with every top-level field consistent. */
export function checkBody(
  source: string,
  opts: { input?: Partial<HookInput>; ts?: number; timeoutMs?: number; sha256?: string } = {}
) {
  const input = hookInput(opts.input);
  return {
    ts: opts.ts ?? Math.floor(Date.now() / 1000),
    appId: input.app.blockId,
    collection: input.collection,
    op: input.op,
    sha256: opts.sha256 ?? sha256(source),
    source,
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    input,
  };
}

/**
 * Wait until `cond()` holds, polling, and fail with `what` if it has not within `boundMs`. Used
 * instead of a fixed sleep wherever a test needs the pool in some state (saturated, not live):
 * a sleep only guesses how long that takes, and under CI load the guess is wrong.
 */
export async function waitFor(what: string, cond: () => boolean, boundMs = 5_000): Promise<void> {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > boundMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** The Pick of four system app, written as an author would: four takes, a pick, then a finish. */
export const PICK_OF_FOUR = `
export default defineRemixApp({
  async run(ctx) {
    const takes = await ctx.workflow({
      kind: 'image',
      prompt: 'Reimagine this image',
      images: [ctx.source],
      aspectRatio: 'source',
      quantity: 4,
    });
    const pick = await ctx.ask({ kind: 'pick', prompt: 'Pick your favourite', images: takes.images });
    const chosen = takes.images[pick];
    const finish = await ctx.ask({
      kind: 'choice',
      prompt: 'Finish it',
      image: chosen,
      options: [
        { value: 'upscale', label: 'Upscale 2x' },
        { value: 'keep', label: 'Keep it' },
      ],
    });
    if (finish === 'keep') return [chosen];
    const { images } = await ctx.workflow({ kind: 'upscale', image: chosen, scale: 2 });
    return images;
  },
});`;

/** A stored document of a read page. Keys, versions and times differ per index. */
export function readDoc(i: number, over: Partial<ReadDoc> = {}): ReadDoc {
  return {
    key: `doc-${i}-${(i * 7919).toString(36)}`,
    body: { title: `title ${i}`, n: i },
    version: 10 + i,
    createdAt: new Date(Date.UTC(2026, 0, 1 + (i % 28))).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 1, 1 + (i % 28), 12)).toISOString(),
    author: i % 2 ? { kind: 'app' } : { kind: 'user', isViewer: i % 4 === 0 },
    ...over,
  };
}

/** A signed `POST /v1/read` body for `source` over `docs`, every top-level field consistent. */
export function readBody(
  source: string,
  opts: {
    docs?: ReadDoc[];
    input?: Partial<Omit<ReadInput, 'docs'>>;
    ts?: number;
    timeoutMs?: number;
    sha256?: string;
  } = {}
) {
  const input: ReadInput = {
    op: 'read',
    collection: 'notes',
    app: { blockId: 'app-read-demo' },
    from: null,
    viewer: { userId: 5151 },
    docs: opts.docs ?? [readDoc(1), readDoc(2), readDoc(3)],
    ...opts.input,
  };
  return {
    ts: opts.ts ?? Math.floor(Date.now() / 1000),
    appId: input.app.blockId,
    collection: input.collection,
    sha256: opts.sha256 ?? sha256(source),
    source,
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    input,
  };
}

/**
 * A realistic large stored body: many small keys (strings, numbers, booleans, small nested
 * objects) up to about `bytes` of JSON, the shape a real app's document takes, NOT one long string
 * (which costs QuickJS almost nothing to parse and serialise). At the default 62.7 KiB it has
 * about 1,350 top-level keys. `seed` makes each document's keys and values distinct.
 */
export function manyKeyBody(seed: number, bytes = 64_200): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  let size = 2; // {}
  for (let i = 0; ; i++) {
    const key = `field_${seed}_${i.toString(36)}`;
    const value =
      i % 4 === 0
        ? `entry ${i} of document ${seed}: lorem ipsum dolor sit amet, consectetur elit`
        : i % 4 === 1
        ? seed * 1000 + i + 0.25
        : i % 4 === 2
        ? { id: i, tag: `tag-${i % 17}`, on: i % 2 === 0, score: i / 8 }
        : i % 3 === 0;
    const entry = JSON.stringify(key).length + 1 + JSON.stringify(value).length + 1;
    if (size + entry > bytes) return body;
    body[key] = value;
    size += entry;
  }
}
