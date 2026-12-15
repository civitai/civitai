import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';
import { serverSchema } from '~/env/server-schema';
import { parseSubscribeStream, readSubscribe } from '~/server/registry-client/subscribe-read';
import type { RelayEntity } from '~/server/services/blocks/recipe-runs.origin-sig';
import {
  CONN_SCHEMAS,
  CONN_VIEWS,
  countLiveComments,
  FpLiveReadError,
  listLiveComments,
  pinnedKeySet,
  runLiveReadDiagnostic,
  verifyConnEntity,
} from '~/server/services/feature-pages/live-read';
import {
  connKey,
  connSeq,
  connSigning,
  END,
  LIVE,
  sendStream,
  signedComment,
  signedCount,
  startRelay,
  upsertFrame,
  viewAnswer,
} from '~/server/services/feature-pages/__tests__/conn-relay';

const SUBJECT = 'urn:data.civitai.com:feature-pages/features/dark-mode';
const key = connKey();
const keys = pinnedKeySet([key.x]);

const refusal = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(FpLiveReadError);
  const { code, reason } = error as FpLiveReadError;
  return `${code}: ${reason}`;
};
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe('verifyConnEntity', () => {
  const comment = () => signedComment(key, 7, { subject: SUBJECT }) as RelayEntity;

  it('accepts a comment signed under a pinned key (the control the refusals are measured against)', async () => {
    await expect(verifyConnEntity(comment(), keys, CONN_SCHEMAS.comment)).resolves.toBeUndefined();
  });

  it('refuses one changed byte of the text as bad_signature', async () => {
    const e = comment();
    e.body.text = `${e.body.text as string}!`;
    expect(await refusal(verifyConnEntity(e, keys, CONN_SCHEMAS.comment))).toBe(
      'refused: signature bad_signature'
    );
  });

  it('refuses a changed seq as bad_signature', async () => {
    const e = comment();
    const signing = e.meta!.signing as { seq: string };
    signing.seq = connSeq(Number(signing.seq) - 1);
    expect(await refusal(verifyConnEntity(e, keys, CONN_SCHEMAS.comment))).toBe(
      'refused: signature bad_signature'
    );
  });

  it('refuses a key that is not pinned as unknown_kid', async () => {
    const other = connKey();
    expect(
      await refusal(
        verifyConnEntity(signedComment(other, 7, { subject: SUBJECT }), keys, CONN_SCHEMAS.comment)
      )
    ).toBe('refused: signature unknown_kid');
  });

  it('refuses another issuer in the header as untrusted_issuer', async () => {
    const e = comment();
    e.meta = { signing: connSigning(e, key, { iss: 'data.civitai.com' }) };
    expect(await refusal(verifyConnEntity(e, keys, CONN_SCHEMAS.comment))).toBe(
      'refused: signature untrusted_issuer'
    );
  });

  it('refuses an entity with no signing as unsigned', async () => {
    const e = comment();
    e.meta = {};
    expect(await refusal(verifyConnEntity(e, keys, CONN_SCHEMAS.comment))).toBe(
      'refused: signature unsigned'
    );
  });

  it('refuses a validly signed answer older than ten minutes, and one too far ahead', async () => {
    const e = comment();
    const seqMs = Number((e.meta!.signing as { seq: string }).seq);
    await expect(
      verifyConnEntity(e, keys, CONN_SCHEMAS.comment, seqMs + 9 * 60_000)
    ).resolves.toBeUndefined();
    expect(
      await refusal(verifyConnEntity(e, keys, CONN_SCHEMAS.comment, seqMs + 11 * 60_000))
    ).toBe('refused: seq_age');
    expect(await refusal(verifyConnEntity(e, keys, CONN_SCHEMAS.comment, seqMs - 3 * 60_000))).toBe(
      'refused: seq_age'
    );
  });

  it('refuses a signed entity of another schema', async () => {
    expect(await refusal(verifyConnEntity(comment(), keys, CONN_SCHEMAS.count))).toBe(
      'refused: schema'
    );
  });
});

