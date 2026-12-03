// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import type { act as actType } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import type { ImageV2Stats } from '~/server/selectors/imagev2.selector';
import { useImageStatsFillIn } from '~/components/Image/hooks/useImageStatsFillIn';

const act = (React as unknown as { act: typeof actType }).act;

const stats = (overrides: Partial<ImageV2Stats>): ImageV2Stats => ({
  likeCountAllTime: 0,
  laughCountAllTime: 0,
  heartCountAllTime: 0,
  cryCountAllTime: 0,
  commentCountAllTime: 0,
  collectedCountAllTime: 0,
  tippedAmountCountAllTime: 0,
  dislikeCountAllTime: 0,
  viewCountAllTime: 0,
  statsUnknown: false,
  ...overrides,
});

let root: Root | undefined;
let container: HTMLElement | undefined;

function render(
  imageId: number,
  initial: ImageV2Stats,
  answer: ImageV2Stats | undefined
): { result: () => ImageV2Stats | null | undefined; query: ReturnType<typeof vi.fn> } {
  // Answers only when enabled, as react-query does.
  const query = vi.fn((_input: { id: number }, opts: { enabled: boolean }) => ({
    data: opts.enabled ? answer : undefined,
  }));
  let latest: ImageV2Stats | null | undefined;
  function Probe() {
    latest = useImageStatsFillIn(imageId, initial, query);
    return null;
  }
  container = document.createElement('div');
  root = createRoot(container);
  act(() => root!.render(React.createElement(Probe)));
  return { result: () => latest, query };
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container = undefined;
});

describe('useImageStatsFillIn', () => {
  it('known stats: requests nothing and returns them as they are', () => {
    const known = stats({ likeCountAllTime: 5 });
    const { result, query } = render(7, known, stats({ likeCountAllTime: 99 }));

    expect(query).toHaveBeenCalled();
    expect(query.mock.calls.every(([, opts]) => opts.enabled === false)).toBe(true);
    expect(result()).toBe(known);
  });

  it('unknown stats: requests this image and draws the answer', () => {
    const { result, query } = render(
      7,
      stats({ statsUnknown: true }),
      stats({ likeCountAllTime: 12, heartCountAllTime: 4, commentCountAllTime: 3 })
    );

    expect(query).toHaveBeenCalledWith({ id: 7 }, expect.objectContaining({ enabled: true }));
    expect(result()).toMatchObject({
      likeCountAllTime: 12,
      heartCountAllTime: 4,
      commentCountAllTime: 3,
      statsUnknown: false,
    });
  });

  it('an answer that is unknown too leaves the stats unknown', () => {
    const unknown = stats({ statsUnknown: true });
    const { result } = render(7, unknown, stats({ statsUnknown: true, likeCountAllTime: 1 }));

    expect(result()).toBe(unknown);
  });
});
