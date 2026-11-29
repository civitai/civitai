import { describe, expect, it, vi } from 'vitest';
import {
  copyGeneratedMediaOnServer,
  SERVER_COPY_ITEM_DEADLINE_MS,
} from '~/components/Post/EditV2/generated-media-server-copy';

const item = (blobId: string) => ({ workflowId: 'wf', blobId });
const trpcError = (code: string, message = code) =>
  Object.assign(new Error(message), { data: { code } });

/** A clock the waits advance, so polling runs without real time. */
function fakeClock() {
  let t = 0;
  return { now: () => t, wait: async (ms: number) => void (t += ms) };
}

describe('copyGeneratedMediaOnServer', () => {
  it('keeps each item with its own outcome, in order', async () => {
    const add = vi.fn(async ({ blobId }: { blobId: string }) => {
      if (blobId === 'a') return { status: 'added' as const, image: { id: 1 } };
      if (blobId === 'b') return { status: 'fallback' as const, cause: 'video-unverified' };
      throw trpcError('BAD_REQUEST', "This output's prompt can't be posted");
    });
    const out = await copyGeneratedMediaOnServer({
      items: [item('a'), item('b'), item('c')],
      postId: 7,
      add,
      status: vi.fn(),
    });
    expect(out.map((o) => [o.item.blobId, o.status])).toEqual([
      ['a', 'added'],
      ['b', 'fallback'],
      ['c', 'error'],
    ]);
    expect(out[2]).toMatchObject({ message: "This output's prompt can't be posted" });
  });

  // Flag off since page load, quota spent, a pod without the route, the server's deadline.
  it.each(['PRECONDITION_FAILED', 'TOO_MANY_REQUESTS', 'NOT_FOUND', 'TIMEOUT'])(
    'sends an item down the browser path on %s',
    async (code) => {
      const [out] = await copyGeneratedMediaOnServer({
        items: [item('a')],
        postId: 7,
        add: async () => {
          throw trpcError(code);
        },
        status: vi.fn(),
      });
      expect(out.status).toBe('fallback');
    }
  );

  it('does not fall back on an error the server may have acted on', async () => {
    const [out] = await copyGeneratedMediaOnServer({
      items: [item('a')],
      postId: 7,
      add: async () => {
        throw new TypeError('Failed to fetch');
      },
      status: vi.fn(),
    });
    expect(out.status).toBe('error');
  });

  it('polls a pending item until it lands, without adding it again', async () => {
    const add = vi.fn(async () => ({ status: 'pending' as const }));
    const status = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'added', image: { id: 9 } });
    const [out] = await copyGeneratedMediaOnServer({
      items: [item('a')],
      postId: 7,
      add,
      status,
      ...fakeClock(),
    });
    expect(out).toMatchObject({ status: 'added', image: { id: 9 } });
    expect(add).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('adds again when the claim it waited on was freed', async () => {
    const add = vi
      .fn()
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'added', image: { id: 3 } });
    const [out] = await copyGeneratedMediaOnServer({
      items: [item('a')],
      postId: 7,
      add,
      status: async () => ({ status: 'none' as const }),
      ...fakeClock(),
    });
    expect(out).toMatchObject({ status: 'added', image: { id: 3 } });
    expect(add).toHaveBeenCalledTimes(2);
  });

  it('falls back on an item still pending at its deadline (the holder died mid-copy)', async () => {
    const clock = fakeClock();
    // Bounded fakes: if the deadline check regresses, the loop ends here and the test fails,
    // instead of spinning on resolved promises and hanging the run.
    let polls = 0;
    const status = async () => {
      polls += 1;
      if (polls > 50) throw new Error('polled past the deadline');
      return { status: 'pending' as const };
    };
    const [out] = await copyGeneratedMediaOnServer({
      items: [item('a')],
      postId: 7,
      add: async () => ({ status: 'pending' as const }),
      status,
      ...clock,
    });
    expect(out).toEqual({ item: item('a'), status: 'fallback' });
    expect(polls).toBeLessThan(50);
    expect(clock.now()).toBeGreaterThanOrEqual(SERVER_COPY_ITEM_DEADLINE_MS);
  });

  it('sends each item its place after the first index', async () => {
    const add = vi.fn(async (_input: { blobId: string; index?: number }) => ({
      status: 'added' as const,
      image: {},
    }));
    await copyGeneratedMediaOnServer({
      items: [item('a'), item('b')],
      postId: 7,
      firstIndex: 4,
      add,
      status: vi.fn(),
    });
    expect(add.mock.calls.map(([input]) => [input.blobId, input.index])).toEqual([
      ['a', 4],
      ['b', 5],
    ]);
  });
});
