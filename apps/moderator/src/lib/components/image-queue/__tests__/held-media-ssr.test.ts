import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * HeldMedia server-rendered per media type. This config has no Svelte plugin, so the component is
 * compiled here with its imports stubbed.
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

// Inside src, not node_modules: Vitest transforms only files outside node_modules.
const work = mkdtempSync(path.join(import.meta.dirname, '.ssr-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const IMPORTS: [RegExp, string][] = [
  [
    /import \{ heldMediaUrl \} from '\$lib\/held-media';/,
    'const heldMediaUrl = (id) => `/api/held-media/${id}`;',
  ],
  [/import \{ IconMusic \} from '@tabler\/icons-svelte';/, 'import IconMusic from "./Icon.js";'],
];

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

let html: (props: Record<string, unknown>) => string;

beforeAll(async () => {
  emit('Icon', '<svg data-icon="music"></svg>');
  let source = readFileSync(path.resolve(import.meta.dirname, '../HeldMedia.svelte'), 'utf8');
  for (const [from, to] of IMPORTS) {
    expect(source).toMatch(from);
    source = source.replace(from, to);
  }
  emit('HeldMedia', source);
  const HeldMedia = (await import(pathToFileURL(path.join(work, 'HeldMedia.js')).href)).default;
  const { render } = await import(serverEntry('svelte/server'));
  html = (props) => render(HeldMedia, { props }).body;
});

const SONG = { id: 7, type: 'audio', mimeType: 'audio/mpeg', size: '3000000', duration: '184.4' };

describe('HeldMedia', () => {
  it('plays a held song from storage where controls are offered', () => {
    const out = html({ item: SONG, controls: true });
    expect(out).toMatch(/<audio[^>]*src="\/api\/held-media\/7"/);
    expect(out).toMatch(/<audio[^>]*controls/);
    expect(out).not.toContain('<img');
  });

  it('shows a held song in a grid tile as a placeholder, with no player and no image', () => {
    const out = html({ item: SONG });
    expect(out).not.toContain('<audio');
    expect(out).not.toContain('<img');
    expect(out).toContain('data-icon="music"');
    expect(out).toContain('audio/mpeg · 2.9 MB · 184 s');
  });

  it('still draws a held image and a held video as before', () => {
    expect(html({ item: { id: 1, type: 'image' } })).toMatch(/<img[^>]*src="\/api\/held-media\/1"/);
    expect(html({ item: { id: 2, type: 'video' }, controls: true })).toMatch(
      /<video[^>]*src="\/api\/held-media\/2"/
    );
  });
});
