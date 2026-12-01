import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';

const { trackSelectorZeroRuns } = await import('~/server/jobs/auto-feature-images');

type Result = Parameters<typeof trackSelectorZeroRuns>[0];

const ran = (picked: number, dryRun = false) =>
  ({
    picked,
    selector: { status: 'ran', dryRun, gateFailed: 0, noVector: 0, preempted: 0, written: 0 },
  } as unknown as Result);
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

describe('trackSelectorZeroRuns', () => {
  it('pages on the second consecutive live zero-pick run, once', async () => {
    const { deps, pages } = fakes();
    await trackSelectorZeroRuns(ran(0), deps);
    expect(pages).toHaveLength(0);
    await trackSelectorZeroRuns(skipped, deps);
    expect(pages).toHaveLength(1);
    await trackSelectorZeroRuns(ran(0), deps);
    expect(pages).toHaveLength(1);
  });

  it('a run that picks resets the count (the control)', async () => {
    const { deps, pages } = fakes();
    await trackSelectorZeroRuns(ran(0), deps);
    await trackSelectorZeroRuns(ran(3), deps);
    await trackSelectorZeroRuns(ran(0), deps);
    expect(pages).toHaveLength(0);
  });

  it('a dry-run selector never counts', async () => {
    const { deps, pages } = fakes();
    await trackSelectorZeroRuns(ran(0, true), deps);
    await trackSelectorZeroRuns(ran(0, true), deps);
    expect(pages).toHaveLength(0);
  });
});
