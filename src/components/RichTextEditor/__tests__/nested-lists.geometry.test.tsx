import { generateJSON } from '@tiptap/html';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderAtViewport } from '../../../../test/geometry-setup';
import { installTrpcWire, trpcWireTree } from '../../../../test/trpcWireHarness';
import { RenderHtml } from '~/components/RenderHtml/RenderHtml';
import { RenderRichText } from '~/components/RichTextEditor/RenderRichText';
import { RichTextEditor } from '~/components/RichTextEditor/RichTextEditorComponent';
import { tiptapExtensions } from '~/shared/tiptap/extensions';

let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({});
});
afterEach(() => wire.restore());

const bullets = ['bullet 1', 'bullet 2', 'bullet 3', 'bullet 4'];
const numbers = ['number 1', 'number 2', 'number 3'];
const tasks = ['task 1', 'task 2', 'task 3'];

const nest = (names: string[], list: string, item = 'li'): string =>
  names.length
    ? `<${list}><${item}><p>${names[0]}</p>${nest(names.slice(1), list, item)}</li></${
        list.split(' ')[0]
      }>`
    : '';
const lists = nest(bullets, 'ul') + nest(numbers, 'ol');
const withChecklist =
  lists + nest(tasks, 'ul data-type="taskList"', 'li data-type="taskItem" data-checked="false"');

const markers = (names: string[]) =>
  names.map(
    (name) =>
      getComputedStyle(page.getByText(name, { exact: true }).element().closest('li')!).listStyleType
  );

test.each([
  {
    surface: 'the article editor',
    content: (
      <RichTextEditor
        value={withChecklist}
        includeControls={['formatting', 'list', 'articleBlocks']}
        articleTools
      />
    ),
    checklist: tasks,
  },
  {
    surface: 'the published article',
    content: <RenderRichText content={generateJSON(withChecklist, tiptapExtensions)} />,
    checklist: tasks,
  },
  { surface: 'a description or comment', content: <RenderHtml html={lists} />, checklist: [] },
])('each bullet level has its own marker in $surface', async ({ content, checklist }) => {
  await renderAtViewport(
    trpcWireTree(content, { viewer: { id: 1, username: 'author' }, flags: {} }),
    { width: 1280, height: 900 }
  );
  await expect.element(page.getByText('bullet 1', { exact: true })).toBeVisible();

  expect(markers(bullets)).toEqual(['disc', 'circle', 'square', 'square']);
  expect(markers(numbers)).toEqual(['decimal', 'decimal', 'decimal']);
  expect(markers(checklist)).toEqual(checklist.map(() => 'none'));
});
