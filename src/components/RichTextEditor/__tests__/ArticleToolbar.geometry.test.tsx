import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderAtViewport } from '../../../../test/geometry-setup';
import { installTrpcWire, trpcWireTree } from '../../../../test/trpcWireHarness';
import { RichTextEditor } from '~/components/RichTextEditor/RichTextEditorComponent';

let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({});
});
afterEach(() => wire.restore());

test('All tools opens over the column tools, which stay at their columns', async () => {
  const column = '<div data-type="column"><p>one</p></div><div data-type="column"><p>two</p></div>';
  await renderAtViewport(
    trpcWireTree(
      // The app scrolls an inner container, not the window.
      <div data-testid="scroller" className="h-screen overflow-auto">
        <RichTextEditor
          value={`<div data-type="columns">${column}</div>${'<p>below</p>'.repeat(60)}`}
          includeControls={['formatting', 'media', 'video', 'imageSize', 'articleBlocks']}
          articleTools
          stickyToolbar
        />
      </div>,
      { viewer: { id: 1, username: 'author' }, flags: {} }
    ),
    { width: 1280, height: 900 }
  );
  await userEvent.click(page.getByText('one'));
  const bar = page.getByRole('group', { name: 'Column tools' });
  await expect.element(bar).toBeVisible();
  await userEvent.click(page.getByRole('button', { name: 'All tools' }));

  const toolbar = document.querySelector('.mantine-RichTextEditor-toolbar')!;
  const rect = (element: Element) => element.getBoundingClientRect();
  await expect.poll(() => rect(bar.element()).top - rect(toolbar).bottom).toBeGreaterThanOrEqual(0);

  // Scrolled, the columns pass under the sticky toolbar, and so must their tools.
  page.getByTestId('scroller').element().scrollBy(0, 100);
  await expect.poll(() => rect(bar.element()).bottom).toBeLessThan(rect(toolbar).bottom);
  const { left, top, width, height } = rect(bar.element());
  expect(toolbar.contains(document.elementFromPoint(left + width / 2, top + height / 2))).toBe(
    true
  );
});
