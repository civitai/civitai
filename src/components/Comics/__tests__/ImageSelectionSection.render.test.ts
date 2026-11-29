// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { ImageSelectionSection } from '~/components/Comics/ImageSelectionSection';

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
});

function render(
  images: { image: { id: number; url: string } }[],
  selectedImageIds: number[] | null
) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      React.createElement(
        MantineProvider,
        null,
        React.createElement(ImageSelectionSection, {
          mentionedReferences: [{ id: 1, name: 'Hero', images }],
          selectedImageIds,
          setSelectedImageIds: () => undefined,
          refImageBudget: 4,
        })
      )
    );
  });
  return document.body.textContent ?? '';
}

const NO_USABLE_IMAGE = 'None of the mentioned references has an image you can use here';
const PICK = 'Pick the images to use';

// The way out of a selection whose images were all withheld (civitai/civitai#10848).
describe('the reference image picker with nothing selected', () => {
  it('says how to go on when the mentioned references have no image left to pick', () => {
    const text = render([], []);
    expect(text).toContain(NO_USABLE_IMAGE);
    expect(text).not.toContain(PICK);
  });

  it('asks for a pick when there are images to pick from', () => {
    const text = render([{ image: { id: 11, url: 'key-11' } }], []);
    expect(text).toContain(PICK);
    expect(text).not.toContain(NO_USABLE_IMAGE);
  });
});
