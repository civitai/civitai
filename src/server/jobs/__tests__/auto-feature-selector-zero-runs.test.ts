import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';

const { trackSelectorZeroRuns } = await import('~/server/jobs/auto-feature-images');

type Result = Parameters<typeof trackSelectorZeroRuns>[0];

/** A finished run: `before` candidates into the selector, `after` out, `picked` by the caps. */
const ran = ({ before, after, picked = after, dryRun = false }: Record<string, number | boolean>) =>
  ({
    picked,
    selector: {
      status: 'ran',
      dryRun,
      before,
      after,
      gateFailed: 0,
      noVector: 0,
      preempted: 0,
      written: 0,
    },
  } as unknown as Result);
const removedAll = ran({ before: 10, after: 0 });
const skipped = { reason: 'selector-vector-read-failed' } as unknown as Result;

/** A counter that behaves like the Redis one, and the pages it would send. */
function fakes() {
  let n = 0;
  const pages: string[] = [];
  return {
    pages,
    deps: {
      incr: async () => ++n,
      reset: async () => {
        n = 0;
        return 1;
      },
      page: async (title: string) => {
        pages.push(title);
        return 'delivered' as const;
      },
    },
  };
}

const feed = async (deps: ReturnType<typeof fakes>['deps'], ...results: Result[]) => {
  for (const r of results) await trackSelectorZeroRuns(r, deps);
};

describe('trackSelectorZeroRuns', () => {
  it('pages once, on the second consecutive live run where the selector removed every candidate', async () => {
    const { deps, pages } = fakes();
    await feed(deps, removedAll);
    expect(pages).toHaveLength(0);
    await feed(deps, removedAll, removedAll);
    expect(pages).toHaveLength(1);
  });

  it('a live run where the selector left candidates resets the count (the control)', async () => {
    const { deps, pages } = fakes();
    // Caps picking nothing from what the selector left is not the selector's doing.
    await feed(deps, removedAll, ran({ before: 10, after: 4, picked: 0 }), removedAll);
    expect(pages).toHaveLength(0);
  });

  it('a skipped or dry run between two emptied runs neither counts nor resets', async () => {
    const { deps, pages } = fakes();
    await feed(deps, removedAll, skipped, ran({ before: 10, after: 0, dryRun: true }), removedAll);
    expect(pages).toHaveLength(1);
  });

  it('never counts an empty window, a skipped run or a dry run', async () => {
    const { deps, pages } = fakes();
    await feed(deps, ran({ before: 0, after: 0 }), ran({ before: 0, after: 0 }));
    await feed(deps, skipped, skipped);
    await feed(
      deps,
      ran({ before: 10, after: 0, dryRun: true }),
      ran({ before: 10, after: 0, dryRun: true })
    );
    expect(pages).toHaveLength(0);
  });
});
