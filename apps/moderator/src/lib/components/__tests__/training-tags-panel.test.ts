// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fetchJson from '$lib/fetch-json';
import * as format from '$lib/format';
import * as keepLastCore from '$lib/keep-last';
import * as previewFile from '$lib/model-preview-file';
import type { ModelFile } from '$lib/server/model-files.service';
import * as captions from '$lib/training-captions';
import * as view from '$lib/training-tags-view';
import type { TrainingTagsView } from '$lib/training-tags-view';

// The compiled panel is imported outside Vite, where `$lib` does not resolve.
(globalThis as Record<string, unknown>).__tagsLib = {
  fetchJson,
  format,
  keepLastCore,
  previewFile,
  view,
  captions,
};

/**
 * The Model Lookup "Training tags" panel, mounted in the browser build with its UI primitives
 * stubbed and its own modules real, the server answer stubbed at `fetch`. The caveat is a moderation
 * requirement: tags come from the uploader, so no state may show without it.
 */
const require = createRequire(import.meta.url);
const SVELTE = path.dirname(require.resolve('svelte/package.json'));
const pkg = JSON.parse(readFileSync(path.join(SVELTE, 'package.json'), 'utf8'));
const { compile, compileModule } = await import(
  pathToFileURL(path.join(SVELTE, 'src/compiler/index.js')).href
);

function clientEntry(spec: string): string {
  let e = pkg.exports['.' + spec.slice('svelte'.length)];
  while (e && typeof e === 'object') e = e.browser ?? e.default;
  return pathToFileURL(path.join(SVELTE, e)).href;
}

// Inside src, not node_modules: Vitest transforms only files outside node_modules, and CI reads no
// path outside the app.
const work = mkdtempSync(path.join(import.meta.dirname, '.training-tags-panel-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const svelteImports = (code: string) =>
  code.replace(
    /(from |import )['"](svelte[^'"]*)['"]/g,
    (_: string, k: string, s: string) => `${k}'${clientEntry(s)}'`
  );

function swap(source: string, imports: [RegExp, string][]) {
  for (const [from, to] of imports) {
    expect(source).toMatch(from);
    source = source.replace(from, to);
  }
  return source;
}

function emit(name: string, source: string) {
  const { js } = compile(source, { generate: 'client', filename: `${name}.svelte` });
  writeFileSync(path.join(work, `${name}.js`), svelteImports(js.code));
}

const read = (rel: string) => readFileSync(path.resolve(import.meta.dirname, rel), 'utf8');
const LIB = 'globalThis.__tagsLib';

let Panel: unknown;
let svelte: {
  mount: (c: unknown, o: { target: Element; props: unknown }) => unknown;
  unmount: (app: unknown) => void;
  flushSync: () => void;
  tick: () => Promise<void>;
};

beforeAll(async () => {
  emit(
    'Badge',
    `<script>let { children, ...rest } = $props();</script><span {...rest}>{@render children?.()}</span>`
  );
  emit(
    'Button',
    `<script>let { children, variant, size, ...rest } = $props();</script><button {...rest}>{@render children?.()}</button>`
  );
  emit(
    'Input',
    `<script>let { value = $bindable(''), ...rest } = $props();</script><input bind:value {...rest} />`
  );

  const keepLastTs = ts.transpileModule(read('../../keep-last.svelte.ts'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const keepLast = compileModule(
    swap(keepLastTs, [
      [
        /import \{[^}]*\} from '\.\/keep-last';/,
        `const { begin, idle, settle } = ${LIB}.keepLastCore;`,
      ],
    ]),
    { generate: 'client', filename: 'keep-last.svelte.js' }
  );
  writeFileSync(path.join(work, 'keep-last.svelte.js'), svelteImports(keepLast.js.code));

  emit(
    'Panel',
    swap(read('../TrainingTagsPanel.svelte'), [
      [/import \{ Badge \} from '[^']+';/, "import Badge from './Badge.js';"],
      [/import \{ Button \} from '[^']+';/, "import Button from './Button.js';"],
      [/import \{ Input \} from '[^']+';/, "import Input from './Input.js';"],
      [
        /import \{ fetchJson \} from '\$lib\/fetch-json';/,
        `const { fetchJson } = ${LIB}.fetchJson;`,
      ],
      [/import \{ num, plural \} from '\$lib\/format';/, `const { num, plural } = ${LIB}.format;`],
      [
        /import \{ keepLast \} from '\$lib\/keep-last\.svelte';/,
        "import { keepLast } from './keep-last.svelte.js';",
      ],
      [
        /import \{ fileScanFlag \} from '\$lib\/model-preview-file';/,
        `const { fileScanFlag } = ${LIB}.previewFile;`,
      ],
      [/import type \{ ModelFile \} from '[^']+';/, ''],
      [
        /import \{ CAPTIONS_CAVEAT \} from '\$lib\/training-captions';/,
        `const { CAPTIONS_CAVEAT } = ${LIB}.captions;`,
      ],
      [
        /import \{\s*TRAINING_TAGS_VIEW,\s*type TrainingTagsResponse,\s*type TrainingTagsView,\s*\} from '\$lib\/training-tags-view';/,
        `const { TRAINING_TAGS_VIEW } = ${LIB}.view;`,
      ],
    ])
  );
  Panel = (await import(/* @vite-ignore */ pathToFileURL(path.join(work, 'Panel.js')).href))
    .default;
  svelte = await import(/* @vite-ignore */ clientEntry('svelte'));
});

const CAVEAT =
  'The uploader can edit or remove it. No tags, or harmless tags, do not clear a model.';

const file = (over: Partial<ModelFile> = {}): ModelFile => ({
  id: 7,
  name: 'model.safetensors',
  type: 'Model',
  sizeKB: 1,
  format: 'SafeTensor',
  pickleScan: 'Success',
  virusScan: 'Success',
  visibility: 'Public',
  purged: false,
  ...over,
});

const okView = view.trainingTagsView(
  {
    ss_tag_frequency: JSON.stringify({ '10_set': { 'red hat': 3, smile: 2 } }),
    ss_dataset_dirs: JSON.stringify({ '10_set': { n_repeats: 10, img_count: 3 } }),
  },
  1000
);
const withStatus = (status: TrainingTagsView['status']): TrainingTagsView => ({
  ...view.trainingTagsView(null, null),
  status,
});

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  document.body.innerHTML = '';
});

const answer = (status: number, body: unknown) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));

