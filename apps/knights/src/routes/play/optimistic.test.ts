import { describe, expect, it, vi } from 'vitest';
import {
  BUFFER_TARGET,
  SENT_KEPT_MS,
  createHeadWaiter,
  refillCount,
  MAX_EXCLUDED,
  createItemBuffer,
  createSerialQueue,
  createVoteTracker,
  describeOutcome,
  itemKey,
  markPress,
  postVote,
  NETWORK_NOTICE,
  refusedNote,
  refusalNote,
  skillCheckCue,
  sendWithRetry,
} from './optimistic';
import type { PickedItem } from './optimistic';
import { REPEAT_FLOOR_MS } from '$lib/server/hidden/config';

describe('createVoteTracker', () => {
  it('lets an item be sent once and refuses a second send of the same key, whatever its token', () => {
    const tracker = createVoteTracker();
    expect(tracker.claim('ka', 'ta1')).toBe(true);
    expect(tracker.claim('ka', 'ta1')).toBe(false);
    expect(tracker.claim('ka', 'ta2')).toBe(false);
    expect(tracker.claim('kb', 'tb')).toBe(true);
  });

  it('recognises a re-issued token for an item that was already sent, by its key', () => {
    const tracker = createVoteTracker();
    tracker.claim('ka', 'ta1');
    expect(tracker.has('ka')).toBe(true);
    expect(tracker.has('kb')).toBe(false);
  });

  it('forgets a settled item after a day, so a page left open can take the same check again', () => {
    vi.useFakeTimers();
    try {
      const tracker = createVoteTracker();
      tracker.claim('ka', 'ta');
      tracker.claim('kb', 'tb');
      tracker.settle('ka');
      vi.advanceTimersByTime(86_400_000 - 1);
      expect(tracker.has('ka')).toBe(true);
      vi.advanceTimersByTime(1);
      expect(tracker.has('ka')).toBe(false);
      expect(tracker.claim('ka', 'ta2')).toBe(true);
      expect(tracker.has('kb')).toBe(true);
      tracker.settle('ka');
      vi.advanceTimersByTime(86_400_000);
      expect(tracker.has('ka')).toBe(false);
      expect(tracker.excluded('now')).toEqual(['tb', 'now']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forgets a sent item before the server would serve it again', () => {
    expect(SENT_KEPT_MS).toBeLessThan(REPEAT_FLOOR_MS);
  });

  it('lets an item be sent again once a vote that never reached the server is released', () => {
    const tracker = createVoteTracker();
    expect(tracker.claim('ka', 'ta')).toBe(true);
    tracker.release('ka');
    expect(tracker.has('ka')).toBe(false);
    expect(tracker.claim('ka', 'ta')).toBe(true);
    expect(tracker.excluded('tb')).toEqual(['ta', 'tb']);
  });

  it('counts the votes in flight until each settles, never below zero', () => {
    const tracker = createVoteTracker();
    tracker.claim('ka', 'ta');
    tracker.claim('kb', 'tb');
    expect(tracker.pending).toBe(2);
    tracker.settle();
    tracker.settle();
    tracker.settle();
    expect(tracker.pending).toBe(0);
  });

  it('names the tokens to leave out of the next stretch: the ones sent and the one on screen, newest last', () => {
    const tracker = createVoteTracker();
    tracker.claim('ka', 'ta');
    tracker.claim('kb', 'tb');
    expect(tracker.excluded('tc')).toEqual(['ta', 'tb', 'tc']);
    expect(tracker.excluded('tb')).toEqual(['ta', 'tb']);
  });

  it('lists as voting only the votes still in flight: not skips, not settled votes, not avoided items', () => {
    const tracker = createVoteTracker();
    tracker.claim('a', 'ta', false); // a skip
    tracker.claim('b', 'tb');
    tracker.claim('c', 'tc');
    tracker.avoid('td');
    tracker.settle('b');
    expect(tracker.voting()).toEqual(['tc']);
    tracker.settle('c');
    expect(tracker.voting()).toEqual([]);
  });

  it('keeps only the most recent items, so the query stays small', () => {
    const tracker = createVoteTracker();
    for (let i = 0; i < MAX_EXCLUDED + 3; i += 1) tracker.claim(`k${i}`, `t${i}`);
    const excluded = tracker.excluded('now');
    expect(excluded).toHaveLength(MAX_EXCLUDED);
    expect(excluded.at(-1)).toBe('now');
    expect(excluded.at(-2)).toBe(`t${MAX_EXCLUDED + 2}`);
  });

  it('has room for a full buffer, the one on screen and a few votes in flight', () => {
    expect(MAX_EXCLUDED).toBeGreaterThanOrEqual(BUFFER_TARGET + 1 + 5);
  });

  it('leaves out an item whose image would not decode, without counting it as sent', () => {
    const tracker = createVoteTracker();
    tracker.avoid('tbad');
    tracker.avoid('tbad');
    expect(tracker.has('kbad')).toBe(false);
    expect(tracker.pending).toBe(0);
    tracker.claim('ka', 'ta');
    expect(tracker.excluded('tc')).toEqual(['tbad', 'ta', 'tc']);
  });

  it('never lets avoided items push the cap past MAX_EXCLUDED', () => {
    const tracker = createVoteTracker();
    for (let i = 0; i < MAX_EXCLUDED * 2; i += 1) tracker.avoid(`bad${i}`);
    expect(tracker.excluded('now')).toHaveLength(MAX_EXCLUDED);
    expect(tracker.excluded('now').at(-1)).toBe('now');
  });
});

describe('describeOutcome', () => {
  it('treats a success as nothing to say', () => {
    expect(describeOutcome({ type: 'success', status: 200, data: { success: true } })).toEqual({
      ok: true,
    });
  });

  it('carries a refused vote message and does not resync for an item that is simply settled', () => {
    expect(
      describeOutcome({
        type: 'failure',
        status: 409,
        data: { message: 'You have already judged this one.', reason: 'already-voted' },
      })
    ).toEqual({
      ok: false,
      message: 'You have already judged this one.',
      resync: false,
      stale: false,
    });
  });

  it.each(['not-open', 'not-eligible', 'unavailable'])(
    'marks a vote refused as %s stale: the item moved on while it waited in the buffer',
    (reason) => {
      expect(
        describeOutcome({
          type: 'failure',
          status: 409,
          data: { message: 'This one has already been settled.', reason },
        })
      ).toMatchObject({ ok: false, stale: true });
    }
  );

  it('does not mark a refusal stale from its message alone', () => {
    expect(
      describeOutcome({
        type: 'failure',
        status: 409,
        data: { message: 'This one has already been settled.' },
      })
    ).toMatchObject({ stale: false });
  });

  it('resyncs when the server paces the player, because the page must show the rest', () => {
    expect(
      describeOutcome({
        type: 'failure',
        status: 429,
        data: { message: 'You are judging too quickly. Rest a little.', lockoutSeconds: 30 },
      })
    ).toMatchObject({ ok: false, resync: true });
  });

  it('falls back to a plain message when the failure carries none, and for a lost connection', () => {
    expect(describeOutcome({ type: 'failure', status: 500 })).toMatchObject({
      ok: false,
      message: expect.stringMatching(/could not be recorded/),
    });
    expect(describeOutcome(null)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/connection/i),
      resync: false,
    });
  });

  it('resyncs on a redirect or error, where the page no longer matches the session', () => {
    expect(describeOutcome({ type: 'redirect' })).toMatchObject({ ok: false, resync: true });
    expect(describeOutcome({ type: 'error' })).toMatchObject({ ok: false, resync: true });
  });
});

