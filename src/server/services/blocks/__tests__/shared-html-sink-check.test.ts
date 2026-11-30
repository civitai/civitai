import { describe, expect, it } from 'vitest';
import {
  appRendersSharedContent,
  findHtmlSinks,
  findHtmlSinksInText,
  HOLD_REASON_MAX_FINDINGS,
  HTML_SINK_KINDS,
  isScannedSourcePath,
  sharedHtmlSinkHoldReason,
  sinkCheckSourcePaths,
  type HtmlSinkFinding,
} from '~/server/services/blocks/shared-html-sink-check';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';
import { HOLD_REASON_MAX } from '~/shared/constants/publish-request-holds.constants';

/**
 * The shared-content HTML sink check's detector. Every POSITIVE fixture holds exactly ONE sink, at
 * its own path and its own line (pairwise distinct), so a rule that reports the wrong kind, the
 * wrong line, or a finding for a neighbour's pattern fails here.
 */
type Fixture = { sink: HtmlSinkFinding['sink']; path: string; text: string; line: number };

const POSITIVE: Fixture[] = [
  {
    sink: 'innerHTML',
    path: 'src/feed/Card.ts',
    text: 'const el = document.createElement("div");\nel.innerHTML = doc.data.title;\n',
    line: 2,
  },
  {
    sink: 'outerHTML',
    path: 'src/feed/Swap.js',
    text: '// swap\n\nnode.outerHTML = `<p>${entry.body}</p>`;\n',
    line: 3,
  },
  {
    sink: 'insertAdjacentHTML',
    path: 'src/list/append.mjs',
    text: '\n\n\nlist.insertAdjacentHTML("beforeend", row);\n',
    line: 4,
  },
  {
    sink: 'document.write',
    path: 'public/legacy.html',
    text: '<html>\n<body>\n<script>\n\n\ndocument.write(location.hash)\n</script>\n',
    line: 6,
  },
  {
    sink: 'document.writeln',
    path: 'src/legacy/print.cjs',
    text: 'a();\nb();\nc();\nd();\ne();\nf();\ndocument . writeln(msg);\n',
    line: 7,
  },
  {
    sink: 'dangerouslySetInnerHTML',
    path: 'src/components/Comment.tsx',
    text:
      'export function Comment({ c }: P) {\n  return (\n    <div\n      className="c"\n' +
      '      title="x"\n      role="note"\n      tabIndex={0}\n' +
      '      dangerouslySetInnerHTML={{ __html: c.text }}\n    />\n  );\n}\n',
    line: 8,
  },
  {
    sink: 'v-html',
    path: 'src/views/Entry.vue',
    text: '<template>\n'.repeat(8) + '<div v-html="entry.body"></div>\n',
    line: 9,
  },
  {
    sink: '{@html}',
    path: 'src/routes/Post.svelte',
    text:
      '<script>export let post;</script>\n'.repeat(9) + '<article>{@html post.body}</article>\n',
    line: 10,
  },
  {
    sink: 'createContextualFragment',
    path: 'src/dom/frag.ts',
    text: '\n'.repeat(10) + 'const f = document.createRange().createContextualFragment(markup);\n',
    line: 11,
  },
  {
    sink: 'parseFromString',
    path: 'src/dom/parse.ts',
    text:
      '\n'.repeat(11) +
      "const d = new DOMParser().parseFromString(input, 'text/html');\nbox.append(...d.body.childNodes);\n",
    line: 12,
  },
  {
    sink: 'srcdoc',
    path: 'src/embed/Preview.jsx',
    text: '\n'.repeat(12) + '<iframe srcDoc={doc.html} sandbox="" />\n',
    line: 13,
  },
  {
    sink: 'setHTMLUnsafe',
    path: 'src/dom/unsafe.mts',
    text: '\n'.repeat(13) + 'target.setHTMLUnsafe(value);\n',
    line: 14,
  },
  {
    sink: 'parseHTMLUnsafe',
    path: 'src/dom/parse-unsafe.cts',
    text: '\n'.repeat(14) + 'const parsed = Document.parseHTMLUnsafe(value);\n',
    line: 15,
  },
  {
    sink: 'unsafeHTML',
    path: 'src/lit/entry-view.ts',
    text:
      "import { unsafeHTML } from 'lit/directives/unsafe-html.js';\n" +
      '\n'.repeat(14) +
      'render() { return html`<div>${unsafeHTML(this.entry.body)}</div>`; }\n',
    line: 16,
  },
  {
    sink: 'x-html',
    path: 'public/board.htm',
    text: '<div>\n'.repeat(16) + '<p x-html="post.body"></p>\n',
    line: 17,
  },
];

