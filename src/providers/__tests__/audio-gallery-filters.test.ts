// @vitest-environment happy-dom
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FiltersProvider, useFiltersContext, useSetFilters } from '~/providers/FiltersProvider';
import type { MediaType } from '~/shared/utils/prisma/enums';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const act = (React as unknown as { act: (callback: () => void) => void }).act;

let audioTypes: MediaType[] | undefined;
let otherTypes: MediaType[] | undefined;
let setAudio: (filters: { types: MediaType[] }) => void;
function Probe() {
  audioTypes = useFiltersContext((state) => state.audioModelImages.types);
  otherTypes = useFiltersContext((state) => state.modelImages.types);
  setAudio = useSetFilters('audioModelImages') as typeof setAudio;
  return null;
}

let root: Root;
const openPage = () => {
  root = createRoot(document.createElement('div'));
  act(() => root.render(React.createElement(FiltersProvider, null, React.createElement(Probe))));
};
const reload = () => {
  act(() => root.unmount());
  openPage();
};

beforeEach(() => {
  localStorage.clear();
  openPage();
});
afterEach(() => act(() => root.unmount()));

it('opens an audio model gallery on Audio, and no other gallery', () => {
  expect(audioTypes).toEqual(['audio']);
  expect(otherTypes ?? []).toEqual([]);
});

it.each([[[]], [['video']]] as MediaType[][][])(
  'keeps a viewer choice of %j after a reload, on audio galleries only',
  (types) => {
    act(() => setAudio({ types }));
    reload();
    expect(audioTypes).toEqual(types);
    expect(otherTypes ?? []).toEqual([]);
  }
);
