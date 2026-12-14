// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import * as React from 'react';
import type { act as actType } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import {
  isStickerHighlighted,
  useStickerHighlight,
  useStickerHighlightStore,
} from '~/store/sticker-highlight.store';

const act = (React as unknown as { act: typeof actType }).act;

function mount(ids: number[]) {
  const root = createRoot(document.createElement('div'));
  const Probe = () => {
    useStickerHighlight(ids);
    return null;
  };
  act(() => root.render(React.createElement(Probe)));
  return { unmount: () => act(() => root.unmount()) };
}

const ringed = (id: number) => isStickerHighlighted(useStickerHighlightStore.getState().held, id);

describe('the sticker highlight', () => {
  // A routed dialog mounts a second ImageDetail2 reading the same `?placements=`; closing it must
  // leave the page underneath ringed.
  it('keeps the ring while another view asking for the same ids is still mounted', () => {
    const page = mount([5]);
    const dialog = mount([5]);
    dialog.unmount();
    expect(ringed(5)).toBe(true);
    page.unmount();
    expect(ringed(5)).toBe(false);
  });
});
