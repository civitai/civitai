import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import { describe, expect, it } from 'vitest';
import type { CommunityQuant } from '~/components/QuantStudio/CommunityQuants';

const { DownloadVariantDropdown } = await import(
  '~/components/Model/ModelVersions/DownloadVariantDropdown'
);

const file = {
  id: 11,
  name: 'model.safetensors',
  sizeKB: 2048,
  type: 'Model',
  visibility: 'Public',
  metadata: { format: 'SafeTensor', size: 'pruned', fp: 'fp16' },
  hashes: [],
} as never;

const quant = (over: Partial<CommunityQuant>): CommunityQuant => ({
  id: 501,
  format: 'int8_convrot',
  sizeKB: 1821897,
  status: 'available',
  createdAt: '2026-12-14T21:26:00.000Z',
  user: { id: 1, username: 'maker' },
  ...over,
});

type Props = Parameters<typeof DownloadVariantDropdown>[0];

function render(props: Partial<Props>) {
  return renderToStaticMarkup(
    createElement(
      MantineProvider,
      null,
      createElement(DownloadVariantDropdown, {
        files: [file],
        versionId: 7,
        modelType: 'Checkpoint',
        canDownload: true,
        ...props,
      } as Props)
    )
  );
}

describe('community quants in the download card', () => {
  it('keeps a single-file version on its plain download button when nothing is shared', () => {
    const html = render({ communityQuants: [] });
    expect(html).not.toContain('Community quants');
    expect(html).not.toContain('quantId=');
  });

  it('lists a shared quant under its readable name, with its size and download link', () => {
    const html = render({ communityQuants: [quant({})] });
    expect(html).toContain('Community quants');
    expect(html).toContain('>INT8<');
    expect(html).not.toContain('int8_convrot');
    expect(html).toContain('1.74 GB');
    expect(html).toMatch(/href="\/api\/download\/models\/7\?quantId=501"/);
    // Still the original file until a quant is picked.
    expect(html).toContain('Download Selected');
    expect(html).toContain('href="/api/download/models/7?fileId=11"');
  });

  it('offers Re-create, not a download, for an expired quant', () => {
    const html = render({ communityQuants: [quant({ status: 'expired', format: 'fp8' })] });
    expect(html).toContain('Expired');
    expect(html).toContain('Re-create');
    expect(html).toContain('/quant-studio/new?modelVersionId=7&amp;format=fp8');
    expect(html).not.toContain('quantId=');
  });

  it('shows no size rather than a placeholder when the size is unknown', () => {
    const html = render({ communityQuants: [quant({ sizeKB: 0 })] });
    expect(html).not.toContain('0 Bytes');
    expect(html).not.toContain('–');
  });

  it('gives the remove action only to the creator or a moderator', () => {
    expect(render({ communityQuants: [quant({})] })).not.toContain('More actions for INT8');
    expect(render({ communityQuants: [quant({})], onRemoveQuant: () => undefined })).toContain(
      'More actions for INT8'
    );
  });
});
