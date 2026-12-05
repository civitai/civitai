import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Node } from '@tiptap/core';
import { generateJSON as tiptapGenerateJSON } from '@tiptap/html/server';
import { Window } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createParserWindow, generateJSON } from '~/server/utils/tiptap-generate-json';
import { tiptapExtensions } from '~/shared/tiptap/extensions';

const SAMPLES: Record<string, string> = {
  paragraphs: '<p>Hello <strong>bold</strong> and <em>italic</em></p><p></p><p>second</p>',
  headings: '<h1>One</h1><h2 id="two">Two</h2><h3>Three</h3>',
  links: '<p><a href="https://civitai.com/models/1" target="_blank" rel="noopener">model</a></p>',
  lists:
    '<ul><li><p>a</p></li></ul><ol start="3"><li><p>b</p></li></ol><blockquote><p>q</p></blockquote>',
  code: '<pre><code class="language-ts">const a = 1;</code></pre><hr><p>a<br>b</p>',
  image: '<img src="https://image.civitai.com/x/y/width=450/z.jpeg" alt="pic" title="t">',
  'edge media':
    '<edge-media url="0b9e7d7e-1111-2222-3333-444455556666" type="image" filename="a.png"></edge-media>',
  youtube:
    '<div data-youtube-video=""><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" width="640" height="480" allowfullscreen="true"></iframe></div>',
  instagram:
    '<div data-type="instagram"><iframe src="https://www.instagram.com/p/abc/embed" width="400" height="500"></iframe></div>',
  strawpoll:
    '<div data-type="strawPoll"><iframe src="https://strawpoll.com/embed/abc" width="640" height="480"></iframe></div>',
  mention: '<p><span data-type="mention" data-id="42" data-label="someone">@someone</span></p>',
  timestamp:
    '<p><time data-type="timestamp" data-value="2026-01-01T00:00:00.000Z" data-style="relative"></time></p>',
  blurb: '<div data-type="blurb" data-id="7"></div>',
  'text style': '<p><span style="color: #ff0000">red</span></p>',
  'plain text': 'just text, no tags',
  'JSON-looking text': '{"type":"doc","content":[{"type":"sticker"}]}',
  'unbalanced markup': '<p><b>open <i>tags</p></div><iframe>',
  empty: '',
};

describe('generateJSON matches @tiptap/html/server', () => {
  for (const [name, html] of Object.entries(SAMPLES)) {
    it(`parses ${name} identically`, () => {
      expect(generateJSON(html, tiptapExtensions)).toEqual(
        tiptapGenerateJSON(html, tiptapExtensions)
      );
    });
  }
});

describe('generateJSON does its fixed work once', () => {
  // `parseHTML` runs once per schema built from an extension list, and `getAttrs` once per
  // <probe-el> parsed, so these count what each call rebuilds.
  const counts = { schemas: 0, parses: 0 };
  const Probe = Node.create({
    name: 'probe',
    group: 'block',
    atom: true,
    parseHTML() {
      counts.schemas++;
      return [
        {
          tag: 'probe-el',
          getAttrs: () => {
            counts.parses++;
            return {};
          },
        },
      ];
    },
    renderHTML() {
      return ['probe-el'];
    },
  });
  // A new list per test: what is kept is kept per list.
  const probeExtensions = () => [...tiptapExtensions, Probe];

  beforeEach(() => {
    counts.schemas = 0;
    counts.parses = 0;
  });

  it('builds the schema once per extension list, not once per call', () => {
    const extensions = probeExtensions();
    generateJSON('<p>first</p>', extensions);
    const perBuild = counts.schemas;
    expect(perBuild).toBeGreaterThan(0);

    for (const html of ['<p>a</p>', '<p>b</p>', '<p>c</p>', '<p>d</p>']) {
      generateJSON(html, extensions);
    }
    expect(counts.schemas).toBe(perBuild);
  });

  it('parses a body once, and parses a different body', () => {
    const extensions = probeExtensions();
    const html = '<p>x</p><probe-el></probe-el>';
    const first = generateJSON(html, extensions);
    const perParse = counts.parses;
    expect(perParse).toBeGreaterThan(0);

    for (let i = 0; i < 4; i++) expect(generateJSON(html, extensions)).toEqual(first);
    expect(counts.parses).toBe(perParse);

    generateJSON('<probe-el></probe-el><p>y</p>', extensions);
    expect(counts.parses).toBe(2 * perParse);
  });

  // `toStrictEqual`, not `toEqual`: ProseMirror's `attrs` have no prototype, and a copy that gave
  // them one would still pass `toEqual` while a prototype-aware serializer writes it differently.
  it('returns a repeated body exactly as a fresh parse does, prototypes included', () => {
    const extensions = probeExtensions();
    for (const html of Object.values(SAMPLES)) {
      const expected = tiptapGenerateJSON(html, extensions);
      expect(generateJSON(html, extensions)).toStrictEqual(expected);
      expect(generateJSON(html, extensions)).toStrictEqual(expected);
    }
  });

  // Invariant: holds without any reuse too. It pins that a reused result is never the object an
  // earlier caller got (callers mutate the doc, e.g. `boundTextStyleMarks`).
  it('a caller changing its result does not change the next call', () => {
    const extensions = probeExtensions();
    const html = '<p>keep <span style="color: #ff0000">this</span></p>';
    const expected = tiptapGenerateJSON(html, extensions);
    expect(expected.content[0].content[1].marks[0].attrs.color).toBe('#ff0000');

    // Every result is changed, the first (parsed) and the later ones alike, down to a mark's attrs.
    for (let i = 0; i < 3; i++) {
      const doc = generateJSON(html, extensions);
      expect(doc).toStrictEqual(expected);
      doc.content[0].type = 'heading';
      doc.content[0].content.push({ type: 'text', text: 'added' });
      doc.content[0].content[1].marks[0].attrs.color = null;
    }
  });
});