describe("the data platform's own signed vector (throwaway key, signed by the host's code)", () => {
  const vector = JSON.parse(
    readFileSync(`${__dirname}/fixtures/fp-conn-sig-vector.json`, 'utf8')
  ) as { jwk: { x: string; kid: string }; entities: RelayEntity[] };
  const [comment, count] = vector.entities;
  const vectorKeys = pinnedKeySet([vector.jwk.x]);
  const at = Number((comment.meta!.signing as { seq: string }).seq);

  it('recomputes the published kid from x', async () => {
    expect(await vectorKeys.keyFor('conn.data.civitai.com', vector.jwk.kid)).toMatchObject({
      x: vector.jwk.x,
    });
  });

  it('verifies both entities', async () => {
    await expect(
      verifyConnEntity(comment, vectorKeys, CONN_SCHEMAS.comment, at)
    ).resolves.toBeUndefined();
    await expect(
      verifyConnEntity(count, vectorKeys, CONN_SCHEMAS.count, at)
    ).resolves.toBeUndefined();
  });

  it('refuses its text tampered as bad_signature, and another pinned key as unknown_kid', async () => {
    const tampered = clone(comment);
    tampered.body.text = 'Test comment, dummy text!';
    expect(await refusal(verifyConnEntity(tampered, vectorKeys, CONN_SCHEMAS.comment, at))).toBe(
      'refused: signature bad_signature'
    );
    expect(await refusal(verifyConnEntity(comment, keys, CONN_SCHEMAS.comment, at))).toBe(
      'refused: signature unknown_kid'
    );
  });
});

describe('parseSubscribeStream in view mode', () => {
  const entity = signedCount(key, SUBJECT, 1);

  it('goes on past live and completes at end', () => {
    const parsed = parseSubscribeStream(upsertFrame(entity) + LIVE + END, undefined, 'view');
    expect(parsed.done).toBe('complete');
    expect([...parsed.records.keys()]).toEqual([entity.urn]);
    expect(parseSubscribeStream(upsertFrame(entity) + LIVE, undefined, 'view').done).toBeNull();
  });

  it.each([
    ['a delete', `event: delete\ndata: ${JSON.stringify({ urn: entity.urn })}\n\n`, 'delete_event'],
    ['an error event', 'event: error\ndata: {}\n\n', 'error_event'],
    ['a frame that does not parse', 'event: upsert\ndata: {nope\n\n', 'unparseable_frame'],
    ['an unknown event', 'event: surprise\ndata: {}\n\n', 'unknown_event:surprise'],
  ])('refuses the answer on %s', (_, frame, reason) => {
    const parsed = parseSubscribeStream(upsertFrame(entity) + frame + END, undefined, 'view');
    expect(parsed).toMatchObject({ done: 'refused', reason });
  });

  it('still skips those in live mode (the recipe runner)', () => {
    const parsed = parseSubscribeStream(
      upsertFrame(entity) + 'event: upsert\ndata: {nope\n\n' + LIVE,
      undefined,
      'live'
    );
    expect(parsed.done).toBe('live');
    expect(parsed.records.size).toBe(1);
  });
});

