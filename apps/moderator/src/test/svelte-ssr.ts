import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Server-renders a component in a unit test. The vitest config has no Svelte plugin, so the component
 * is compiled here with the repo's own compiler, its imports rewritten (`imports`: pattern → the
 * replacement, each pattern required to match so a renamed import fails loudly), and its children
 * swapped for stand-ins (`stubs`: name → component source, importable as `./<name>.js`).
 */
const require = createRequire(import.meta.url);
const SVELTE = path.dirname(require.resolve('svelte/package.json'));
const pkg = JSON.parse(readFileSync(path.join(SVELTE, 'package.json'), 'utf8'));

/** The file URL of one of svelte's own entry points (`svelte/server`, `svelte/reactivity`, …). */
export function svelteEntry(spec: string): string {
  let e = pkg.exports['.' + spec.slice('svelte'.length)];
  while (e && typeof e === 'object') e = e.default;
  return pathToFileURL(path.join(SVELTE, e)).href;
}

const APP = path.resolve(import.meta.dirname, '../..');

/** The file URL of a path in this app, for pointing a rewritten import at the real module. */
export const appFileUrl = (relative: string) => pathToFileURL(path.resolve(APP, relative)).href;

export type SsrComponent = {
  render: (props: Record<string, unknown>) => string;
  /** Removes the compiled files; call from `afterAll`. */
  dispose: () => void;
};

export async function compileForSsr(opts: {
  /** The component, relative to this app. */
  file: string;
  imports: [RegExp, string][];
  stubs?: Record<string, string>;
}): Promise<SsrComponent> {
  const { compile } = await import(
    /* @vite-ignore */ pathToFileURL(path.join(SVELTE, 'src/compiler/index.js')).href
  );
  const cache = path.resolve(APP, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(path.join(cache, 'svelte-ssr-'));
  const emit = (name: string, source: string) => {
    const { js } = compile(source, { generate: 'server', filename: `${name}.svelte` });
    writeFileSync(
      path.join(work, `${name}.js`),
      js.code.replace(
        /(from |import )['"](svelte[^'"]*)['"]/g,
        (_: string, k: string, s: string) => `${k}'${svelteEntry(s)}'`
      )
    );
  };

  for (const [name, source] of Object.entries(opts.stubs ?? {})) emit(name, source);
  let source = readFileSync(path.resolve(APP, opts.file), 'utf8');
  for (const [from, to] of opts.imports) {
    if (!from.test(source)) throw new Error(`${opts.file} no longer matches ${from}`);
    from.lastIndex = 0; // a /g pattern's test() moves it
    source = source.replace(from, to);
  }
  const name = path.basename(opts.file, '.svelte');
  emit(name, source);
  const Component = (
    await import(/* @vite-ignore */ pathToFileURL(path.join(work, `${name}.js`)).href)
  ).default;
  const { render } = await import(/* @vite-ignore */ svelteEntry('svelte/server'));
  return {
    render: (props) => render(Component, { props }).body,
    dispose: () => rmSync(work, { recursive: true, force: true }),
  };
}
