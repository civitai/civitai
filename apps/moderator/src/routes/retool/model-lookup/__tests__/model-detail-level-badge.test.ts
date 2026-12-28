// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as nsfwLevels from '$lib/nsfw-levels';
import { modelUnpublishReasonLabel } from '$lib/model-unpublish-reasons';

/**
 * Model Lookup's header badges, server-rendered from the real panel with the real level helper. This
 * config has no Svelte plugin, so the panel is compiled here with its other imports pointed at stand-ins.
 *
 * 🔴 Decision (Moderation Lead, 2026-12-07): a mature model must never read "Blocked". Every
 * mature-flagged model stores the whole mature range, Blocked bit included, so labelling the stored
 * level directly called them all blocked. Do not go back to `getBrowsingLevelLabel(model.nsfwLevel)`.
 */
(globalThis as Record<string, unknown>).__lookupLevels = nsfwLevels;
(globalThis as Record<string, unknown>).__reasonLabel = modelUnpublishReasonLabel;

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
    /import \{ bulkImageManagerUrl, entityUrl, userLookupUrl, userUrl \} from '\$lib\/entity-url';/,
    "const bulkImageManagerUrl = () => '#'; const entityUrl = () => '#'; const userLookupUrl = () => '#'; const userUrl = () => '#';",
  ],
  [
    /import \{ modelUnpublishReasonLabel \} from '\$lib\/model-unpublish-reasons';/,
    'const modelUnpublishReasonLabel = globalThis.__reasonLabel;',
  ],
  [
    /import \{ LINK_CLASS, dateTime, num \} from '\$lib\/format';/,
    "const LINK_CLASS = ''; const dateTime = (v) => String(v); const num = (v) => String(v);",
  ],
  [
    /import \{ modelLevelBadge \} from '\$lib\/nsfw-levels';/,
    'const { modelLevelBadge } = globalThis.__lookupLevels;',
  ],
  [/import type \{ PageData \} from '\.\/\$types';/, ''],
];

const cache = path.resolve(import.meta.dirname, '../../../../../node_modules/.cache');
mkdirSync(cache, { recursive: true });
const work = mkdtempSync(path.join(cache, 'model-detail-level-badge-'));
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
  emit(
    'Badge',
    `<script>let { children, variant } = $props();</script><span data-badge={variant}>{@render children?.()}</span>`
  );
  let source = readFileSync(
    path.resolve(import.meta.dirname, '../ModelDetailPanel.svelte'),
    'utf8'
  );
  for (const [from, to] of IMPORTS) {
    expect(source).toMatch(from);
    source = source.replace(from, to);
  }
  emit('ModelDetailPanel', source);
  Panel = (
    await import(/* @vite-ignore */ pathToFileURL(path.join(work, 'ModelDetailPanel.js')).href)
  ).default;
  ({ render } = await import(/* @vite-ignore */ serverEntry('svelte/server')));
});

const model = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'A model',
  type: 'LORA',
  checkpointType: null,
  status: 'Published',
  availability: 'Public',
  mode: null,
  uploadType: 'Created',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  publishedAt: '2026-01-01',
  lastVersionAt: '2026-01-01',
  scannedAt: null,
  descriptionLength: 10,
  allowNoCredit: true,
  allowDerivatives: true,
  allowDifferentLicense: true,
  allowCommercialUse: [],
  meta: {},
  nsfw: false,
  nsfwLevel: 1,
  tosViolation: false,
  poi: false,
  minor: false,
  sfwOnly: false,
  underAttack: false,
  locked: false,
  unlisted: false,
  isOfficial: false,
  deletedAt: null,
  deletedBy: null,
  lockedProperties: [],
  userId: 2,
  username: null,
  userBannedAt: null,
  schema: null,
  ...over,
});

function badges(over: Record<string, unknown>) {
  document.body.innerHTML = render(Panel, {
    props: { model: model(over), actors: {}, civitaiUrl: 'https://example.test' },
  }).body;
  return [...document.querySelectorAll('[data-badge]')].map((b) => b.textContent?.trim());
}

describe('Model Lookup level badge', () => {
  it('labels a mature-flagged model by its rating and says mature, never Blocked', () => {
    // The stored level of every mature-flagged model: R | X | XXX | Blocked.
    const shown = badges({ nsfw: true, nsfwLevel: 60 });
    expect(shown).not.toContain('Blocked');
    expect(shown).toEqual(expect.arrayContaining(['XXX', 'mature']));
  });

  it('labels a non-mature model carrying a stale Blocked bit by its rating', () => {
    const shown = badges({ nsfwLevel: 33 });
    expect(shown).toContain('PG');
    expect(shown).not.toContain('Blocked');
    expect(shown).not.toContain('mature');
  });

  it('keeps Blocked for a level that is only Blocked', () => {
    expect(badges({ nsfwLevel: 32 })).toContain('Blocked');
  });

  it('still shows the real block states beside a mature rating', () => {
    const shown = badges({
      nsfw: true,
      nsfwLevel: 60,
      status: 'UnpublishedViolation',
      tosViolation: true,
      deletedAt: '2026-01-02',
    });
    expect(shown).toEqual(
      expect.arrayContaining(['UnpublishedViolation', 'ToS violation', 'deleted', 'mature'])
    );
  });
});

describe('Model Lookup unpublish reason', () => {
  const reasonRow = (key: string) => {
    document.body.innerHTML = render(Panel, {
      props: {
        model: model({ status: 'Unpublished', meta: { unpublishedReason: key } }),
        actors: {},
        civitaiUrl: 'https://example.test',
      },
    }).body;
    return document.body.textContent ?? '';
  };

  it.each([
    ['mature-underage', 'Minors displayed in a mature context', 'Mature Underage'],
    ['photo-real-underage', 'Photorealistic depiction of a minor', 'Photo Real Underage'],
  ])('shows the label for %s, not the humanized key', (key, label, humanized) => {
    const text = reasonRow(key);
    expect(text).toContain(label);
    expect(text).not.toContain(humanized);
  });

  it('shows an unknown or legacy key as stored', () => {
    expect(reasonRow('retired-reason')).toContain('retired-reason');
  });
});