describe('over a local relay', () => {
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  const serve = async (answer: Parameters<typeof startRelay>[0]) => {
    relay = await startRelay(answer);
    envMock.set({ FEATURE_PAGES_CONN_URL: relay.url, FEATURE_PAGES_CONN_KEYS: [key.x] });
    return relay;
  };
  beforeEach(() => {
    envMock.set({ LOGGING: [] });
    installFakeCacheRedis();
  });
  afterEach(async () => {
    await relay?.close();
    relay = undefined;
  });
  const subjectOf = (q: URLSearchParams) =>
    (JSON.parse(q.get('view_args')!) as { subject: string }).subject;

  it('answers a second count from the cache, and asks the relay again for another subject', async () => {
    const other = `${SUBJECT}-2`;
    const r = await serve((q, res) =>
      sendStream(res, viewAnswer([signedCount(key, subjectOf(q), 4)]))
    );
    await countLiveComments({ subject: SUBJECT });
    await expect(countLiveComments({ subject: SUBJECT })).resolves.toEqual({ count: 4 });
    expect(r.seen).toHaveLength(1);
    await expect(countLiveComments({ subject: other })).resolves.toEqual({ count: 4 });
    expect(r.seen.map(subjectOf)).toEqual([SUBJECT, other]);
  });

  // A weak check: without the single-flight only the elapsed time differs (the cache lock wait).
  it('asks the relay once for concurrent reads of one subject, and once per subject', async () => {
    const held: Array<() => void> = [];
    const r = await serve((q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      held.push(() => res.end(viewAnswer([signedCount(key, subjectOf(q), 3)])));
    });
    const other = `${SUBJECT}-2`;
    const reads = [SUBJECT, SUBJECT, SUBJECT, SUBJECT, other].map((subject) =>
      countLiveComments({ subject })
    );
    await expect.poll(() => held.length).toBe(2);
    await new Promise((done) => setTimeout(done, 50));
    expect(r.seen.map(subjectOf).sort()).toEqual([SUBJECT, other].sort());
    const released = Date.now();
    held.forEach((end) => end());
    expect(await Promise.all(reads)).toEqual(Array(5).fill({ count: 3 }));
    // Joined on this pod, not waiting out another holder's cache lock (2 s).
    expect(Date.now() - released).toBeLessThan(1_000);
  });

  it('does not cache a failure: the next read asks the relay again', async () => {
    let status = 503;
    const r = await serve((_, res) =>
      status === 200
        ? sendStream(res, viewAnswer([signedCount(key, SUBJECT, 2)]))
        : void res.writeHead(status).end()
    );
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe('upstream: status 503');
    status = 200;
    await expect(countLiveComments({ subject: SUBJECT })).resolves.toEqual({ count: 2 });
    expect(r.seen).toHaveLength(2);
  });

  it('counts a verified answer, asking the pinned count view for the subject', async () => {
    const r = await serve((_, res) => sendStream(res, viewAnswer([signedCount(key, SUBJECT, 4)])));
    await expect(countLiveComments({ subject: SUBJECT })).resolves.toEqual({ count: 4 });
    expect(Object.fromEntries(r.seen[0])).toEqual({
      schema: CONN_SCHEMAS.count,
      view: CONN_VIEWS.count,
      view_args: JSON.stringify({ subject: SUBJECT }),
    });
  });

  it('refuses a tampered count', async () => {
    const entity = signedCount(key, SUBJECT, 4);
    entity.body.count = 40;
    await serve((_, res) => sendStream(res, viewAnswer([entity])));
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe(
      'refused: signature bad_signature'
    );
  });

  it('refuses a verified count for another subject', async () => {
    const other = 'urn:data.civitai.com:feature-pages/features/other';
    await serve((_, res) => sendStream(res, viewAnswer([signedCount(key, other, 4)])));
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe('refused: subject');
  });

  it('refuses a count answer of no entity or more than one, and one with a malformed count URN', async () => {
    const count = signedCount(key, SUBJECT, 4);
    let entities: object[] = [];
    await serve((_, res) => sendStream(res, viewAnswer(entities)));
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe('refused: count_entities');
    entities = [count, { ...count, urn: `${count.urn}0` }];
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe(
      'refused: too_many_entities'
    );
    await relay!.close();
    const bad = { ...count, urn: 'urn:conn.data.civitai.com:comment-counts/not-hex' };
    const { meta: _, ...unsigned } = bad;
    await serve((_, res) =>
      sendStream(res, viewAnswer([{ ...unsigned, meta: { signing: connSigning(unsigned, key) } }]))
    );
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe('refused: count_urn');
  });

  it('fails a stream that closes before end as truncated', async () => {
    await serve((_, res) => sendStream(res, upsertFrame(signedCount(key, SUBJECT, 4)) + LIVE));
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe('upstream: truncated');
  });

  it('fails a relay that holds the stream open as a timeout, within the wall clock', async () => {
    await serve((_, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(upsertFrame(signedCount(key, SUBJECT, 4)));
    });
    const started = Date.now();
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe('upstream: timeout');
    expect(Date.now() - started).toBeLessThan(4_500);
  });

  it('fails a non-200', async () => {
    await serve((_, res) => void res.writeHead(503).end());
    expect(await refusal(countLiveComments({ subject: SUBJECT }))).toBe('upstream: status 503');
  });

  const reads = {
    count: () => countLiveComments({ subject: SUBJECT }),
    list: () => listLiveComments({ subject: SUBJECT, limit: 20, viewerId: 1 }),
  };
  it.each(
    (['count', 'list'] as const).flatMap((read) =>
      [
        { FEATURE_PAGES_CONN_URL: undefined },
        { FEATURE_PAGES_CONN_URL: '' },
        { FEATURE_PAGES_CONN_KEYS: undefined },
        { FEATURE_PAGES_CONN_KEYS: [] },
      ].map((unset) => ({ read, unset }))
    )
  )(
    '$read answers not_configured with $unset, asking the relay nothing',
    async ({ read, unset }) => {
      await serve((_, res) => sendStream(res, viewAnswer([signedCount(key, SUBJECT, 4)])));
      envMock.set(unset);
      expect(await refusal(reads[read]())).toBe('not_configured: env');
      expect(relay!.seen).toHaveLength(0);
    }
  );

  it.each([
    ['not json', 'not json'],
    ['an empty list', '[]'],
    ['a key of another curve', JSON.stringify([{ kty: 'OKP', crv: 'X25519', x: key.x }])],
    ['a short x', JSON.stringify([{ kty: 'OKP', crv: 'Ed25519', x: 'abc' }])],
  ])('parses FEATURE_PAGES_CONN_KEYS of %s as unset', (_, raw) => {
    expect(serverSchema.shape.FEATURE_PAGES_CONN_KEYS.parse(raw)).toBeUndefined();
    const good = JSON.stringify([{ kty: 'OKP', crv: 'Ed25519', x: key.x }]);
    expect(serverSchema.shape.FEATURE_PAGES_CONN_KEYS.parse(good)).toEqual([key.x]);
  });

  // One subject each: reads of one subject share a single relay call.
  const subjects = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => `${SUBJECT}-${from + i}`);

  it('refuses as busy when another pod holds the refresh lock through every retry', async () => {
    const relay = await serve((q, res) =>
      sendStream(res, viewAnswer([signedCount(key, subjectOf(q), 1)]))
    );
    const cacheKey = `${REDIS_KEYS.CACHES.FEATURE_PAGES_LIVE_READ}:count:${SUBJECT}`;
    await redisMock.redis.setNxKeepTtlWithEx(`${REDIS_KEYS.CACHE_LOCKS}:${cacheKey}`, '1', 600);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const read = refusal(countLiveComments({ subject: SUBJECT }));
      await vi.runAllTimersAsync();
      expect(await read).toBe('upstream: busy');
    } finally {
      vi.useRealTimers();
    }
    expect(relay.seen).toHaveLength(0);
  });

  it('refuses the 17th read in flight as busy, and frees every slot after the reads end', async () => {
    const held: Array<() => void> = [];
    await serve((q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      held.push(() => res.end(viewAnswer([signedCount(key, subjectOf(q), 1)])));
    });
    const reads = subjects(16).map((subject) =>
      countLiveComments({ subject }).catch((e: unknown) => e)
    );
    await expect.poll(() => held.length).toBe(16);
    expect(await refusal(countLiveComments({ subject: `${SUBJECT}-16` }))).toBe('upstream: busy');
    held.forEach((end) => end());
    expect(await Promise.all(reads)).toEqual(Array(16).fill({ count: 1 }));
    held.length = 0;
    const after = countLiveComments({ subject: `${SUBJECT}-17` });
    await expect.poll(() => held.length).toBe(1);
    held[0]();
    await expect(after).resolves.toEqual({ count: 1 });
  });

  it('frees the slot of a read that timed out', async () => {
    let hang = true;
    await serve((q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!hang) res.end(viewAnswer([signedCount(key, subjectOf(q), 2)]));
    });
    const reads = subjects(16).map((subject) =>
      countLiveComments({ subject }).catch((e: FpLiveReadError) => e.reason)
    );
    expect(await Promise.all(reads)).toEqual(Array(16).fill('timeout'));
    hang = false;
    await expect(countLiveComments({ subject: SUBJECT })).resolves.toEqual({ count: 2 });
  });

  describe('the moderator diagnostic', () => {
    const discovery = viewAnswer([
      { urn: CONN_VIEWS.list, schemas: [CONN_SCHEMAS.view], rev: '1', body: {} },
      { urn: CONN_VIEWS.count, schemas: [CONN_SCHEMAS.view], rev: '1', body: {} },
    ]);

    it('is serving when the count verifies, with the raw entity and its meta', async () => {
      const count = signedCount(key, SUBJECT, 0);
      await serve((q, res) => sendStream(res, q.get('view') ? viewAnswer([count]) : discovery));
      const result = await runLiveReadDiagnostic(SUBJECT);
      expect(result.verdict).toBe('serving');
      expect(result.steps.discovery).toMatchObject({
        ok: true,
        body: { listed: { list: true, count: true } },
      });
      expect(result.steps.count).toMatchObject({
        ok: true,
        verified: true,
        body: { count: 0, raw: [{ urn: count.urn, meta: count.meta }] },
      });
    });

    it('is failing on a tampered count, still returning the raw entity', async () => {
      const count = signedCount(key, SUBJECT, 0);
      count.body.count = 9;
      await serve((q, res) => sendStream(res, q.get('view') ? viewAnswer([count]) : discovery));
      const result = await runLiveReadDiagnostic(SUBJECT);
      expect(result.verdict).toBe('failing');
      expect(result.steps.count).toMatchObject({
        ok: false,
        verified: false,
        code: 'refused',
        reason: 'signature bad_signature',
        body: { raw: [{ urn: count.urn, body: { count: 9 }, meta: count.meta }] },
      });
    });

    it('is failing with the relay status when the relay refuses, and lists missing views', async () => {
      await serve(
        (q, res) => void (q.get('view') ? res.writeHead(503).end() : sendStream(res, END))
      );
      const result = await runLiveReadDiagnostic(SUBJECT);
      expect(result.verdict).toBe('failing');
      expect(result.steps.discovery).toMatchObject({
        ok: false,
        httpStatus: 200,
        body: { listed: { list: false, count: false }, raw: [] },
      });
      expect(result.steps.count).toMatchObject({ ok: false, httpStatus: 503, code: 'upstream' });
    });

    it('is not_configured with the env unset, and calls nothing', async () => {
      const r = await serve((_, res) => sendStream(res, discovery));
      envMock.set({ FEATURE_PAGES_CONN_URL: undefined });
      expect((await runLiveReadDiagnostic(SUBJECT)).verdict).toBe('not_configured');
      expect(r.seen).toHaveLength(0);
    });
  });
});