describe('findHtmlSinksInText: each sink alone', () => {
  it('the fixtures cover every sink kind, each once', () => {
    expect(POSITIVE.map((f) => f.sink).sort()).toEqual([...HTML_SINK_KINDS].sort());
    // Pairwise distinct: no two fixtures share a path or a line.
    expect(new Set(POSITIVE.map((f) => f.path)).size).toBe(POSITIVE.length);
    expect(new Set(POSITIVE.map((f) => f.line)).size).toBe(POSITIVE.length);
  });

  it.each(POSITIVE)(
    'finds $sink at its own line, and nothing else',
    ({ sink, path, text, line }) => {
      expect(findHtmlSinksInText(path, text)).toEqual([{ path, line, sink }]);
    }
  );
});

describe('findHtmlSinksInText: shapes that pass data', () => {
  const one = (text: string) => findHtmlSinksInText('src/a.ts', text).map((f) => f.sink);

  it.each([
    ['a concatenation onto a literal', "el.innerHTML = '<b>' + name;", 'innerHTML'],
    ['a concatenation on the next line', "el.innerHTML = '<b>'\n  + name;", 'innerHTML'],
    ['a template with an interpolation', 'el.innerHTML = `<b>${name}</b>`;', 'innerHTML'],
    ['an append', 'el.innerHTML += row;', 'innerHTML'],
    ['a bracket key', "el['innerHTML'] = row;", 'innerHTML'],
    ['a Vue binding, whose quoted value is an expression', '<p :innerHTML="row"></p>', 'innerHTML'],
    ['a Lit property binding', 'html`<p .innerHTML=${row}></p>`', 'innerHTML'],
    [
      'a quoted Lit attribute that interpolates',
      'html`<iframe srcdoc="${row}"></iframe>`',
      'srcdoc',
    ],
    ['a srcdoc property', 'frame.srcdoc = row;', 'srcdoc'],
    ['a srcdoc setAttribute', "frame.setAttribute('srcdoc', row);", 'srcdoc'],
    [
      'a dangerouslySetInnerHTML object passed whole',
      '<div dangerouslySetInnerHTML={props} />',
      'dangerouslySetInnerHTML',
    ],
    [
      'a dangerouslySetInnerHTML shorthand',
      '<div dangerouslySetInnerHTML={{ __html }} />',
      'dangerouslySetInnerHTML',
    ],
    [
      'createElement props',
      "h('div', { dangerouslySetInnerHTML: { __html: row } })",
      'dangerouslySetInnerHTML',
    ],
    [
      'a computed parseFromString type',
      'new DOMParser().parseFromString(row, type);',
      'parseFromString',
    ],
    ['an SVG parseFromString', "p.parseFromString(row, 'image/svg+xml');", 'parseFromString'],
    [
      'a whole-object prop, with a literal __html later in the file',
      "<div dangerouslySetInnerHTML={props} />\n<style dangerouslySetInnerHTML={{ __html: 'a{}' }} />",
      'dangerouslySetInnerHTML',
    ],
    [
      'a computed parseFromString type, with an XML literal in a later call',
      "p.parseFromString(row, type);\nfetch(u, { headers: { accept: 'application/xml' } });",
      'parseFromString',
    ],
    ['an iframe contentDocument.write', 'frame.contentDocument.write(row);', 'document.write'],
    ['an ownerDocument.writeln', 'el.ownerDocument.writeln(row);', 'document.writeln'],
    ['an optional call', "el.insertAdjacentHTML?.('beforeend', row);", 'insertAdjacentHTML'],
    [
      'an insertAdjacentHTML of a literal (calls are always findings)',
      "el.insertAdjacentHTML('beforeend', '<hr>');",
      'insertAdjacentHTML',
    ],
  ])('%s', (_label, text, sink) => {
    expect(one(text)).toEqual([sink]);
  });
});

