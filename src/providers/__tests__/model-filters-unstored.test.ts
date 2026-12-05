// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FiltersProvider, useFiltersContext } from '~/providers/FiltersProvider';

const act = (React as unknown as { act: (callback: () => void) => void }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let setModelFilters: ((data: Record<string, unknown>) => void) | undefined;
function Probe() {
  setModelFilters = useFiltersContext((state) => state.setModelFilters);
  return null;
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(React.createElement(FiltersProvider, null, React.createElement(Probe))));
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

describe('setModelFilters', () => {
  // Feeds other than /models write the store directly, with no URL sync to clear the range.
  it('saves the other filters but never the published range', () => {
    act(() =>
      setModelFilters?.({
        types: ['LORA'],
        publishedFrom: '2026-11-26',
        publishedTo: '2026-11-26',
      })
    );

    const saved = JSON.parse(localStorage.getItem('model-filters') ?? '{}');
    expect(saved.types).toEqual(['LORA']);
    expect(saved.publishedFrom).toBeUndefined();
    expect(saved.publishedTo).toBeUndefined();
  });
});
