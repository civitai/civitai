// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GeneratedWorkflow } from '$lib/server/user-workflows.service';

/**
 * One generation in the moderator's per-account history, server-rendered. This config has no Svelte
 * plugin, so the card is compiled here with its UI imports pointed at stand-ins.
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

const IMPORTS: [RegExp, string][] = [
  [/import \{ Badge \} from '[^']+';/, "import Badge from './Badge.js';"],
  [
    /import \{ clipboardFeedback \} from '\$lib\/clipboard\.svelte';/,
    'const clipboardFeedback = () => ({ copied: () => false, failed: () => false, copy: () => {} });',
  ],
  [/import \{ dateTime \} from '\$lib\/format';/, 'const dateTime = (v) => String(v);'],
  [/import type \{[^}]*\} from '\$lib\/server\/user-workflows\.service';/, ''],
  // The real copy, so the tiles' wording is what ships.
  [
    /from '\$lib\/unserved-output';/,
    `from '${pathToFileURL(path.resolve(import.meta.dirname, '../../unserved-output.ts')).href}';`,
  ],
];

const cache = path.resolve(import.meta.dirname, '../../../../node_modules/.cache');
mkdirSync(cache, { recursive: true });
const work = mkdtempSync(path.join(cache, 'user-workflow-card-'));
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

let Card: unknown;
let render: (c: unknown, o: { props: unknown }) => { body: string };

beforeAll(async () => {
  emit(
    'Badge',
    `<script>let { children, variant, ...rest } = $props();</script><span {...rest}>{@render children?.()}</span>`
  );
  let source = readFileSync(
    path.resolve(import.meta.dirname, '../UserWorkflowCard.svelte'),
    'utf8'
  );
  for (const [from, to] of IMPORTS) {
    expect(source).toMatch(from);
    source = source.replace(from, to);
  }
  emit('UserWorkflowCard', source);
  Card = (
    await import(/* @vite-ignore */ pathToFileURL(path.join(work, 'UserWorkflowCard.js')).href)
  ).default;
  ({ render } = await import(/* @vite-ignore */ serverEntry('svelte/server')));
});

const WORKFLOW_ID = '5-20260818171734275';

const workflow = (over: Partial<GeneratedWorkflow>): GeneratedWorkflow => ({
  allowMatureContent: true,
  nsfwCap: null,
  id: WORKFLOW_ID,
  requestUrl: null,
  createdAt: null,
  status: 'Succeeded',
  prompt: null,
  negativePrompt: null,
  workflow: null,
  ecosystem: null,
  origin: 'onsite',
  sourceTag: null,
  paramsMissing: false,
  media: [],
  withheld: [],
  resources: [],
  settings: [],
  charges: null,
  ...over,
});

function show(w: GeneratedWorkflow) {
  document.body.innerHTML = render(Card, { props: { workflow: w, showOrigin: false } }).body;
  return document.body;
}

const tiles = (root: HTMLElement) =>
  [...root.querySelectorAll('[data-withheld]')].map((t) =>
    t.firstElementChild?.textContent?.trim()
  );

describe('a generation card in the per-account history', () => {
  it('shows the workflow id', () => {
    expect(show(workflow({})).querySelector('[data-workflow-id]')?.textContent).toBe(WORKFLOW_ID);
  });

  it('links the workflow id to its request view when the moderator may open it, in a new tab', () => {
    const url = `/generation/${WORKFLOW_ID}`;
    const link = show(workflow({ requestUrl: url })).querySelector('a:has([data-workflow-id])');
    expect(link?.getAttribute('href')).toBe(url);
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(show(workflow({})).querySelector('a:has([data-workflow-id])')).toBeNull();
  });

  it("labels a withheld output with the moderator name of the orchestrator's reason, code beside it", () => {
    const root = show(
      workflow({
        withheld: [
          { id: 'b.png', reason: 'tos', nsfwLevel: null, unserved: null },
          { id: 'c.png', reason: 'SomethingNew', nsfwLevel: null, unserved: null },
        ],
      })
    );
    expect(tiles(root)).toEqual([
      'Blocked for the user: Terms of service',
      'Blocked for the user: SomethingNew',
    ]);
    expect([...root.querySelectorAll('[data-withheld] code')].map((c) => c.textContent)).toEqual([
      'tos',
      'SomethingNew',
    ]);
  });

  it('labels a withheld output with no reason as not served', () => {
    expect(
      tiles(
        show(workflow({ withheld: [{ id: null, reason: null, nsfwLevel: null, unserved: null }] }))
      )
    ).toEqual(['Not served (expired or no reason given)']);
  });

  it('renders no media or link for a withheld output', () => {
    // The url travels in the payload only if the service leaks it; the card must not draw one anyway.
    const leaked = {
      id: 'b.png',
      reason: 'tos',
      nsfwLevel: null,
      unserved: null,
      url: 'https://blobs/b.png',
    };
    const root = show(workflow({ withheld: [leaked] }));
    expect(root.querySelector('[data-withheld]')).not.toBeNull();
    expect(root.querySelectorAll('img, video, a, [src], [href]')).toHaveLength(0);
    expect(root.innerHTML).not.toContain('blobs/b.png');
  });

  it('lists each resource, linked to its version when it was named', () => {
    const root = show(
      workflow({
        resources: [
          {
            versionId: 101,
            air: null,
            name: null,
            strength: 0.8,
            model: {
              id: 1,
              name: 'Base Model',
              versionName: 'v1.0',
              url: 'https://site.test/models/1?modelVersionId=101',
            },
          },
          { versionId: 999, air: null, name: null, strength: null, model: null },
        ],
      })
    );
    const items = [...root.querySelectorAll('[data-resources] li')];
    expect(items.map((li) => li.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Base Model · v1.0 (0.8)',
      'version 999',
    ]);
    expect(items[0].querySelector('a')?.getAttribute('href')).toBe(
      'https://site.test/models/1?modelVersionId=101'
    );
  });
});