describe('findHtmlSinksInText: not findings', () => {
  it.each([
    ['textContent', 'el.textContent = doc.data.title;'],
    ['a React text child', 'return <p>{doc.data.title}</p>;'],
    ['an empty-string innerHTML (clearing)', "el.innerHTML = '';"],
    ['a static innerHTML literal', 'el.innerHTML = "<hr>";\nnext();'],
    ['a static template with no interpolation', 'el.innerHTML = `<ul></ul>`;'],
    [
      'a literal-only dangerouslySetInnerHTML',
      "<style dangerouslySetInnerHTML={{ __html: 'a{b:c}' }} />",
    ],
    ['a static srcdoc attribute', '<iframe srcdoc="<p>hello</p>" title="t"></iframe>'],
    ['a static srcDoc that self-closes', '<iframe srcDoc="<p>hi</p>"/>'],
    ['reading innerHTML', 'const before = el.innerHTML;'],
    ['comparing innerHTML', "if (el.innerHTML === '') show();"],
    ['comparing innerHTML loosely', 'if (el.innerHTML == x) show();'],
    ['a type declaration', 'interface X { innerHTML: string }'],
    ['a longer identifier', 'const myinnerHTML = row;'],
    ['an XML parseFromString', "new DOMParser().parseFromString(row, 'application/xml');"],
    ['document.writer', 'document.writer(x);'],
  ])('%s', (_label, text) => {
    expect(findHtmlSinksInText('src/a.tsx', text)).toEqual([]);
  });
});

describe('findHtmlSinks: what is read in a BUILT bundle', () => {
  const BUILT = { built: true };
  // React DOM's own `dangerouslySetInnerHTML` handling and Lit's template creation: the shapes the
  // framework-internals measurement matched. Only the app's own source is read.
  const REACT_DOM = 'function setInnerHTML(node, html) {\n  node.innerHTML = html;\n}\n';
  const LIT =
    'const t = document.createElement("template");\nt.innerHTML = strings.join(marker);\n';

  it('skips dependencies, build output, tests and non-source files', () => {
    expect(
      findHtmlSinks(
        [
          { path: 'node_modules/react-dom/cjs/react-dom.development.js', text: REACT_DOM },
          { path: 'packages/x/node_modules/lit-html/lit-html.js', text: LIT },
          { path: 'dist/assets/index-3f2a.js', text: REACT_DOM },
          { path: 'build/static/js/main.js', text: LIT },
          { path: 'src/__tests__/card.test.ts', text: REACT_DOM },
          { path: 'src/card.spec.tsx', text: REACT_DOM },
          { path: 'src/types.d.ts', text: 'declare let x: { innerHTML = 1 };' },
          { path: 'README.md', text: 'el.innerHTML = value' },
          { path: 'styles/app.css', text: 'a{}/* innerHTML = x */' },
        ],
        BUILT
      )
    ).toEqual([]);
  });

  it('positive control: the same framework text in the app own source is a finding', () => {
    expect(
      findHtmlSinks(
        [
          { path: 'src/vendor-copy/react-dom.js', text: REACT_DOM },
          { path: 'src/vendor-copy/lit.js', text: LIT },
        ],
        BUILT
      )
    ).toEqual([
      { path: 'src/vendor-copy/lit.js', line: 2, sink: 'innerHTML' },
      { path: 'src/vendor-copy/react-dom.js', line: 2, sink: 'innerHTML' },
    ]);
  });

  it('reads every fixture of a whole tree, by path then line', () => {
    const findings = findHtmlSinks(
      POSITIVE.map(({ path, text }) => ({ path, text })),
      BUILT
    );
    expect(findings).toEqual([
      { path: 'public/board.htm', line: 17, sink: 'x-html' },
      { path: 'public/legacy.html', line: 6, sink: 'document.write' },
      { path: 'src/components/Comment.tsx', line: 8, sink: 'dangerouslySetInnerHTML' },
      { path: 'src/dom/frag.ts', line: 11, sink: 'createContextualFragment' },
      { path: 'src/dom/parse-unsafe.cts', line: 15, sink: 'parseHTMLUnsafe' },
      { path: 'src/dom/parse.ts', line: 12, sink: 'parseFromString' },
      { path: 'src/dom/unsafe.mts', line: 14, sink: 'setHTMLUnsafe' },
      { path: 'src/embed/Preview.jsx', line: 13, sink: 'srcdoc' },
      { path: 'src/feed/Card.ts', line: 2, sink: 'innerHTML' },
      { path: 'src/feed/Swap.js', line: 3, sink: 'outerHTML' },
      { path: 'src/legacy/print.cjs', line: 7, sink: 'document.writeln' },
      { path: 'src/list/append.mjs', line: 4, sink: 'insertAdjacentHTML' },
      { path: 'src/lit/entry-view.ts', line: 16, sink: 'unsafeHTML' },
      { path: 'src/routes/Post.svelte', line: 10, sink: '{@html}' },
      { path: 'src/views/Entry.vue', line: 9, sink: 'v-html' },
    ]);
  });

  it('isScannedSourcePath reads script and markup source only', () => {
    expect(
      [
        'src/a.ts',
        'src/b.TSX',
        'c.vue',
        'd.svelte',
        'e.astro',
        'index.html',
        'f.htm',
        'docs/k.mdx',
        'g.json',
        'h.md',
        'node_modules/x/i.js',
        'dist/j.js',
        // Not on this check's skip list (the theme scanner skips these; this gate reads them).
        'src/dev/l.ts',
        'scratch/m.ts',
        'test/n.ts',
      ].filter((path) => isScannedSourcePath(path, BUILT))
    ).toEqual([
      'src/a.ts',
      'src/b.TSX',
      'c.vue',
      'd.svelte',
      'e.astro',
      'index.html',
      'f.htm',
      'docs/k.mdx',
      'src/dev/l.ts',
      'scratch/m.ts',
      'test/n.ts',
    ]);
  });
});