const picked = (id: string, key = id): PickedItem => ({
  question: { key: 'q', kind: 'rating', prompt: 'Rate it', options: [] },
  item: { id, key, src: `cdn/${id}`, width: 1, height: 1, live: `live-${id}` },
  banner: null,
  category: null,
});
const never = () => false;

describe('itemKey', () => {
  it('is the question and the image, so a re-sealed token for the same item has the same key', () => {
    expect(itemKey('q', 'cdn/a.jpg')).toBe(itemKey('q', 'cdn/a.jpg'));
    expect(itemKey('q', 'cdn/a.jpg')).not.toBe(itemKey('yesno', 'cdn/a.jpg'));
    expect(itemKey('q', 'cdn/a.jpg')).not.toBe(itemKey('q', 'cdn/b.jpg'));
  });
});

describe('createItemBuffer', () => {
  const fill = (buffer: ReturnType<typeof createItemBuffer>, ids: string[]) =>
    ids.forEach((id) => buffer.enqueue(picked(id), never));
  const decode = (buffer: ReturnType<typeof createItemBuffer>) => {
    const started = buffer.toDecode().map((it) => it.item.id);
    started.forEach((id) => buffer.markDecoded(id));
    return started;
  };

  it('hands items out in the order they were enqueued, the head only once it is decoded', () => {
    const buffer = createItemBuffer();
    fill(buffer, ['a', 'b']);
    expect(buffer.peek()).toBeNull();
    decode(buffer);
    expect(buffer.peek()?.item.id).toBe('a');
    expect(buffer.next()?.item.id).toBe('a');
    expect(buffer.next()?.item.id).toBe('b');
    expect(buffer.next()).toBeNull();
  });

  it('drops the items whose live key is named, and returns their keys', () => {
    const buffer = createItemBuffer();
    fill(buffer, ['a', 'b', 'c']);
    expect(buffer.dropLive(new Set(['live-a', 'live-c', 'live-x']))).toEqual(['a', 'c']);
    expect(buffer.tokens()).toEqual(['b']);
  });

  it('asks to decode only the first three, and only once each', () => {
    const buffer = createItemBuffer();
    fill(buffer, ['a', 'b', 'c', 'd', 'e']);
    expect(buffer.toDecode().map((it) => it.item.id)).toEqual(['a', 'b', 'c']);
    expect(buffer.toDecode()).toEqual([]);
    expect(buffer.readyCount).toBe(0);
    buffer.markDecoded('a');
    expect(buffer.readyCount).toBe(1);
  });

  // The layering, at a buffer deeper than the default: downloaded items wait behind the decoded window.
  const deep = () => createItemBuffer({ total: 10, ready: 3, refillAt: 5 });

  it('promotes the next downloaded item to be decoded when a ready one is consumed', () => {
    const buffer = deep();
    fill(buffer, ['a', 'b', 'c', 'd', 'e']);
    expect(decode(buffer)).toEqual(['a', 'b', 'c']);
    expect(buffer.next()?.item.id).toBe('a');
    expect(buffer.toDecode().map((it) => it.item.id)).toEqual(['d']);
    expect(buffer.peek()?.item.id).toBe('b');
    buffer.markDecoded('d');
    expect(buffer.readyCount).toBe(3);
  });

  it('promotes the next item when a ready one is dropped, and fills the window as items arrive', () => {
    const buffer = deep();
    fill(buffer, ['a', 'b']);
    expect(decode(buffer)).toEqual(['a', 'b']);
    fill(buffer, ['c', 'd']);
    expect(decode(buffer)).toEqual(['c']);
    buffer.drop('a');
    expect(decode(buffer)).toEqual(['d']);
  });

  it('ignores a decode that finishes after its item left', () => {
    const buffer = createItemBuffer();
    fill(buffer, ['a']);
    buffer.toDecode();
    buffer.drop('a');
    expect(buffer.markDecoded('a')).toBe(false);
    expect(buffer.readyCount).toBe(0);
  });

  it('refuses a repeat or an item the caller already knows, in either layer, and anything past the total', () => {
    const buffer = createItemBuffer({ total: 4, ready: 2, refillAt: 2 });
    expect(buffer.enqueue(picked('a'), never)).toBe(true);
    decode(buffer);
    expect(buffer.enqueue(picked('a'), never)).toBe(false);
    expect(buffer.enqueue(picked('b'), (key) => key === 'b')).toBe(false);
    expect(buffer.enqueue(picked('c'), never)).toBe(true);
    expect(buffer.enqueue(picked('c'), never)).toBe(false);
    expect(buffer.enqueue(picked('d'), never)).toBe(true);
    expect(buffer.enqueue(picked('e'), never)).toBe(true);
    expect(buffer.enqueue(picked('f'), never)).toBe(false);
    expect(buffer.tokens()).toEqual(['a', 'c', 'd', 'e']);
  });

  it('treats the same key under a different token as a repeat', () => {
    const buffer = createItemBuffer();
    expect(buffer.enqueue(picked('token-1', 'same'), never)).toBe(true);
    expect(buffer.enqueue(picked('token-2', 'same'), never)).toBe(false);
    expect(buffer.enqueue(picked('token-3', 'sent'), (key) => key === 'sent')).toBe(false);
    expect(buffer.tokens()).toEqual(['token-1']);
  });

  it('asks for more once 3 or fewer are buffered, and for enough to reach 6', () => {
    const buffer = createItemBuffer();
    expect(buffer.needsRefill()).toBe(true);
    expect(buffer.missing()).toBe(6);
    fill(buffer, ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(buffer.size).toBe(6);
    expect(buffer.needsRefill()).toBe(false);
    expect(buffer.missing()).toBe(0);
    buffer.next();
    buffer.next();
    expect(buffer.needsRefill()).toBe(false);
    buffer.next();
    expect(buffer.needsRefill()).toBe(true);
    expect(buffer.missing()).toBe(3);
  });

  it('drops one item by key and clears all', () => {
    const buffer = createItemBuffer();
    for (const id of ['a', 'b', 'c']) buffer.enqueue(picked(`t${id}`, id), never);
    buffer.drop('b');
    expect(buffer.tokens()).toEqual(['ta', 'tc']);
    buffer.clear();
    expect(buffer.size).toBe(0);
    expect(buffer.readyCount).toBe(0);
  });
});

describe('refillCount', () => {
  it('asks for only the ready layer while the buffer is empty, so the first swap is not held behind a long request', () => {
    expect(refillCount(0)).toBe(3);
  });

  it('tops up to the full buffer otherwise, always asking for at least one', () => {
    expect(refillCount(1)).toBe(5);
    expect(refillCount(3)).toBe(3);
    expect(refillCount(BUFFER_TARGET)).toBe(1);
  });
});

describe('createHeadWaiter', () => {
  const head = picked('a');

  it('answers at once with a head that is already decoded', async () => {
    const waiter = createHeadWaiter({ peek: () => head, pending: () => true });
    await expect(waiter.wait(1000)).resolves.toBe(head);
  });

  it('answers at once with nothing when nothing is buffered or on its way', async () => {
    const waiter = createHeadWaiter({ peek: () => null, pending: () => false });
    await expect(waiter.wait(1000)).resolves.toBeNull();
  });

  // The clock never moves in these two, so only notify() can wake the waiter: a no-op notify leaves it pending.
  const drain = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  it('waits for the head to be decoded, then hands it over when woken', async () => {
    vi.useFakeTimers();
    try {
      let ready: PickedItem | null = null;
      const waiter = createHeadWaiter({ peek: () => ready, pending: () => true });
      let result: PickedItem | null | 'waiting' = 'waiting';
      void waiter.wait(60_000).then((value) => (result = value));
      waiter.notify();
      await drain();
      expect(result).toBe('waiting');
      ready = head;
      waiter.notify();
      await drain();
      expect(result).toBe(head);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting with nothing once woken after the buffer empties and no refill is left', async () => {
    vi.useFakeTimers();
    try {
      let pending = true;
      const waiter = createHeadWaiter({ peek: () => null, pending: () => pending });
      let result: PickedItem | null | 'waiting' = 'waiting';
      void waiter.wait(60_000).then((value) => (result = value));
      await drain();
      expect(result).toBe('waiting');
      pending = false;
      waiter.notify();
      await drain();
      expect(result).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after the timeout', async () => {
    vi.useFakeTimers();
    try {
      const waiter = createHeadWaiter({ peek: () => null, pending: () => true });
      const waiting = waiter.wait(1000);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(waiting).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

const busy = { type: 'failure', status: 429, data: { message: 'busy', busy: true } };
const lockout = {
  type: 'failure',
  status: 429,
  data: { message: 'too quick', lockoutSeconds: 600 },
};
const ok = { type: 'success' };

describe('createSerialQueue', () => {
  it('starts a post only after the previous one has settled, and keeps their order', async () => {
    const queue = createSerialQueue();
    let running = 0;
    let mostAtOnce = 0;
    const started: number[] = [];
    const post = (n: number, ms: number) =>
      queue.add(async () => {
        running += 1;
        mostAtOnce = Math.max(mostAtOnce, running);
        started.push(n);
        await new Promise((done) => setTimeout(done, ms));
        running -= 1;
        return n;
      });

    const results = await Promise.all([post(1, 15), post(2, 1), post(3, 5), post(4, 1)]);

    expect(results).toEqual([1, 2, 3, 4]);
    expect(started).toEqual([1, 2, 3, 4]);
    expect(mostAtOnce).toBe(1);
  });

  it('carries on after a post that failed', async () => {
    const queue = createSerialQueue();
    await expect(queue.add(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(queue.add(async () => 'next')).resolves.toBe('next');
  });
});

describe('sendWithRetry', () => {
  it('sends a busy vote again after a wait, and stops once it succeeds', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(busy)
      .mockResolvedValueOnce(busy)
      .mockResolvedValue(ok);
    const wait = vi.fn(async () => undefined);

    expect(await sendWithRetry(send, wait, [10, 20, 30])).toBe(ok);
    expect(send).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[10], [20]]);
  });

  it('gives up after its last retry and reports the vote as not recorded, without a lockout', async () => {
    const send = vi.fn(async () => busy);
    const result = await sendWithRetry(send, async () => undefined, [1, 1, 1]);

    expect(send).toHaveBeenCalledTimes(4);
    expect(describeOutcome(result)).toEqual({
      ok: false,
      message: 'busy',
      resync: false,
      stale: false,
    });
  });

  it('does not resend a real cooldown, which still asks for the lockout screen', async () => {
    const send = vi.fn(async () => lockout);
    const wait = vi.fn(async () => undefined);
    const result = await sendWithRetry(send, wait);

    expect(send).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
    expect(describeOutcome(result)).toMatchObject({ ok: false, resync: true });
  });

  it('does not resend a vote that never reached the server', async () => {
    const send = vi.fn(async () => null);
    expect(await sendWithRetry(send, async () => undefined)).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('refusalNote', () => {
  it('says nothing for a stale item: the player has moved on and did nothing wrong', () => {
    expect(
      refusalNote({
        ok: false,
        message: 'This one has already been settled.',
        resync: false,
        stale: true,
      })
    ).toBeNull();
  });

  it('keeps the note for any other refusal', () => {
    expect(
      refusalNote({
        ok: false,
        message: 'You have already judged this one.',
        resync: false,
        stale: false,
      })
    ).toBe(refusedNote('You have already judged this one.'));
    expect(refusalNote({ ok: false, message: NETWORK_NOTICE, resync: false, stale: false })).toBe(
      NETWORK_NOTICE
    );
  });
});

describe('refusedNote', () => {
  it('says the press was not counted, once', () => {
    expect(refusedNote('This one has already been settled.')).toBe(
      'This one has already been settled. That judgment was not counted.'
    );
    expect(refusedNote(NETWORK_NOTICE)).toBe(NETWORK_NOTICE);
  });
});

describe('skillCheckCue', () => {
  const check = (verdict: string) => ({ success: true, check: { verdict, smites: 1 } });

  it('cheers a right skill check only while a smite weighed on the player when they answered', () => {
    expect(skillCheckCue(check('correct'), 1)).toBe('+1 toward your next heart');
    expect(skillCheckCue(check('correct'), 0)).toBeNull();
    expect(skillCheckCue(check('failed'), 2)).toBeNull();
    expect(skillCheckCue({ success: true }, 2)).toBeNull();
    expect(skillCheckCue(undefined, 2)).toBeNull();
  });

  it('says a shield was spent when it blocked the smite', () => {
    const shielded = {
      success: true,
      check: { verdict: 'failed', consequence: 'shielded', smites: 0 },
    };
    expect(skillCheckCue(shielded, 0)).toBe('Shield used: it blocked a smite');
    const smitten = {
      success: true,
      check: { verdict: 'failed', consequence: 'smite', smites: 1 },
    };
    expect(skillCheckCue(smitten, 0)).toBeNull();
  });
});

describe('postVote', () => {
  const setup = (sends: (signal: AbortSignal) => Promise<{ reached: boolean; result: any }>) => {
    const tracker = createVoteTracker();
    const failures: unknown[] = [];
    const onSettled = vi.fn(async () => undefined);
    const queue = createSerialQueue();
    const post = (key: string, send = sends) => {
      tracker.claim(key, `t-${key}`);
      return postVote(key, {
        queue,
        tracker,
        send,
        wait: async () => undefined,
        onFailure: (outcome) => failures.push(outcome),
        onSettled,
        timeoutMs: 20,
        retryDelays: [1, 1],
      });
    };
    return { tracker, failures, onSettled, post };
  };
  const hangs = (signal: AbortSignal) =>
    new Promise<{ reached: boolean; result: null }>((done) =>
      signal.addEventListener('abort', () => done({ reached: false, result: null }))
    );

  it('hands a recorded vote its answer, and a refused one none', async () => {
    const tracker = createVoteTracker();
    const onSuccess = vi.fn();
    const check = { verdict: 'correct', consequence: null, smites: 1, reset: false };
    const results = [
      { type: 'success', status: 200, data: { success: true, check } },
      { type: 'failure', status: 409, data: { message: 'nope' } },
    ];
    for (const key of ['a', 'b']) {
      tracker.claim(key, `t-${key}`);
      await postVote(key, {
        queue: createSerialQueue(),
        tracker,
        send: async () => ({ reached: true, result: results.shift()! }),
        wait: async () => undefined,
        onFailure: () => undefined,
        onSuccess,
        onSettled: async () => undefined,
      });
    }
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith({ success: true, check });
  });

  it('shows the heart cue for a right skill check under a smite, and still settles the vote', async () => {
    const tracker = createVoteTracker();
    tracker.claim('a', 't-a');
    const check = { verdict: 'correct', consequence: null, smites: 1, reset: false };
    let cue: string | null = null;
    const onSettled = vi.fn(async () => undefined);
    await postVote('a', {
      queue: createSerialQueue(),
      tracker,
      send: async () => ({
        reached: true,
        result: { type: 'success', status: 200, data: { success: true, check } },
      }),
      wait: async () => undefined,
      onFailure: () => undefined,
      onSuccess: (data) => (cue = skillCheckCue(data, 1)),
      onSettled,
    });
    expect(cue).toBe('+1 toward your next heart');
    expect(onSettled).toHaveBeenCalledOnce();
  });

  it('settles the vote even when the success handler throws', async () => {
    const tracker = createVoteTracker();
    tracker.claim('a', 't-a');
    const onSettled = vi.fn(async () => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await postVote('a', {
      queue: createSerialQueue(),
      tracker,
      send: async () => ({ reached: true, result: ok }),
      wait: async () => undefined,
      onFailure: () => undefined,
      onSuccess: () => {
        throw new Error('boom');
      },
      onSettled,
    });
    expect(onSettled).toHaveBeenCalledOnce();
  });

  it.each([409, 500])(
    'frees the item of a report refused with %s, and no other refused judgment',
    async (status) => {
      const refusal = (data: Record<string, unknown>) => async () => ({
        reached: true,
        result: { type: 'failure', status, data },
      });
      const { tracker, post } = setup(refusal({ message: 'no', reportRefused: true }));
      await post('a');
      await post('b', refusal({ message: 'no' }));
      expect(tracker.has('a')).toBe(false);
      expect(tracker.has('b')).toBe(true);
    }
  );

  it('gives up on a hung post, frees its item, and lets the votes queued behind it go out', async () => {
    const sends = [hangs, async () => ({ reached: true, result: ok })];
    const { tracker, failures, post } = setup(async (signal) => sends.shift()!(signal));

    await Promise.all([post('a'), post('b')]);

    expect(tracker.has('a')).toBe(false);
    expect(tracker.has('b')).toBe(true);
    expect(tracker.pending).toBe(0);
    expect(failures).toEqual([
      { ok: false, message: expect.stringMatching(/connection/i), resync: false, stale: false },
    ]);
  });

  it('marks its own vote settled, so the next stretch stops counting it as in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const { tracker, post } = setup(async () => {
      await gate;
      return { reached: true, result: ok };
    });
    const first = post('a');
    const second = post('b');
    expect(tracker.voting()).toEqual(['t-a', 't-b']);
    release();
    await Promise.all([first, second]);
    expect(tracker.voting()).toEqual([]);
    expect(tracker.has('a')).toBe(true);
  });

  it('never has two posts in flight', async () => {
    let running = 0;
    let most = 0;
    const { post } = setup(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((done) => setTimeout(done, 3));
      running -= 1;
      return { reached: true, result: ok };
    });
    await Promise.all([post('a'), post('b'), post('c')]);
    expect(most).toBe(1);
  });

  it('keeps a recorded vote marked sent and clears the pending count when one fails', async () => {
    const results = [ok, lockout];
    const { tracker, failures, post } = setup(async () => ({
      reached: true,
      result: results.shift(),
    }));

    await Promise.all([post('a'), post('b')]);

    expect(tracker.pending).toBe(0);
    expect(tracker.has('a')).toBe(true);
    expect(failures).toEqual([{ ok: false, message: 'too quick', resync: true, stale: false }]);
  });

  it('retries a busy vote and records it', async () => {
    const results = [busy, ok];
    const { tracker, failures, post } = setup(async () => ({
      reached: true,
      result: results.shift(),
    }));
    await post('a');
    expect(failures).toEqual([]);
    expect(tracker.has('a')).toBe(true);
  });

  it('frees the item when the vote is still busy after the last resend', async () => {
    const { tracker, failures, post } = setup(async () => ({ reached: true, result: busy }));
    await post('a');
    expect(tracker.has('a')).toBe(false);
    expect(failures).toEqual([{ ok: false, message: 'busy', resync: false, stale: false }]);
  });

  it('frees the item when a busy vote is followed by a lost connection', async () => {
    const results = [
      { reached: true, result: busy },
      { reached: false, result: null },
    ];
    const { tracker, post } = setup(async () => results.shift()!);
    await post('a');
    expect(tracker.has('a')).toBe(false);
  });

  it('reads the page again once the vote has settled, whatever it came to', async () => {
    const { onSettled, post } = setup(async () => ({ reached: false, result: null }));
    await post('a');
    expect(onSettled).toHaveBeenCalledOnce();
  });
});

describe('press timing on a vote body', () => {
  const clock = (wall: number) => {
    const now = { wall, mono: 1_000 };
    return { now, clock: { wall: () => now.wall, mono: () => now.mono } };
  };

  it('stamps the press time and the live connection state at the press', () => {
    const body = new FormData();
    markPress(body, { connected: true, subscribed: false }, clock(1_797_336_000_000).clock);
    expect(body.get('pressedAt')).toBe('1797336000000');
    expect(body.get('signals')).toBe('10');
    expect(body.has('waitedMs')).toBe(false);
  });

  it('records how long a background vote waited behind the votes queued before it, once, at the start of its post', async () => {
    const { now, clock: fake } = clock(1_797_336_000_000);
    const queue = createSerialQueue();
    const tracker = createVoteTracker();
    let releaseFirst!: () => void;
    const first = queue.add(() => new Promise<void>((done) => (releaseFirst = done)));

    const body = new FormData();
    tracker.claim('b', 't-b');
    const sent: (string | null)[] = [];
    const results = [
      { type: 'failure', status: 429, data: { busy: true } },
      { type: 'success', status: 200, data: { success: true } },
    ];
    const posted = postVote('b', {
      queue,
      tracker,
      onStart: markPress(body, { connected: true, subscribed: true }, fake),
      send: async () => {
        sent.push(String(body.get('waitedMs')));
        now.mono += 500;
        return { reached: true, result: results.shift()! };
      },
      wait: async () => undefined,
      onFailure: () => undefined,
      onSettled: async () => undefined,
      retryDelays: [1],
    });

    await new Promise((done) => setTimeout(done, 0));
    now.mono += 4_100;
    releaseFirst();
    await first;
    await posted;

    // The resend after a busy answer keeps the wait of the first post.
    expect(sent).toEqual(['4100', '4100']);
    expect(body.get('signals')).toBe('11');
  });
});
