import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { cleanPastedHtml } from '~/components/RichTextEditor/article-tools/clean-paste';
import { RichTextEditor } from '~/components/RichTextEditor/RichTextEditorComponent';

const viewer = { id: 1, username: 'author' };
let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({});
});
afterEach(() => wire.restore());

const controls = [
  'heading',
  'formatting',
  'list',
  'link',
  'media',
  'video',
  'polls',
  'colors',
  'align',
  'spoiler',
  'markdown',
  'articleBlocks',
  'sticker',
] as const;

function renderEditor(value: string, articleTools = true, flags = {}) {
  const onChange = vi.fn<(html: string) => void>();
  renderWithTrpcWire(
    <RichTextEditor
      value={value}
      onChange={onChange}
      includeControls={[...controls]}
      headingLevels={[1, 2, 3, 4]}
      articleTools={articleTools}
      stickerSurface="article"
    />,
    { viewer, flags }
  );
  return () => onChange.mock.lastCall?.[0] ?? '';
}
// A name may carry its shortcut, such as "Bold (Ctrl+B)".
const tool = (name: string) =>
  page
    .getByRole('button', {
      name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( \\(.*\\))?$`),
    })
    .first();
async function insert(name: string) {
  // Named after the box the cursor is in, such as "Insert: Note".
  await userEvent.click(page.getByRole('button', { name: /^Insert(: \w+)?$/ }).first());
  await userEvent.click(page.getByRole('menuitem', { name, exact: true }));
}

describe('article toolbar', () => {
  beforeEach(() => page.viewport(1280, 900));

  test('a phone gets the short toolbar, and the rest under All tools', async () => {
    await page.viewport(390, 800);
    renderEditor('<p>hello</p>');
    await expect.element(tool('Bold')).toBeInTheDocument();
    for (const name of ['Checklist', 'Text color'])
      await expect.element(tool(name)).not.toBeInTheDocument();
    await userEvent.click(tool('All tools'));
    for (const name of ['Checklist', 'Text color'])
      await expect.element(tool(name)).toBeInTheDocument();
  });

  test('an owned sticker goes in, with no balance asked for', async () => {
    wire.restore();
    wire = installTrpcWire({
      'user.getCosmetics': () => ({
        sticker: [
          {
            id: 5,
            name: 'Wave',
            data: { url: '4f1c1f0e-1111-4222-8333-444455556666', slug: 'wave' },
          },
        ],
      }),
      'cosmetic.getSticker': () => [],
    });
    const html = renderEditor('<p>hello</p>', true, { stickers: true });
    await userEvent.click(page.getByText('hello'));
    await userEvent.click(tool('Insert sticker'));
    await userEvent.click(page.getByRole('button', { name: /wave/i }).first());
    await expect.poll(html).toContain('data-id="5"');
    expect(wire.callsTo('cosmetic.getStickerBalances')).toHaveLength(0);
  });

  test('without articleTools a sticker is kept, and none is offered', async () => {
    const html = renderEditor(
      '<p>edit <span data-type="sticker" data-id="5" data-label="wave"></span></p>',
      false,
      { stickers: true }
    );
    await userEvent.click(page.getByText('edit'));
    await userEvent.keyboard('!');
    await expect.poll(html).toContain('data-id="5"');
    await expect.element(tool('Insert sticker')).not.toBeInTheDocument();
  });

  test('without articleTools the editor keeps its toolbar and the blocks in it', async () => {
    const html = renderEditor(
      '<div data-type="callout" data-kind="tip"><p>kept</p></div><p>edit</p>',
      false
    );
    await userEvent.click(page.getByText('edit'));
    await userEvent.keyboard('!');
    await expect.poll(html).toContain('data-kind="tip"');
    await expect.element(tool('Bold')).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'All tools' })).not.toBeInTheDocument();
  });

  test('styles a paragraph and indents it', async () => {
    const html = renderEditor('<p>hello</p>');
    await userEvent.click(page.getByText('hello'));
    await userEvent.click(tool('Text style: Paragraph'));
    await userEvent.click(page.getByRole('menuitem', { name: 'Lead paragraph' }));
    await expect.poll(html).toContain('data-variant="lead"');
    await userEvent.click(tool('Increase indent'));
    await expect.poll(html).toContain('data-indent="1"');
    await userEvent.click(tool('Decrease indent'));
    await expect.poll(html).not.toContain('data-indent');
  });

  test('puts text in a box, changes its kind, and takes it out again', async () => {
    const html = renderEditor('<p>hello</p>');
    await userEvent.click(page.getByText('hello'));
    await insert('Note');
    await expect.poll(html).toContain('data-kind="note"');
    await insert('Warning');
    await expect.poll(html).toContain('data-kind="warning"');
    expect(html()).not.toContain('data-kind="note"');
    await insert('Warning');
    await expect.poll(html).not.toContain('callout');
  });

  test('an empty box starts with its name, and the text after it is not bold', async () => {
    const html = renderEditor('<p></p>');
    await expect.poll(() => document.querySelector('.ProseMirror')).not.toBeNull();
    await userEvent.click(document.querySelector('.ProseMirror')!);
    await insert('Tip');
    await userEvent.keyboard('keep the seed');
    await expect.poll(html).toContain('<p><strong>Tip:</strong> keep the seed</p>');
  });

  test('inserts a table of the picked size', async () => {
    const html = renderEditor('<p>hello</p>');
    await userEvent.click(page.getByText('hello'));
    await userEvent.click(tool('Table'));
    await userEvent.click(tool('3 by 2 table'));
    await expect.poll(html).toContain('<table');
    expect(html().match(/<tr/g)).toHaveLength(2);
    expect(html().match(/<th/g)).toHaveLength(3);
  });

  test('a table gets its tools over it, and the toolbar stays as it was', async () => {
    const html = renderEditor(
      '<p>hello</p><table><tbody><tr><td><p>cell</p></td></tr></tbody></table>'
    );
    await userEvent.click(page.getByText('hello'));
    const bar = page.getByRole('group', { name: 'Table tools' });
    await expect.element(bar).not.toBeInTheDocument();
    const toolbar = document.querySelector('.mantine-RichTextEditor-toolbar')!;
    const buttons = toolbar.querySelectorAll('button').length;
    await userEvent.click(page.getByText('cell'));
    await userEvent.click(bar.getByRole('button', { name: 'Add row below' }));
    await expect.poll(() => html().match(/<tr/g)?.length).toBe(2);
    expect(toolbar.querySelectorAll('button')).toHaveLength(buttons);
    const header = bar.getByRole('button', { name: 'Header row' });
    await expect.element(header).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(header);
    await expect.element(header).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(bar.getByRole('button', { name: 'Remove table' }));
    await expect.poll(html).not.toContain('<table');
  });

  test('types into new columns, and removing them keeps the text', async () => {
    const html = renderEditor('<p>hello</p>');
    await userEvent.click(page.getByText('hello'));
    await userEvent.click(tool('Columns'));
    await userEvent.click(page.getByRole('menuitem', { name: 'Two columns' }));
    await userEvent.keyboard('left');
    await expect.poll(html).toContain('<div data-type="column"><p>left</p></div>');
    await userEvent.click(document.querySelectorAll('.ProseMirror [data-type="column"] p')[1]);
    await userEvent.keyboard('right');
    await expect.poll(html).toContain('<p>right</p>');
    await userEvent.click(tool('Remove columns, keep content'));
    await expect.poll(html).not.toContain('data-type="column');
    expect(html()).toContain('<p>left</p><p>right</p>');
  });

  test('the alignment in use is highlighted, and left stores nothing', async () => {
    const html = renderEditor('<p>hello</p>');
    await userEvent.click(page.getByText('hello'));
    await expect.element(tool('Align left')).toHaveAttribute('data-active', 'true');
    await userEvent.click(tool('Center'));
    await expect.poll(html).toContain('text-align: center');
    await expect.element(tool('Center')).toHaveAttribute('data-active', 'true');
    await userEvent.click(tool('Align left'));
    await expect.poll(html).toBe('<p>hello</p>');
  });

  test('a tool runs from its name under All tools', async () => {
    const html = renderEditor('<p>hello</p>');
    await userEvent.click(page.getByText('hello'));
    await userEvent.click(tool('All tools'));
    await userEvent.click(page.getByText('Checklist', { exact: true }));
    await expect.poll(html).toContain('data-type="taskItem"');
  });

  test('the remove button takes out the embed and nothing else', async () => {
    const html = renderEditor(
      '<p>before</p><div data-type="embed"><iframe src="https://player.vimeo.com/video/76979871"></iframe></div><p>after</p>'
    );
    await userEvent.click(page.getByRole('button', { name: 'Remove embed' }));
    await expect.poll(html).toBe('<p>before</p><p>after</p>');
  });

  test('a paste into the editor loses the look of the app it came from', async () => {
    const html = renderEditor('<p>hello</p>');
    await userEvent.click(page.getByText('hello'));
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      'text/html',
      '<p class="MsoNormal"><span style="font-family:Arial;color:#ff0000;font-weight:700">pasted</span></p>'
    );
    document
      .querySelector('.ProseMirror')!
      .dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
      );
    await expect.poll(html).toContain('<strong>pasted</strong>');
    expect(html()).not.toMatch(/Arial|color|Mso/);
  });

  test('the selection stays marked while the highlight popover has the focus', async () => {
    const html = renderEditor('<p>hello</p>');
    await userEvent.click(page.getByText('hello'));
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    await userEvent.click(tool('Highlight'));
    await userEvent.click(page.getByRole('textbox', { name: 'Hex color' }));
    await expect
      .poll(() => document.querySelector('.ProseMirror .selection')?.textContent)
      .toBe('hello');
    await userEvent.fill(page.getByRole('textbox', { name: 'Hex color' }), '#ff8800');
    await userEvent.keyboard('{Enter}');
    await expect.poll(html).toContain('background-color');
  });
});

describe('cleanPastedHtml', () => {
  test('keeps the structure of a Google Docs paste and drops its look', () => {
    expect(
      cleanPastedHtml(
        '<b style="font-weight:normal"><h5 style="color:#000"><span style="font-size:11pt;font-weight:700">Title</span></h5><p><span style="font-family:Arial;color:#000;font-weight:700">bold</span><span style="font-style:italic"> soft</span></p></b>'
      )
    ).toBe(
      '<h4><span>Title</span></h4><p><span><strong>bold</strong></span><span><em> soft</em></span></p>'
    );
  });

  test('drops Word markup and images on the author’s disk', () => {
    expect(
      cleanPastedHtml(
        '<h1 class="MsoTitle">A<o:p></o:p></h1><p class="MsoNormal"><img src="file:///C:/a.png">text</p><img src="https://x.test/b.png">'
      )
    ).toBe('<h1>A</h1><p>text</p><img src="https://x.test/b.png">');
  });

  test('leaves text copied inside an editor as it is', () => {
    const own = '<p data-pm-slice="1 1 []"><span style="color: red">a</span></p>';
    expect(cleanPastedHtml(own)).toBe(own);
  });
});
