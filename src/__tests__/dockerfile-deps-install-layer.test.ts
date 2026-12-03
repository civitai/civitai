import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * The root Dockerfile's dependency install layer must depend only on what `pnpm install`
 * reads, so that editing source under packages/ or scripts/ does not re-run the install.
 *
 * Docker caches a RUN by everything copied before it. When the deps stage copied the whole
 * packages/ and scripts/ trees ahead of `pnpm install`, a change to ANY file in either tree
 * invalidated the install layer and every image build re-ran the full install. The deps stage
 * now copies, before the install, only: individual files, plus patches/ (which
 * patchedDependencies points into).
 *
 * Copying files one by one has its own failure mode, which this file also pins: a workspace
 * package added under packages/ without a matching `COPY .../package.json` line would be
 * missing from the install (its dependencies never installed), and a new script that
 * `postinstall` runs would be missing when the install runs it.
 *
 * The postinstall check covers only the files named directly: `node <file>` (.js, .mjs,
 * .cjs) in the ROOT package.json's install lifecycle scripts (following `pnpm run`
 * indirection), and `provider = "node ..."` generators in the Prisma schema. It does NOT follow what those files import, does not see .ts scripts, and does not read
 * lifecycle scripts in packages/*. A relative import added to one of the copied scripts (or a
 * package that gains a postinstall) passes here and fails the image build's `pnpm install` with
 * a missing module; copy the new file into the deps stage alongside the script that imports it.
 *
 * What is deliberately NOT checked: apps/*. They are workspace projects too, but the deps
 * stage has never copied them before the main install (only Training Studio is installed,
 * by a separate filtered install after it); that is unchanged.
 *
 * On origin/main before this change, `deps stage copies no directory tree...` fails naming
 * `packages` and `scripts`, and the per-package and postinstall-input checks fail because no
 * individual `packages/<name>/package.json` or `scripts/<file>` COPY lines exist. The
 * CONTROL tests run the same readers on that origin/main shape, inline, so the guard is shown
 * to go red without needing the old file.
 */

const REPO_ROOT = process.cwd();
const DOCKERFILE = 'Dockerfile';

/** Directories the deps stage may copy whole before the install. */
const ALLOWED_DIRECTORY_SOURCES = ['patches'];

type Instruction = { stage: string; keyword: string; args: string };

/**
 * The Dockerfile as instructions: comments dropped, `\` continuations joined, each tagged with
 * the stage (`FROM ... AS <name>`) it belongs to. Lines before the first FROM are stage ''.
 */