describe('generateJSON hands out nothing the kept schema owns', () => {
  // A paragraph the parser adds around bare list-item text is built without explicit attrs, so a
  // fresh parse holds the paragraph type's default attrs object. With the schema kept, changing that
  // object in place in one result changed every later parse in the process, a different body included.
  it("a caller changing an implicit node's attrs does not change a later parse of another body", () => {
    const first = generateJSON('<ul><li>alpha</li></ul>', tiptapExtensions);
    const paragraph = first.content[0].content[0].content[0];
    expect(paragraph.type).toBe('paragraph');
    expect(paragraph.attrs.textAlign).not.toBe('POISONED');
    paragraph.attrs.textAlign = 'POISONED';

    for (const html of [
      '<ul><li>beta</li></ul>',
      'plain top-level text',
      '<ul><li>alpha</li></ul>',
    ]) {
      const later = generateJSON(html, tiptapExtensions);
      expect(later).toStrictEqual(tiptapGenerateJSON(html, tiptapExtensions));
      expect(JSON.stringify(later)).not.toContain('POISONED');
    }
  });
});

describe('parsing makes no network connections', () => {
  let server: http.Server;
  let connections: number;
  let requests: string[];
  let html: string;

  beforeEach(async () => {
    connections = 0;
    requests = [];
    server = http.createServer((req, res) => {
      requests.push(req.url ?? '');
      res.end('x');
    });
    server.on('connection', () => connections++);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    html = `<iframe src="${origin}/i"></iframe><link rel="stylesheet" href="${origin}/c.css"><img src="${origin}/p.png">`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

  // The parser windows are left open here, so loads are not cut short by `close()`.
  function parseInOpenWindow(window: Window) {
    new window.DOMParser().parseFromString(
      `<!DOCTYPE html><html><body>${html}</body></html>`,
      'text/html'
    );
    return window;
  }

  it('control: a default happy-dom window loads the iframe and stylesheet', async () => {
    const window = parseInOpenWindow(new Window());
    await settle();
    await window.happyDOM.waitUntilComplete();
    await window.happyDOM.close();

    expect(requests).toEqual(expect.arrayContaining(['/i', '/c.css']));
  });

  it('the parser window loads nothing', async () => {
    const window = parseInOpenWindow(createParserWindow());
    await settle();
    await window.happyDOM.waitUntilComplete();
    await window.happyDOM.close();

    expect({ connections, requests }).toEqual({ connections: 0, requests: [] });
  });

  it('control: @tiptap/html/server opens connections before closing its window', async () => {
    tiptapGenerateJSON(html, tiptapExtensions);
    await settle();

    expect(connections).toBeGreaterThan(0);
  });

  it('generateJSON opens no connections', async () => {
    generateJSON(html, tiptapExtensions);
    await settle();

    expect({ connections, requests }).toEqual({ connections: 0, requests: [] });
  });
});
