// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The store reads storage when its module loads, so each test loads it afresh.
const load = async () => {
  vi.resetModules();
  return import('~/store/recent-surfaces.store');
};

describe('recent surfaces', () => {
  beforeEach(() => localStorage.clear());

  it('carries over the list kept under the old key', async () => {
    localStorage.setItem('generation-recent-ecosystems', JSON.stringify(['Flux1', 'SDXL']));
    const { useRecentSurfacesStore } = await load();
    expect(useRecentSurfacesStore.getState().recent).toEqual(['Flux1', 'SDXL']);
  });

  it('moves a tracked surface to the front, once, and keeps it across loads', async () => {
    const first = await load();
    first.trackRecentSurface('SDXL');
    first.trackRecentSurface('Flux1');
    first.trackRecentSurface('SDXL');
    expect(first.useRecentSurfacesStore.getState().recent).toEqual(['SDXL', 'Flux1']);

    const next = await load();
    expect(next.useRecentSurfacesStore.getState().recent).toEqual(['SDXL', 'Flux1']);
  });
});