function parseInstructions(dockerfile: string): Instruction[] {
  const out: Instruction[] = [];
  let stage = '';
  let pending = '';
  for (const raw of dockerfile.split('\n')) {
    // Docker drops comment lines, including ones inside a `\` continuation.
    if (/^[ \t]*#/.test(raw)) continue;
    const line = raw.replace(/[ \t]+$/, '');
    if (line.endsWith('\\')) {
      pending += line.slice(0, -1) + ' ';
      continue;
    }
    const full = (pending + line).trim();
    pending = '';
    if (full === '') continue;
    const m = /^(\S+)[ \t]*(.*)$/.exec(full);
    if (!m) continue;
    const keyword = m[1].toUpperCase();
    const args = m[2];
    if (keyword === 'FROM') {
      const as = /[ \t]AS[ \t]+(\S+)\s*$/i.exec(args);
      stage = as ? as[1].toLowerCase() : '';
    }
    out.push({ stage, keyword, args });
  }
  return out;
}

/** COPY sources (flags stripped, destination dropped). JSON-array form is refused loudly. */
function copySources(args: string): { sources: string[]; from: string | null } {
  if (args.trim().startsWith('[')) {
    throw new Error(`JSON-form COPY is not read by this guard: COPY ${args}`);
  }
  const tokens = args.split(/[ \t]+/).filter(Boolean);
  let from: string | null = null;
  const rest: string[] = [];
  for (const t of tokens) {
    if (t.startsWith('--')) {
      const f = /^--from=(.+)$/.exec(t);
      if (f) from = f[1];
      continue;
    }
    rest.push(t);
  }
  return { sources: rest.slice(0, -1), from };
}

/** Every context-COPY source in `stage` before its first RUN that runs `pnpm install`. */
function sourcesBeforeInstall(instructions: Instruction[], stage: string): string[] {
  const inStage = instructions.filter((i) => i.stage === stage);
  const installAt = inStage.findIndex(
    (i) => i.keyword === 'RUN' && /\bpnpm[ \t]+install\b/.test(i.args)
  );
  if (installAt === -1) throw new Error(`no \`pnpm install\` RUN in stage ${stage}`);
  return inStage
    .slice(0, installAt)
    .filter((i) => i.keyword === 'COPY' || i.keyword === 'ADD')
    .flatMap((i) => {
      const { sources, from } = copySources(i.args);
      return from === null ? sources : [];
    })
    .map((s) => s.replace(/^\.\//, '').replace(/\/+$/, '') || '.');
}

/**
 * Sources that are a directory tree (or a glob, or missing) and not on the allow-list.
 * `kind` is injected so the CONTROL tests can run it against a described tree.
 */
function directoryTreeSources(
  sources: string[],
  kind: (rel: string) => 'file' | 'dir' | 'missing'
): string[] {
  return sources.filter((s) => {
    if (ALLOWED_DIRECTORY_SOURCES.includes(s)) return false;
    if (/[*?[]/.test(s)) return true;
    return kind(s) !== 'file';
  });
}

function onDisk(rel: string): 'file' | 'dir' | 'missing' {
  try {
    return fs.statSync(path.join(REPO_ROOT, rel)).isDirectory() ? 'dir' : 'file';
  } catch {
    return 'missing';
  }
}

/** `packages/<name>` importers in the lockfile: an independent list of the workspace packages. */
function lockfilePackageImporters(lockfile: string): string[] {
  return [...lockfile.matchAll(/^ {2}(packages\/[^\s:/]+):/gm)].map((m) => m[1]).sort();
}

/** packages/<name> directories that have a package.json, read from the filesystem. */
function packageDirsOnDisk(): string[] {
  return fs
    .readdirSync(path.join(REPO_ROOT, 'packages'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => `packages/${d.name}`)
    .filter((p) => fs.existsSync(path.join(REPO_ROOT, p, 'package.json')))
    .sort();
}

/** `node <path>` scripts that `postinstall` runs, through `pnpm run <script>` indirection. */
function postinstallNodeScripts(scripts: Record<string, string>): string[] {
  const seen = new Set<string>();
  const files = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name) || !(name in scripts)) return;
    seen.add(name);
    const cmd = scripts[name];
    for (const m of cmd.matchAll(/\bnode[ \t]+(?:--\S+[ \t]+)*(\S+\.[cm]?js)\b/g)) {
      files.add(m[1].replace(/^\.\//, ''));
    }
    for (const m of cmd.matchAll(/\b(?:pnpm|npm)[ \t]+(?:run[ \t]+)?([\w:-]+)/g)) visit(m[1]);
  };
  visit('preinstall');
  visit('install');
  visit('postinstall');
  visit('prepare');
  return [...files].sort();
}

/** `provider = "node <path>"` generators in a Prisma schema. */
function prismaLocalGenerators(schema: string): string[] {
  return [...schema.matchAll(/^\s*provider\s*=\s*"node\s+([^"\s]+)"/gm)]
    .map((m) => m[1].replace(/^\.\//, ''))
    .sort();
}

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

const instructions = parseInstructions(read(DOCKERFILE));
const depsSources = sourcesBeforeInstall(instructions, 'deps');
const rootPackageJson = JSON.parse(read('package.json'));

/** The deps stage of origin/main before this change, verbatim in the lines that matter. */
const ORIGIN_MAIN_DEPS = [
  'FROM base-${LIBC} AS deps',
  'WORKDIR /app',
  'RUN corepack enable && corepack prepare pnpm@10.28.1 --activate',
  'COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./',
  'COPY packages ./packages',
  'COPY scripts ./scripts',
  'COPY patches ./patches',
  'ARG LIBC',
  'RUN --mount=type=cache,id=pnpm-store-${LIBC},target=/root/.local/share/pnpm/store \\',
  '    pnpm install --frozen-lockfile',
].join('\n');

describe('root Dockerfile: the deps install layer depends only on install inputs', () => {
  it('CONTROL: the readers flag the origin/main deps stage', () => {
    const sources = sourcesBeforeInstall(parseInstructions(ORIGIN_MAIN_DEPS), 'deps');
    expect(sources).toEqual([
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'package.json',
      'packages',
      'scripts',
      'patches',
    ]);
    // Against the real tree: packages and scripts are directories, patches is allowed.
    expect(directoryTreeSources(sources, onDisk)).toEqual(['packages', 'scripts']);
  });

  it('CONTROL: a glob, a missing path and a `.` are all flagged; a file is not', () => {
    const kind = (rel: string): 'file' | 'dir' | 'missing' =>
      rel === 'Dockerfile' ? 'file' : rel === '.' ? 'dir' : 'missing';
    expect(
      directoryTreeSources(['Dockerfile', '.', 'packages/*/package.json', 'nope'], kind)
    ).toEqual(['.', 'packages/*/package.json', 'nope']);
  });

  it('CONTROL: continuation lines and `--from` copies are read correctly', () => {
    const df = [
      'FROM x AS deps',
      'COPY --from=other /a ./a',
      'COPY --chown=1:1 \\',
      '  one.json two.json ./',
      '# COPY packages ./packages',
      'RUN pnpm install',
      'COPY packages ./packages',
    ].join('\n');
    expect(sourcesBeforeInstall(parseInstructions(df), 'deps')).toEqual(['one.json', 'two.json']);
  });

  it('the deps stage was found and copies the root manifests before the install', () => {
    // Positive control for everything below: an empty source list would pass the tree check.
    expect(depsSources).toEqual(
      expect.arrayContaining(['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json'])
    );
  });

  it('deps stage copies no directory tree (other than patches/) before `pnpm install`', () => {
    expect(
      directoryTreeSources(depsSources, onDisk),
      `${DOCKERFILE}'s deps stage copies these directory trees, globs or missing paths before ` +
        `\`pnpm install\`. Any file change inside a copied tree re-runs the whole install. Copy ` +
        `the individual files the install reads instead; the full tree arrives in the builder.`
    ).toEqual([]);
  });

  it('every packages/* workspace package has its package.json copied before the install', () => {
    const onDiskPkgs = packageDirsOnDisk();
    const lockPkgs = lockfilePackageImporters(read('pnpm-lock.yaml'));
    // Two independent readers of "which workspace packages exist" must agree, and be non-empty.
    expect(onDiskPkgs.length).toBeGreaterThan(0);
    expect(lockPkgs).toEqual(onDiskPkgs);
    expect(read('pnpm-workspace.yaml')).toMatch(/^\s*-\s*['"]?packages\/\*['"]?\s*$/m);

    const copied = depsSources
      .filter((s) => /^packages\/[^/]+\/package\.json$/.test(s))
      .map((s) => path.dirname(s))
      .sort();
    expect(
      copied,
      `${DOCKERFILE}'s deps stage must have exactly one \`COPY packages/<name>/package.json ` +
        `./packages/<name>/package.json\` line per workspace package, before \`pnpm install\`. ` +
        `Add a line for a new package; remove the line of a deleted one.`
    ).toEqual(onDiskPkgs);
  });

  it('every file postinstall reads is copied before the install', () => {
    const scripts = postinstallNodeScripts(rootPackageJson.scripts ?? {});
    const prismaSchemaPath: string = rootPackageJson.prisma?.schema;
    const fullSchema = prismaSchemaPath.replace(/schema\.prisma$/, 'schema.full.prisma');
    const generators = prismaLocalGenerators(read(fullSchema));
    // Positive controls: today postinstall runs the slim-schema script, and the schema names
    // two local generators. A reader that found nothing would make the check below vacuous.
    expect(scripts).toContain('scripts/generate-slim-schema.js');
    expect(generators.length).toBeGreaterThan(0);

    const required = [...scripts, ...generators, fullSchema];
    const missing = required.filter((f) => !depsSources.includes(f));
    expect(
      missing,
      `${DOCKERFILE}'s deps stage runs \`pnpm install\` (whose postinstall runs db:generate) ` +
        `without these files. Copy each one explicitly before the install.`
    ).toEqual([]);
  });
});

describe('root Dockerfile: the bundle-budget report is off the builder chain', () => {
  it('bundle-budget runs in its own stage, and the runner copies both reports from it', () => {
    const budgetRuns = instructions.filter(
      (i) => i.keyword === 'RUN' && /scripts\/bundle-budget\.mjs/.test(i.args)
    );
    expect(budgetRuns.map((i) => i.stage)).toEqual(['bundle-budget']);
    // Report-only: a budget breach must not fail the image build.
    expect(budgetRuns[0].args).toMatch(/\|\|[ \t]*true/);

    const runnerReportCopies = instructions
      .filter((i) => i.stage === 'runner' && i.keyword === 'COPY')
      .map((i) => copySources(i.args))
      .filter((c) => c.sources.some((s) => /bundle-budget\.(txt|json)$/.test(s)));
    expect(runnerReportCopies).toEqual([
      { from: 'bundle-budget', sources: ['/app/bundle-budget.txt'] },
      { from: 'bundle-budget', sources: ['/app/bundle-budget.json'] },
    ]);
  });
});