/**
 * An AS-SHIPPED bundle (no root `package.json`) is served as submitted, so its `dist/`, `build/`
 * and nested `node_modules/` files run in the frame and are read; a BUILT one serves its build's
 * output, so the same paths are skipped. Each fixture: its own path, sink kind and line.
 */
describe('findHtmlSinks: the skip list follows the bundle kind', () => {
  const SERVED_OUTPUT = [
    {
      path: 'dist/app.js',
      text: 'const a = 1;\nconst b = 2;\nfeed.insertAdjacentHTML("beforeend", doc.data.body);\n',
      line: 3,
      sink: 'insertAdjacentHTML',
    },
    {
      path: 'build/static/render.mjs',
      text: '// 1\n// 2\n// 3\n// 4\ndocument.write(entry.html);\n',
      line: 5,
      sink: 'document.write',
    },
    {
      path: 'lib/node_modules/widget/index.js',
      text: 'export function mount(r, html) {\n  return r.createContextualFragment(html);\n}\n',
      line: 2,
      sink: 'createContextualFragment',
    },
    {
      path: 'src/__tests__/feed.test.js',
      text: '\n\n\nhost.setHTMLUnsafe(comment.text);\n',
      line: 4,
      sink: 'setHTMLUnsafe',
    },
    {
      path: 'coverage/lcov-report/prettify.js',
      text: '\n'.repeat(6) + 'pre.outerHTML = code;\n',
      line: 7,
      sink: 'outerHTML',
    },
  ] as const;
  // Read by both kinds: the control that each run reads something.
  const OWN = {
    path: 'src/main.ts',
    text: '\n'.repeat(7) + 'frame.srcdoc = post.preview;\n',
    line: 8,
    sink: 'srcdoc',
  } as const;
  // Never served code: skipped in both kinds.
  const GIT = { path: '.git/hooks/pre-commit.js', text: 'el.innerHTML = x;\n' };
  const tree = [...SERVED_OUTPUT, OWN, GIT].map(({ path, text }) => ({ path, text }));
  const finding = ({ path, line, sink }: { path: string; line: number; sink: string }) => ({
    path,
    line,
    sink,
  });

  it('fixtures are pairwise distinct', () => {
    const all = [...SERVED_OUTPUT, OWN];
    expect(new Set(all.map((f) => f.path)).size).toBe(all.length);
    expect(new Set(all.map((f) => f.line)).size).toBe(all.length);
    expect(new Set(all.map((f) => f.sink)).size).toBe(all.length);
  });

  it('🔴 as shipped: a sink under dist/, build/, node_modules/, a test or coverage is a finding', () => {
    expect(findHtmlSinks(tree, { built: false })).toEqual([
      finding(SERVED_OUTPUT[1]),
      finding(SERVED_OUTPUT[4]),
      finding(SERVED_OUTPUT[0]),
      finding(SERVED_OUTPUT[2]),
      finding(SERVED_OUTPUT[3]),
      finding(OWN),
    ]);
  });

  it('built: the same paths are skipped, the own source is still read', () => {
    expect(findHtmlSinks(tree, { built: true })).toEqual([finding(OWN)]);
  });

  it('as shipped: a .d.ts is read (fails closed); .git/ is not', () => {
    expect(isScannedSourcePath('types/globals.d.ts', { built: false })).toBe(true);
    expect(isScannedSourcePath('types/globals.d.ts', { built: true })).toBe(false);
    // A root node_modules/ is read too: the check does not rest on the build removing it.
    expect(isScannedSourcePath('node_modules/x/index.mjs', { built: false })).toBe(true);
    expect(isScannedSourcePath('node_modules/x/index.mjs', { built: true })).toBe(false);
    expect(isScannedSourcePath('.git/hooks/pre-commit.js', { built: false })).toBe(false);
    expect(isScannedSourcePath('vendor/.git/x.js', { built: false })).toBe(false);
  });

  it('🔴 sinkCheckSourcePaths decides the kind from EVERY path, by the root package.json only', () => {
    const paths = [...tree.map((f) => f.path), 'README.md', 'assets/logo.png'];
    // A package.json below the root does not make the bundle built (the build pipeline's rule).
    const asShipped = sinkCheckSourcePaths([...paths, 'node_modules/widget/package.json']);
    expect(asShipped).toEqual({
      built: false,
      paths: [
        'dist/app.js',
        'build/static/render.mjs',
        'lib/node_modules/widget/index.js',
        'src/__tests__/feed.test.js',
        'coverage/lcov-report/prettify.js',
        'src/main.ts',
      ],
    });
    expect(sinkCheckSourcePaths(['package.json', ...paths])).toEqual({
      built: true,
      paths: ['src/main.ts'],
    });
  });
});

