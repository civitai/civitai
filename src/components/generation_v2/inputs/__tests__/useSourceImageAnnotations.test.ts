// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { UNMARKED_SOURCE_IMAGE_HINT } from '~/shared/constants/mature-source.constants';
import type { ImageStatusAnnotation } from '../ImageUploadMultipleInput';
import { useSourceImageAnnotations } from '../useSourceImageAnnotations';

const CDN = 'https://image.test';
const KEY = 'generated-image';
// The CDN's resized variants are re-encoded and lose the metadata; only the stored original keeps it.
const withMeta = new Set(['https://img/with-meta.png', `${CDN}/${KEY}/original=true/${KEY}.jpeg`]);

vi.mock('~/env/client', () => ({ env: { NEXT_PUBLIC_IMAGE_LOCATION: 'https://image.test' } }));

vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ id: 1, isModerator: false }),
}));
const ORCH = 'https://orchestration-new.civitai.com/v2/consumer/blobs';
const verdictHeaders: Record<string, Record<string, string>> = {
  [`${ORCH}/photo.jpg`]: { 'X-NSFW-Level': 'PG', 'X-Output-NSFW-Ceiling': 'PG13' },
  [`${ORCH}/partner.jpg`]: { 'X-NSFW-Level': 'PG' },
};
vi.stubGlobal(
  'fetch',
  async (url: string) =>
    new Response(null, { status: url in verdictHeaders ? 204 : 404, headers: verdictHeaders[url] })
);

vi.mock('~/utils/file-utils', () => ({
  fetchBlobAsFile: async (url: string) => new File([''], url),
}));
vi.mock('~/utils/metadata', () => ({
  ExifParser: async (file: File) => ({
    getMetadata: async () => (withMeta.has(file.name) ? { prompt: 'a cat' } : {}),
    isMadeOnSite: () => false,
  }),
}));

async function annotate(
  urls: string[],
  graphAnnotations?: (ImageStatusAnnotation | null)[]
): Promise<(ImageStatusAnnotation | null)[] | undefined> {
  const images = urls.map((url) => ({ url }));
  let result: (ImageStatusAnnotation | null)[] | undefined;
  function Probe() {
    result = useSourceImageAnnotations(images, graphAnnotations);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Probe)));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  act(() => root.unmount());
  return result;
}

describe('useSourceImageAnnotations', () => {
  it('warns a non-moderator that an image without generation metadata may limit the run', async () => {
    const result = await annotate(['https://img/with-meta.png', 'https://img/bare.png']);

    expect(result?.map((a) => a?.label ?? null)).toEqual([null, 'May limit to PG-13']);
    expect(result?.[1]?.tooltip).toBe(UNMARKED_SOURCE_IMAGE_HINT);
  });

  it('reads an on-site image from its stored original, not the resized variant in the input', async () => {
    const result = await annotate([`${CDN}/${KEY}/width=1024/${KEY}.jpeg`]);

    expect(result).toEqual([null]);
  });

  it('shows the ceiling the orchestrator puts on its blobs, whatever the file carries', async () => {
    const result = await annotate([`${ORCH}/photo.jpg`, `${ORCH}/partner.jpg`]);

    expect(result?.map((a) => a?.label ?? null)).toEqual(['PG-13 limit', null]);
  });

  it("reads the file of an orchestrator blob when the orchestrator can't answer", async () => {
    const result = await annotate([`${ORCH}/missing.jpg`]);

    expect(result?.map((a) => a?.label)).toEqual(['May limit to PG-13']);
  });

  it("lets the graph's own annotation win over the limit chip", async () => {
    const upscale = { label: 'Upscale', color: 'blue' } as ImageStatusAnnotation;
    const result = await annotate(['https://img/bare.png'], [upscale]);

    expect(result).toEqual([upscale]);
  });
});
