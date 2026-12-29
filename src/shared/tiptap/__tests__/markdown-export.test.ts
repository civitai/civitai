import { describe, expect, it } from 'vitest';
import { articleContentJson } from '~/server/utils/article-content-json';
import { docToMarkdown } from '~/shared/tiptap/markdown-export';

const toMarkdown = (html: string, title?: string) =>
  docToMarkdown(articleContentJson(html), { title, parseHtml: articleContentJson }).trim();

describe('docToMarkdown', () => {
  it('writes the title, headings and inline formatting', () => {
    expect(
      toMarkdown(
        '<h4>Part</h4><p>a <strong>bold </strong>and <em>soft</em> <s>gone</s> <code>x=1</code> <a href="https://civitai.com">link</a></p>',
        'My *title*'
      )
    ).toBe(
      '# My \\*title\\*\n\n#### Part\n\na **bold** and *soft* ~~gone~~ `x=1` [link](https://civitai.com)'
    );
  });

  it('writes lists, checklists, boxes and tables', () => {
    expect(
      toMarkdown(
        '<ol><li><p>one</p></li><li><p>two</p></li></ol>' +
          '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>done</p></li><li data-type="taskItem" data-checked="false"><p>todo</p></li></ul>' +
          '<div data-type="callout" data-kind="tip"><p><strong>Tip:</strong> try it</p></div>' +
          '<table><tbody><tr><th>a|b</th><th>c</th></tr><tr><td><p>1</p></td><td><p>2</p></td></tr></tbody></table>'
      )
    ).toMatchInlineSnapshot(`
      "1. one
      2. two

      - [x] done
      - [ ] todo

      > **Tip:** try it

      | a\\|b | c |
      | ---- | - |
      | 1    | 2 |"
    `);
  });

  it('keeps the content of columns, in order, with captions under their images', () => {
    const markdown = toMarkdown(
      '<div data-type="columns"><div data-type="column"><img src="https://x.test/a.png" alt="cat"><p data-variant="caption">A cat</p></div><div data-type="column"><p>text</p></div></div>'
    );
    expect(markdown).toBe('![cat](https://x.test/a.png)\n\n*A cat*\n\ntext');
  });

  it('writes what a snippet says, and a link for an embed', () => {
    expect(
      toMarkdown(
        '<div data-type="blurb" data-id="1"><p>my <strong>words</strong></p></div><div data-youtube-video><iframe src="https://www.youtube.com/embed/abc"></iframe></div>'
      )
    ).toMatch(/^my \*\*words\*\*\n\n.*youtube\.com\/embed\/abc/);
  });

  it('writes uploaded images and videos', () => {
    const image = '4f1c1f0e-1111-4222-8333-444455556666';
    const video = '5f1c1f0e-1111-4222-8333-444455556666';
    const markdown = toMarkdown(
      `<p><edge-media url="${image}" type="image" filename="a.png"></edge-media></p><p><edge-media url="${video}" type="video" filename="b.mp4"></edge-media></p>`
    );
    expect(markdown).toMatch(new RegExp(`!\\[[^\\]]*\\]\\([^)]*${image}`));
    expect(markdown).toContain(video);
  });

  it('writes a sticker as its slug', () => {
    expect(
      toMarkdown('<p>hi <span data-type="sticker" data-id="12" data-label="wave"></span></p>')
    ).toBe('hi :wave:');
  });
});
