// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Which outputs of a request get the moderator's actions panel, server-rendered. A moderator corrects
 * the rating of any output, so served outputs get it too, but only where the blob's record offers
 * its original. This config has no Svelte plugin, so the tile list is compiled here, with the panel,
 * lightbox and zoom stubbed. The panel stub marks which blob it was given.
 */
const require = createRequire(import.meta.url);
const SVELTE = path.dirname(require.resolve('svelte/package.json'));
const pkg = JSON.parse(readFileSync(path.join(SVELTE, 'package.json'), 'utf8'));
const { compile } = await import(pathToFileURL(path.join(SVELTE, 'src/compiler/index.js')).href);

function serverEntry(spec: string): string {
  let e = pkg.exports['.' + spec.slice('svelte'.length)];
  while (e && typeof e === 'object') e = e.default;
  return pathToFileURL(path.join(SVELTE, e)).href;
}

const APP = path.resolve(import.meta.dirname, '../../../../..');
const fileUrl = (p: string) => pathToFileURL(path.resolve(APP, p)).href;
const SHARED = path.resolve(APP, '../../packages/civitai-shared/src');

const IMPORTS: [RegExp, string][] = [
  [
    /from '@civitai\/shared\/orchestrator-blocked-reason';/,
    `from '${pathToFileURL(path.join(SHARED, 'orchestrator-blocked-reason.ts')).href}';`,
  ],
  [
    /from '@civitai\/shared\/orchestrator-nsfw-level';/,
    `from '${pathToFileURL(path.join(SHARED, 'orchestrator-nsfw-level.ts')).href}';`,
  ],
  [/import Lightbox from '[^']+';/, "import Lightbox from './Stub.js';"],
  [/import ZoomPan from '[^']+';/, "import ZoomPan from './Stub.js';"],
  [/from '\$lib\/generation-original';/, `from '${fileUrl('src/lib/generation-original.ts')}';`],
  [/import type \{ LightboxItem \} from '[^']+';/, ''],
  [/import type \{ BlobView \} from '[^']+';/, ''],
  [/import type \{[^}]*\} from '\$lib\/server\/user-workflows\.service';/, ''],
  [/from '\$lib\/unserved-output';/, `from '${fileUrl('src/lib/unserved-output.ts')}';`],
  [/import OutputActions from '[^']+';/, "import OutputActions from './OutputActions.js';"],
];

const cache = path.resolve(APP, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const work = mkdtempSync(path.join(cache, 'request-outputs-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function emit(name: string, source: string) {
  const { js } = compile(source, { generate: 'server', filename: `${name}.svelte` });
  writeFileSync(
    path.join(work, `${name}.js`),
    js.code.replace(
      /(from |import )['"](svelte[^'"]*)['"]/g,
      (_: string, k: string, s: string) => `${k}'${serverEntry(s)}'`
    )
  );
}

let Outputs: unknown;
let render: (c: unknown, o: { props: unknown }) => { body: string };

beforeAll(async () => {
  emit('Stub', `<script>let { children } = $props();</script>{@render children?.()}`);
  emit(
    'OutputActions',
    `<script>let { blobId } = $props();</script><div data-actions={blobId}></div>`
  );
  let source = readFileSync(path.resolve(import.meta.dirname, '../RequestOutputs.svelte'), 'utf8');
  for (const [from, to] of IMPORTS) {
    expect(source).toMatch(from);
    source = source.replace(from, to);
  }
  emit('RequestOutputs', source);
  Outputs = (
    await import(/* @vite-ignore */ pathToFileURL(path.join(work, 'RequestOutputs.js')).href)
  ).default;
  ({ render } = await import(/* @vite-ignore */ serverEntry('svelte/server')));
});

const view = (status: string) => ({
  status,
  contentType: 'image/png',
  nsfwLevel: 'PG13',
  nsfwCeiling: null,
  blockedReason: null,
  review: null,
  ratedBy: null,
});
const media = (id: string) => ({
  id,
  url: `https://blobs/${id}`,
  type: 'image',
  width: null,
  height: null,
  nsfwLevel: 'pg13',
});

function panels(originals: Record<string, unknown>) {
  document.body.innerHTML = render(Outputs, {
    props: {
      workflowId: '990004821-20261206183012345-k2xq',
      media: [media('served.png'), media('served-unread.png')],
      withheld: [{ id: 'withheld.png', reason: 'MatureContent', nsfwLevel: 'x', unserved: null }],
      originals,
    },
  }).body;
  return [...document.querySelectorAll('[data-actions]')].map((e) =>
    e.getAttribute('data-actions')
  );
}

describe("a request's outputs", () => {
  it('give a served output the actions panel, as a withheld one has', () => {
    expect(
      panels({
        'served.png': view('original'),
        'served-unread.png': view('original'),
        'withheld.png': view('original'),
      })
    ).toEqual(['withheld.png', 'served.png', 'served-unread.png']);
  });

  it('give no panel where the blob offers no original: withheld by the route, gone or unread', () => {
    expect(
      panels({
        'served.png': view('withheld'),
        'served-unread.png': view('unreadable'),
        'withheld.png': view('gone'),
      })
    ).toEqual([]);
  });
});
