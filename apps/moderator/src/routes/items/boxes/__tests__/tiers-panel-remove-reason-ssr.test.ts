// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * A tier that still holds contents can't be removed, and a disabled button takes no pointer events,
 * so a `title` on it never shows. The reason has to be on the page as text, with the button pointing
 * at it. This config has no Svelte plugin, so TiersPanel and the real DecisionUnavailable are compiled
 * here; Button and Input are plain elements that keep the attributes the panel gives them.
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

const SRC = path.resolve(import.meta.dirname, '../../../..');
const STUBS: Record<string, string> = {
  Icon: '',
  Button: `<script>let { children, size, variant, ...rest } = $props();</script><button {...rest}>{@render children?.()}</button>`,
  Input: `<script>let { value = $bindable(), ...rest } = $props();</script><input {...rest} />`,
};
const IMPORTS: [RegExp, string][] = [
  [
    /import \{ IconArrowDown, IconArrowUp, IconTrash \} from '[^']+';/,
    "import IconArrowDown from './Icon.js'; import IconArrowUp from './Icon.js'; import IconTrash from './Icon.js';",
  ],
  [/import \{ Button \} from '[^']+';/, "import Button from './Button.js';"],
  [/import \{ Input \} from '[^']+';/, "import Input from './Input.js';"],
  [
    /import DecisionUnavailable from '[^']+';/,
    "import DecisionUnavailable from './DecisionUnavailable.js';",
  ],
  [
    /import \{ TIER_KEY_PATTERN, type BoxDraft \} from '[^']+';/,
    'const TIER_KEY_PATTERN = /^[a-z0-9-]+$/;',
  ],
];

const cache = path.resolve(import.meta.dirname, '../../../../../node_modules/.cache');
mkdirSync(cache, { recursive: true });
const work = mkdtempSync(path.join(cache, 'tiers-panel-'));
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

let Panel: unknown;
let render: (c: unknown, o: { props: unknown }) => { body: string };

beforeAll(async () => {
  for (const [name, source] of Object.entries(STUBS)) emit(name, source);
  emit(
    'DecisionUnavailable',
    readFileSync(path.join(SRC, 'lib/components/triage/DecisionUnavailable.svelte'), 'utf8')
  );
  let panel = readFileSync(path.join(SRC, 'routes/items/boxes/[id]/TiersPanel.svelte'), 'utf8');
  for (const [from, to] of IMPORTS) panel = panel.replace(from, to);
  expect(panel).not.toMatch(/from '(@civitai|@tabler|\$lib)/);
  emit('Panel', panel);
  Panel = (await import(/* @vite-ignore */ pathToFileURL(path.join(work, 'Panel.js')).href))
    .default;
  ({ render } = await import(/* @vite-ignore */ serverEntry('svelte/server')));
});

const tier = (key: string) => ({ key, name: key, weight: 1, color: null });

function show(contents: { tierKey: string }[]) {
  document.body.innerHTML = render(Panel, {
    props: { draft: { tiers: [tier('common'), tier('rare')], contents } },
  }).body;
}

const removeButtons = () => [
  ...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove tier"]'),
];

describe('TiersPanel remove-tier reason', () => {
  it('shows why a tier with contents cannot be removed, as text the button points at', () => {
    show([{ tierKey: 'rare' }]);
    const [common, rare] = removeButtons();

    expect(rare.hasAttribute('disabled')).toBe(true);
    const line = document.getElementById(rare.getAttribute('aria-describedby') ?? '');
    expect(line?.textContent).toBe('Move or remove its contents before removing this tier.');

    // control: an empty tier can be removed and has no reason line
    expect(common.hasAttribute('disabled')).toBe(false);
    expect(common.hasAttribute('aria-describedby')).toBe(false);
    expect(document.querySelectorAll('[data-testid="decision-unavailable"]')).toHaveLength(1);
  });
});