describe('appRendersSharedContent', () => {
  it.each([
    [
      'a shared collection',
      { storage: { collections: { posts: { visibility: 'shared', write: 'own' } } } },
      true,
    ],
    [
      'an import',
      { storage: { imports: [{ from: 'source-app', collections: ['posts'], access: 'read' }] } },
      true,
    ],
    ['a shared-storage scope', { scopes: ['apps:storage:shared:read'] }, true],
    ['a storage value that does not parse', { storage: { collections: 'posts' } }, true],
    [
      'only private collections',
      { storage: { collections: { notes: { visibility: 'private' } } } },
      false,
    ],
    ['no storage', { scopes: ['apps:storage'] }, false],
    ['no manifest', null, false],
  ])('%s → %s', (_label, manifest, expected) => {
    expect(appRendersSharedContent(manifest)).toBe(expected);
  });

  it('control: the shared, import and private fixtures parse cleanly, so they are not read as unparseable', () => {
    for (const storage of [
      { collections: { posts: { visibility: 'shared', write: 'own' } } },
      { imports: [{ from: 'source-app', collections: ['posts'], access: 'read' }] },
      { collections: { notes: { visibility: 'private' } } },
    ])
      expect(parseManifestStorage({ storage }, APP_STORAGE_ALL_FEATURES_ON).errors).toEqual([]);
  });
});

describe('sharedHtmlSinkHoldReason', () => {
  it('names each finding and what lifts the hold', () => {
    expect(
      sharedHtmlSinkHoldReason([
        { path: 'src/feed/Card.ts', line: 2, sink: 'innerHTML' },
        { path: 'src/views/Entry.vue', line: 9, sink: 'v-html' },
      ])
    ).toBe(
      'This app declares shared storage and its own code passes a value into an HTML sink: ' +
        'innerHTML at src/feed/Card.ts:2; v-html at src/views/Entry.vue:9. Documents in shared ' +
        'storage are written by other users, and the app can run at its own origin, so a value ' +
        'rendered as HTML could run script there. Render shared values as text. Override only ' +
        'with a reason saying why none of these sinks can receive shared content. A later ' +
        'version of this app that declares shared storage is checked again and replaces this hold'
    );
  });

  it(`names at most ${HOLD_REASON_MAX_FINDINGS} and counts the rest, within a hold's length`, () => {
    const many = Array.from({ length: 37 }, (_, i) => ({
      path: `src/${'deep/'.repeat(40)}f${i}.ts`,
      line: i + 1,
      sink: 'innerHTML' as const,
    }));
    const reason = sharedHtmlSinkHoldReason(many);
    expect(reason).toContain('; and 27 more');
    expect(reason).not.toContain('f10.ts');
    expect(reason.length).toBeLessThanOrEqual(HOLD_REASON_MAX);
  });
});
