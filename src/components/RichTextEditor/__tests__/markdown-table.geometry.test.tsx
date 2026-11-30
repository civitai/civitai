import { generateJSON } from '@tiptap/html';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { PHONE_VIEWPORT, renderAtViewport } from '../../../../test/geometry-setup';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { RenderRichText } from '~/components/RichTextEditor/RenderRichText';
import { markdownForEditor } from '~/components/RichTextEditor/markdown-for-editor';
import { tiptapExtensions } from '~/shared/tiptap/extensions';

test('a wide article table scrolls to the last column within the phone viewport', async () => {
  const html = markdownForEditor(
    [
      '| Preset | Resolution | Sampler | Scheduler | Steps | Guidance | Duration |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '| Balanced | 1024×1024 | Euler | Normal | 24 | 5.5 | 19 seconds |',
    ].join('\n')
  );
  await renderAtViewport(
    <SignedOutSessionProvider>
      <RenderRichText content={generateJSON(html, tiptapExtensions)} />
    </SignedOutSessionProvider>,
    PHONE_VIEWPORT
  );

  const lastHeader = page.getByRole('columnheader', { name: 'Duration' }).element();
  const scroller = lastHeader.closest<HTMLElement>('[data-type="markdown-table"]')!;
  expect(document.documentElement.scrollWidth).toBe(PHONE_VIEWPORT.width);
  expect(lastHeader.getBoundingClientRect().right).toBeGreaterThan(
    scroller.getBoundingClientRect().right
  );
  scroller.scrollLeft = scroller.scrollWidth;
  expect(lastHeader.getBoundingClientRect().right).toBeLessThanOrEqual(
    scroller.getBoundingClientRect().right + 1
  );
});
