import fs from 'fs';
import path from 'path';
import { initTRPC } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import superjson from 'superjson';
import { describe, expect, it } from 'vitest';
import {
  buildTransformer,
  clientTransformer,
  writeSerializeWithFallback,
} from '~/shared/utils/trpc-union-transformer';

/**
 * The app's answer to a tRPC batch of two calls, measured with tRPC's own request handler (the
 * `resolveResponse` the app's `/api/trpc/[trpc]` route runs) over the app's own transformer, in both
 * write formats: superjson, and devalue (`writeSerializeWithFallback`, what a `TRPC_WRITE_DEVALUE` pool
 * writes for a capable web bundle on any response that is not edge-cacheable, which a batch never is).
 *
 * The bytes are pinned in a fixture the Go feed service's tests read too
 * (apps/feed-go/internal/server/testdata/trpc_batch_two_calls.json): the Go service must answer a batch
 * it serves byte for byte as the app does. `UPDATE_TRPC_BATCH_FIXTURE=1` rewrites the fixture.
 */

const FIXTURE = path.resolve(
  __dirname,
  '../../../../apps/feed-go/internal/server/testdata/trpc_batch_two_calls.json'
);

// Two procedures under the routers of two Go-transport procedures, answering values that exercise
// superjson's meta (a Date, an undefined), string escaping and a non-ASCII character.
const ANSWERS = {
  space: {
    id: 7,
    createdAt: new Date(Date.UTC(2026, 11, 15, 12, 30, 0)),
    name: 'a "quoted" naïve <tag>',
    note: undefined,
  },
  tags: [
    { id: 1, name: 'one', score: 2.5 },
    { id: 2, name: 'two', score: -1 },
  ],
};
const INPUTS = [
  { surface: 'sticker', targetType: 'image', targetId: 42, authed: true },
  { id: 42, type: 'image', authed: true },
];
const PATH = 'placement.getSpace,tag.getVotableTags';

function handler(outputSerialize: (o: unknown) => unknown) {
  const t = initTRPC.create({ transformer: buildTransformer(outputSerialize) });
  const appRouter = t.router({
    placement: t.router({ getSpace: t.procedure.input((v) => v).query(() => ANSWERS.space) }),
    tag: t.router({ getVotableTags: t.procedure.input((v) => v).query(() => ANSWERS.tags) }),
  });
  return async (url: string) => {
    const res = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(`http://site.test${url}`, { method: 'GET' }),
      router: appRouter,
      createContext: () => ({}),
    });
    return {
      status: res.status,
      contentType: res.headers.get('content-type'),
      body: await res.text(),
    };
  };
}

// The URLs the browser's batch link builds (`httpBatchLink`: the client transformer writes each input
// on its own, `{"0":…,"1":…}`), and each call unbatched (`httpLink`).
function batchUrl() {
  const input = Object.fromEntries(INPUTS.map((v, i) => [i, clientTransformer.input.serialize(v)]));
  return `/api/trpc/${PATH}?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`;
}
function unbatchedUrl(i: number) {
  const input = clientTransformer.input.serialize(INPUTS[i]);
  return `/api/trpc/${PATH.split(',')[i]}?input=${encodeURIComponent(JSON.stringify(input))}`;
}

type Measured = { envelopes: string[]; batch: string; unbatched: string[] };

async function measure(outputSerialize: (o: unknown) => unknown): Promise<Measured> {
  const get = handler(outputSerialize);
  const batch = await get(batchUrl());
  expect(batch.status).toBe(200);
  expect(batch.contentType).toBe('application/json');
  const unbatched = [];
  for (const i of [0, 1]) {
    const r = await get(unbatchedUrl(i));
    expect(r.status).toBe(200);
    unbatched.push(r.body);
  }
  // Each call's envelope, as the transformer writes it alone (what the Go service writes per call).
  const envelopes = [ANSWERS.space, ANSWERS.tags].map((v) => JSON.stringify(outputSerialize(v)));
  return { envelopes, batch: batch.body, unbatched };
}

describe("the app's answer to a tRPC batch of two calls", () => {
  it('is pinned in the fixture the Go service is tested against, in both write formats', async () => {
    const measured = {
      path: PATH,
      superjson: await measure(superjson.serialize),
      devalue: await measure(writeSerializeWithFallback),
    };
    if (process.env.UPDATE_TRPC_BATCH_FIXTURE === '1')
      fs.writeFileSync(FIXTURE, JSON.stringify(measured, null, 2) + '\n');
    expect(measured).toEqual(JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
  });

  it("is each call's unbatched result, in call order, joined into one JSON array", async () => {
    for (const write of [superjson.serialize, writeSerializeWithFallback]) {
      const m = await measure(write);
      // Unbatched, a call's body is `{"result":{"data":<its envelope>}}`; batched, the same per call.
      m.unbatched.forEach((u, i) => expect(u).toBe(`{"result":{"data":${m.envelopes[i]}}}`));
      expect(m.batch).toBe(`[${m.unbatched.join(',')}]`);
    }
  });

  it('writes the two formats differently (the devalue case is not superjson again)', async () => {
    const sj = await measure(superjson.serialize);
    const dv = await measure(writeSerializeWithFallback);
    expect(sj.envelopes[0].startsWith('{"json":')).toBe(true);
    expect(dv.envelopes[0].startsWith('"')).toBe(true);
    expect(dv.batch).not.toBe(sj.batch);
  });
});
