import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as edgeUrl from '$lib/media/edge-url';

// The compiled component is imported outside Vite, where `$lib` does not resolve.
(globalThis as Record<string, unknown>).__edgeLib = { edgeUrl };

/**
 * EdgeMedia server-rendered per media type, with the CDN image and video components stubbed: a song
 * that reaches it is a placeholder, never an <img> of an audio file.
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
    /import \{ getInferredMediaType, type EdgeUrlOptions \} from '\$lib\/media\/edge-url';/,
    'const { getInferredMediaType } = globalThis.__edgeLib.edgeUrl;',
  ],
  [/import \{ IconMusic \} from '@tabler\/icons-svelte';/, "import IconMusic from './Icon.js';"],
  [/import EdgeImage from '\.\/EdgeImage\.svelte';/, "import EdgeImage from './Image.js';"],
  [/import EdgeVideo from '\.\/EdgeVideo\.svelte';/, "import EdgeVideo from './Video.js';"],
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
  emit('Image', '<script>let { src } = $props();</script><img alt="" {src} />');
  emit('Video', '<script>let { src } = $props();</script><video {src}></video>');
  let source = readFileSync(path.resolve(import.meta.dirname, '../EdgeMedia.svelte'), 'utf8');
  for (const [from, to] of IMPORTS) {
    expect(source).toMatch(from);
    source = source.replace(from, to);
  }
  emit('EdgeMedia', source);
  const EdgeMedia = (await import(pathToFileURL(path.join(work, 'EdgeMedia.js')).href)).default;
  const { render } = await import(serverEntry('svelte/server'));
  html = (props) => render(EdgeMedia, { props }).body;
});

describe('EdgeMedia', () => {
  it('shows a song as a placeholder, never an image of the audio file', () => {
    const out = html({ src: 'song-key', type: 'audio', class: 'tile' });
    expect(out).not.toContain('<img');
    expect(out).toContain('data-icon="music"');
    expect(out).toContain('Song');
  });

  it('still draws an image and a video as before', () => {
    expect(html({ src: 'pic-key', type: 'image' })).toMatch(/<img[^>]*src="pic-key"/);
    expect(html({ src: 'clip.mp4' })).toMatch(/<video[^>]*src="clip.mp4"/);
  });
});