describe("readSubscribe with the recipe runner's options", () => {
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  afterEach(async () => relay?.close());

  it('completes a reply slower than 3 s and larger than 2 MB', async () => {
    const big = {
      urn: 'urn:data.civitai.com:x/1',
      schemas: [],
      rev: 1,
      body: { pad: 'x'.repeat(2.5 * 1024 * 1024) },
    };
    relay = await startRelay((_, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(upsertFrame(big));
      setTimeout(() => res.end(LIVE), 3_300);
    });
    const read = await readSubscribe(`${relay.url}/subscribe`, {
      mode: 'live',
      timeoutMs: 10_000,
      maxBytes: undefined,
      wallClockMs: undefined,
    });
    expect(read).toMatchObject({ kind: 'stream', done: 'live' });
    expect(read.kind === 'stream' && read.records.has(big.urn)).toBe(true);
  }, 15_000);

  const live = {
    mode: 'live' as const,
    timeoutMs: 2_000,
    maxBytes: undefined,
    wallClockMs: undefined,
  };

  it('asks for an event stream, and closes the connection once the stream is live', async () => {
    let accept: string | undefined;
    let closed!: Promise<void>;
    relay = await startRelay((_, res) => {
      accept = res.req.headers.accept;
      closed = new Promise((resolve) => res.on('close', () => resolve()));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(LIVE);
    });
    await expect(readSubscribe(`${relay.url}/subscribe`, live)).resolves.toMatchObject({
      kind: 'stream',
      done: 'live',
    });
    await closed;
    expect(accept).toBe('text/event-stream');
  });

  it('reports a refusal status as http, without reading a body', async () => {
    relay = await startRelay((_, res) => void res.writeHead(429).end('slow down'));
    await expect(readSubscribe(`${relay.url}/subscribe`, live)).resolves.toEqual({
      kind: 'http',
      status: 429,
    });
  });

  it('throws on a socket destroyed mid-stream, and on a refused connection', async () => {
    relay = await startRelay((_, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(upsertFrame(signedCount(key, SUBJECT, 1)));
      setTimeout(() => res.socket?.destroy(), 20);
    });
    await expect(readSubscribe(`${relay.url}/subscribe`, live)).rejects.toThrow();
    const url = relay.url;
    await relay.close();
    relay = undefined;
    await expect(readSubscribe(`${url}/subscribe`, live)).rejects.toThrow();
  });

  it('stops a hung stream at the wall clock', async () => {
    relay = await startRelay((_, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(upsertFrame(signedCount(key, SUBJECT, 1)));
    });
    const started = Date.now();
    await expect(
      readSubscribe(`${relay.url}/subscribe`, { ...live, timeoutMs: 60_000, wallClockMs: 300 })
    ).resolves.toMatchObject({ kind: 'stopped', reason: 'wall_clock' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
