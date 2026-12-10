import fs from 'fs';
import os from 'os';
import path from 'path';
import { builtinModules } from 'module';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Runtime source under `apps/<app>/src` imports only packages that app's own package.json
 * declares. An undeclared import resolves only through another workspace project's
 * node_modules (usually the root's), so it breaks in any install where that copy is not
 * reachable: apps/auth imported zod undeclared, and the local auth hub answered 500 on every
 * dev-login once the root's zod was no longer reachable from it (#12290).
 *
 * Type-only imports are skipped (erased at build), as are tests, `__tests__`, mocks and
 * fixtures. Files outside `src/` (configs, e2e, scripts) are not scanned.
 */

const REPO_ROOT = process.cwd();
const SOURCE_EXT = /\.(ts|tsx|js|mjs|cjs|mts|cts|svelte)$/;
const SKIP_FILE = /\.(test|spec|browser\.test)\.[a-z]+$|\.d\.ts$/;
const SKIP_DIR = new Set(['node_modules', '__tests__', '__mocks__', '__fixtures__']);
const BUILTINS = new Set(builtinModules);

function packageName(spec: string): string | null {
  if (/^[./~$#]|^@\/|^[a-z]+:/.test(spec)) return null; // relative, alias, node:/virtual:
  const parts = spec.split('/');
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return BUILTINS.has(name) ? null : name;
}

/** A .svelte file's imports are in its `<script>` blocks; the markup is not parsed. */
function scriptText(file: string, text: string): string {
  if (!file.endsWith('.svelte')) return text;
  return [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
}

function isTypeOnly(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return true;
    const ex = node.exportClause;
    return (
      !!ex &&
      ts.isNamedExports(ex) &&
      ex.elements.length > 0 &&
      ex.elements.every((e) => e.isTypeOnly)
    );
  }
  const clause = node.importClause;
  if (!clause) return false; // side-effect import
  if (clause.isTypeOnly) return true;
  const named = clause.namedBindings;
  return (
    !clause.name &&
    !!named &&
    ts.isNamedImports(named) &&
    named.elements.length > 0 &&
    named.elements.every((e) => e.isTypeOnly)
  );
}

/** Packages a file loads at runtime: static imports and re-exports that are not type-only, and `import('x')`. */
export function importedPackages(file: string, text: string): string[] {
  const kind = /\.tsx$/.test(file)
    ? ts.ScriptKind.TSX
    : /\.[mc]?js$/.test(file)
    ? ts.ScriptKind.JS
    : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, scriptText(file, text), ts.ScriptTarget.Latest, false, kind);
  const found = new Set<string>();
  const add = (spec: string) => {
    const name = packageName(spec);
    if (name) found.add(name);
  };
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier) && !isTypeOnly(node))
        add(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...found];
}

function* sourceFiles(dir: string, root = true): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // src/test is test setup; a `test` dir deeper down is runtime code.
      if (!SKIP_DIR.has(entry.name) && !(root && entry.name === 'test'))
        yield* sourceFiles(full, false);
    } else if (SOURCE_EXT.test(entry.name) && !SKIP_FILE.test(entry.name)) {
      yield full;
    }
  }
}

/** `<file>: <package>` for every runtime import the app's package.json does not declare. */
export function undeclaredImports(appDir: string): string[] {
  const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  const declared = new Set<string>([pkg.name]);
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
    for (const name of Object.keys(pkg[key] ?? {})) declared.add(name);
  const out: string[] = [];
  for (const file of sourceFiles(path.join(appDir, 'src'))) {
    for (const name of importedPackages(file, fs.readFileSync(file, 'utf8'))) {
      if (!declared.has(name)) out.push(`${path.relative(appDir, file)}: ${name}`);
    }
  }
  return out.sort();
}

function appDirs(): string[] {
  const apps = path.join(REPO_ROOT, 'apps');
  return fs
    .readdirSync(apps)
    .map((name) => path.join(apps, name))
    .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
    .filter((dir) => fs.existsSync(path.join(dir, 'src')));
}

describe('no-undeclared-app-import', () => {
  it('scans the apps that have runtime source', () => {
    expect(appDirs().map((d) => path.basename(d))).toEqual(
      expect.arrayContaining(['auth', 'moderator', 'creator-studio', 'training-studio'])
    );
  });

  for (const dir of appDirs()) {
    it(`apps/${path.basename(dir)} declares every package its src imports`, () => {
      expect(undeclaredImports(dir)).toEqual([]);
    });
  }

  describe('control', () => {
    function fixtureApp(deps: Record<string, string>, files: Record<string, string>): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undeclared-app-import-'));
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'fx', dependencies: deps })
      );
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      }
      return dir;
    }

    it('goes red on the auth/zod case: a runtime import of an undeclared package', () => {
      const dir = fixtureApp(
        { jose: '^6.0.0' },
        {
          'src/lib/server/auth/session-shape.ts':
            "import { z } from 'zod';\nimport { jwtVerify } from 'jose';\n",
        }
      );
      expect(undeclaredImports(dir)).toEqual(['src/lib/server/auth/session-shape.ts: zod']);
    });

    it('sees imports in a .svelte script, a subpath, a re-export and a dynamic import', () => {
      const dir = fixtureApp(
        {},
        {
          'src/routes/+page.svelte':
            '<script lang="ts">\n  import Chart from \'chart.js/auto\';\n</script>\n<p>x</p>',
          'src/lib/a.ts':
            "export { x } from '@scope/pkg/sub';\nconst m = await import('lazy-pkg');\n",
        }
      );
      expect(undeclaredImports(dir)).toEqual([
        'src/lib/a.ts: @scope/pkg',
        'src/lib/a.ts: lazy-pkg',
        'src/routes/+page.svelte: chart.js',
      ]);
    });

    it('skips type-only imports, builtins, aliases, tests and comments', () => {
      const dir = fixtureApp(
        {},
        {
          'src/lib/a.ts': [
            "import type { QueryResultRow } from 'pg';",
            "import { type ChartData, type Plugin } from 'chart.js';",
            "import fs from 'fs';",
            "import { x } from 'node:crypto';",
            "import { y } from '$lib/y';",
            "import { z } from './z';",
            "// import { gone } from 'commented-out';",
          ].join('\n'),
          'src/lib/a.test.ts': "import { describe } from 'vitest';\n",
          'src/lib/__tests__/b.ts': "import { PGlite } from '@electric-sql/pglite';\n",
        }
      );
      expect(undeclaredImports(dir)).toEqual([]);
    });
  });
});