/** Mounts the panel, opens it, and waits for the read to settle. */
async function open(f: ModelFile = file()) {
  const target = document.createElement('div');
  document.body.append(target);
  const app = svelte.mount(Panel, { target, props: { file: f } });
  svelte.flushSync();
  const details = target.querySelector('details')!;
  details.open = true;
  details.dispatchEvent(new Event('toggle'));
  await vi.waitFor(() => {
    svelte.flushSync();
    if (target.textContent?.includes('Reading the file')) throw new Error('still reading');
  });
  return { text: target.textContent ?? '', app };
}

describe('the training tags panel', () => {
  const states: [string, () => void, Partial<ModelFile>?][] = [
    ['ok', () => answer(200, okView)],
    ['ok, partly read', () => answer(200, { ...okView, truncated: true })],
    ['no header', () => answer(200, withStatus('no-header'))],
    [
      'no header, not scanned yet',
      () => answer(200, withStatus('no-header')),
      { pickleScan: 'Pending' },
    ],
    ['too large', () => answer(200, withStatus('too-large'))],
    ['no tag keys', () => answer(200, withStatus('no-tag-keys'))],
    ['placeholder', () => answer(200, withStatus('placeholder'))],
    ['parse failed', () => answer(200, withStatus('parse-failed'))],
    ['read error', () => answer(500, { message: 'boom' })],
  ];

  it.each(states)('shows the caveat when the answer is %s', async (_, respond, over) => {
    respond();
    const { text, app } = await open(file(over));
    expect(fetchMock).toHaveBeenCalledWith('/api/training-tags/7');
    expect(text).toContain(CAVEAT);
    svelte.unmount(app);
  });

  it('shows what each state says, so the caveat is checked against the state it claims', async () => {
    const said: Record<string, string> = {
      ok: 'red hat',
      'no header, not scanned yet': 'Not scanned yet, so no metadata has been read.',
      'parse failed': 'The training-tag metadata could not be read.',
      'read error': "Could not read this file's training tags.",
    };
    for (const [name, respond, over] of states) {
      if (!said[name]) continue;
      respond();
      const { text, app } = await open(file(over));
      expect(text, name).toContain(said[name]);
      svelte.unmount(app);
    }
  });

  it('names the captions as the source, with their own caveat, when the tags came from them', async () => {
    answer(200, { ...okView, source: 'captions' });
    const { text, app } = await open();
    expect(text).toContain("so these are counted from the version's training dataset");
    expect(text).toContain(captions.CAPTIONS_CAVEAT);
    expect(text).not.toContain(CAVEAT);
    svelte.unmount(app);
  });
});
