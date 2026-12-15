import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createGateCore, SUBMIT_FOR_REVIEW } from '@civitai/app-assistant';
import {
  BUILD_CHECK_COMMAND_RE,
  buildCheckCommand,
  buildCheckOutcomeOf,
  buildCheckRefusal,
  type BuildCheckOutcome,
} from '@civitai/app-assistant/build-check';
import type { ToolSet } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openAppBuildCheck } from '../app-assistant/build-check';
import { AppAssistantTools } from '../app-assistant/provider';
import type { OpenTools } from '../core/interfaces';
import { chosenApp } from '../test-support/chosen-app';
import { completeListingCovers } from '../test-support/complete-listing';
import { FakeSandboxService } from '../test-support/fake-sandbox';

/**
 * App Assistant's pre-submit build check. The platform builds a submitted app with a strict install
 * from its committed lockfile (`npm ci --ignore-scripts`, pnpm/yarn frozen) and then its
 * buildCommand; an app whose package-lock.json had fallen out of sync with package.json reached
 * review and then failed that build. submit_for_review now runs the same install and build in a
 * clean copy of the app in its sandbox, and is refused, quoting the tool, while it would fail.
 *
 * The npm cases run the real command in a real shell with real npm, against a registry that does
 * not exist: each project's only dependency is a local `file:` package, so npm needs no registry
 * to decide whether the lockfile is in sync, and the test needs no network.
 */

const MARK = '@@build-0123456789abcdef@@';
const DEAD_REGISTRY = 'http://127.0.0.1:9/';

function haveNpm(): boolean {
  try {
    execFileSync('npm', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Runs the check's command in `root` with bash, as the sandbox's run_command would. */
function runCheck(root: string, app = 'my-app'): Promise<string> {
  return new Promise((resolve) =>
    execFile(
      'bash',
      ['-c', buildCheckCommand(app, MARK)],
      { cwd: root, env: { ...process.env, npm_config_registry: DEAD_REGISTRY }, timeout: 120_000 },
      (_err, stdout) => resolve(stdout)
    )
  );
}

const MANIFEST = { blockId: 'my-app', name: 'My app', version: '0.1.0' };
const BUILD = `node -e "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html','<!doctype html>')"`;
const PKG = {
  name: 'my-app',
  version: '0.1.0',
  private: true,
  scripts: { build: BUILD },
  dependencies: { 'local-dep': 'file:./local-dep' },
};
/** The package-lock.json `npm install` writes for PKG. */
const IN_SYNC_LOCK = {
  name: 'my-app',
  version: '0.1.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': { name: 'my-app', version: '0.1.0', dependencies: { 'local-dep': 'file:./local-dep' } },
    'local-dep': { version: '1.0.0' },
    'node_modules/local-dep': { resolved: 'local-dep', link: true },
  },
};
/** A real lockfile that no longer matches PKG: it predates the dependency. */
const OUT_OF_SYNC_LOCK = {
  name: 'my-app',
  version: '0.1.0',
  lockfileVersion: 3,
  requires: true,
  packages: { '': { name: 'my-app', version: '0.1.0' } },
};

describe('the build check command, run for real', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'build-check-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function write(files: Record<string, unknown>) {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(
        join(root, path),
        typeof body === 'string' ? body : JSON.stringify(body, null, 2)
      );
    }
  }
  const npmApp = (lock: unknown, extra: Record<string, unknown> = {}) =>
    write({
      'my-app/block.manifest.json': MANIFEST,
      'my-app/package.json': PKG,
      'my-app/package-lock.json': lock,
      'my-app/local-dep/package.json': { name: 'local-dep', version: '1.0.0' },
      ...extra,
    });

  it.runIf(haveNpm() || process.env.CI)(
    'an out-of-sync package-lock.json fails the install, quoting npm',
    async () => {
      npmApp(OUT_OF_SYNC_LOCK);
      const outcome = buildCheckOutcomeOf(await runCheck(root), MARK);
      expect(outcome).toMatchObject({
        kind: 'failed',
        step: 'install',
        command: 'npm ci --ignore-scripts --no-audit --no-fund',
      });
      const lines = (outcome as Extract<BuildCheckOutcome, { kind: 'failed' }>).lines;
      expect(lines).toContain('Missing: local-dep@1.0.0 from lock file');
      expect(
        lines.some((l) => l.startsWith('Clean install a project') || l.startsWith('Usage:'))
      ).toBe(false);
      const refusal = buildCheckRefusal(
        outcome as Extract<BuildCheckOutcome, { kind: 'failed' }>,
        'my-app',
        SUBMIT_FOR_REVIEW
      );
      expect(refusal).toContain('Missing: local-dep@1.0.0 from lock file');
      expect(refusal).toContain(
        'The lockfile does not match package.json. Run `cd my-app && npm install` so the lockfile is rewritten to match, and keep it.'
      );
      expect(refusal).toMatch(/call submit_for_review again\.$/);
    }
  );

  it.runIf(haveNpm() || process.env.CI)(
    'an in-sync app installs and builds in a copy, and the app is left as it was',
    async () => {
      npmApp(IN_SYNC_LOCK, {
        'my-app/block.manifest.json': {
          ...MANIFEST,
          buildCommand: 'npm run build',
          outputDir: 'dist',
        },
      });
      const output = await runCheck(root);
      expect(buildCheckOutcomeOf(output, MARK)).toEqual({ kind: 'passed', static: false });
      expect(existsSync(join(root, 'my-app/node_modules'))).toBe(false);
      expect(existsSync(join(root, 'my-app/dist'))).toBe(false);
    }
  );

  it.runIf(haveNpm() || process.env.CI)(
    'a build that writes no index.html fails at the output',
    async () => {
      npmApp(IN_SYNC_LOCK, {
        'my-app/package.json': { ...PKG, scripts: { build: 'node -e "1"' } },
      });
      const outcome = buildCheckOutcomeOf(await runCheck(root), MARK);
      expect(outcome).toMatchObject({ kind: 'failed', step: 'output', command: 'npm run build' });
    }
  );

  it.runIf(haveNpm() || process.env.CI)(
    'a failing build fails at the build, with its output',
    async () => {
      npmApp(IN_SYNC_LOCK, {
        'my-app/package.json': {
          ...PKG,
          scripts: {
            build: 'node -e "console.error(\'Rollup failed to resolve import x\');process.exit(1)"',
          },
        },
      });
      const outcome = buildCheckOutcomeOf(await runCheck(root), MARK);
      expect(outcome).toMatchObject({ kind: 'failed', step: 'build', command: 'npm run build' });
      expect((outcome as { lines: string[] }).lines.join('\n')).toContain(
        'Rollup failed to resolve import x'
      );
    }
  );

  it.runIf(haveNpm() || process.env.CI)(
    'the build sees the manifest without a stamped iframe.src; the app keeps it',
    async () => {
      const stamped = { ...MANIFEST, iframe: { src: 'https://my-app.civit.ai/', minHeight: 400 } };
      npmApp(IN_SYNC_LOCK, {
        'my-app/block.manifest.json': stamped,
        'my-app/package.json': {
          ...PKG,
          scripts: {
            build: `node -e "const m=require('./block.manifest.json');if(m.iframe.src)process.exit(3);require('fs').mkdirSync('dist');require('fs').writeFileSync('dist/index.html','x')"`,
          },
        },
      });
      expect(buildCheckOutcomeOf(await runCheck(root), MARK)).toEqual({
        kind: 'passed',
        static: false,
      });
      expect(JSON.parse(readFileSync(join(root, 'my-app/block.manifest.json'), 'utf8'))).toEqual(
        stamped
      );
    }
  );

  it('no package-lock.json fails before installing anything', async () => {
    write({ 'my-app/block.manifest.json': MANIFEST, 'my-app/package.json': PKG });
    expect(buildCheckOutcomeOf(await runCheck(root), MARK)).toMatchObject({
      kind: 'failed',
      step: 'lockfile',
      command: 'package-lock.json',
    });
  });

  it('a pnpm buildCommand needs pnpm-lock.yaml, whatever else is committed', async () => {
    write({
      'my-app/block.manifest.json': {
        ...MANIFEST,
        buildCommand: 'pnpm run build',
        outputDir: 'dist',
      },
      'my-app/package.json': PKG,
      'my-app/package-lock.json': IN_SYNC_LOCK,
    });
    expect(buildCheckOutcomeOf(await runCheck(root), MARK)).toMatchObject({
      kind: 'failed',
      step: 'lockfile',
      command: 'pnpm-lock.yaml',
    });
  });

  it('a pnpm app where neither pnpm nor corepack runs is skipped, not refused', async () => {
    write({
      'my-app/block.manifest.json': {
        ...MANIFEST,
        buildCommand: 'pnpm run build',
        outputDir: 'dist',
      },
      'my-app/package.json': PKG,
      'my-app/pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    });
    // A PATH with the tools the script needs and no pnpm or corepack.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    for (const tool of ['node', 'tar', 'find', 'mktemp', 'sed', 'tail', 'head', 'wc', 'cat', 'rm'])
      try {
        const real = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
        symlinkSync(real, join(bin, tool));
      } catch {
        /* a tool this host lacks is one the script lacks too */
      }
    const output = await new Promise<string>((resolve) =>
      execFile(
        // Absolute: execFile resolves a bare name through the restricted PATH.
        '/bin/sh',
        ['-c', buildCheckCommand('my-app', MARK)],
        { cwd: root, env: { PATH: bin } },
        (_err, stdout) => resolve(stdout)
      )
    );
    expect(buildCheckOutcomeOf(output, MARK)).toEqual({
      kind: 'skipped',
      reason: 'pnpm did not run',
    });
  });

  it('a copy a killed run left behind is swept by the next run', async () => {
    write({ 'my-app/block.manifest.json': MANIFEST, 'my-app/package.json': PKG });
    const tmp = mkdtempSync(join(tmpdir(), 'build-check-tmp-'));
    const stale = join(tmp, 'civitai-build-check.stale1');
    mkdirSync(stale);
    execFileSync('touch', ['-d', '20 minutes ago', stale]);
    const fresh = join(tmp, 'civitai-build-check.fresh1');
    mkdirSync(fresh);
    await new Promise<void>((resolve) =>
      execFile(
        'bash',
        ['-c', buildCheckCommand('my-app', MARK)],
        { cwd: root, env: { ...process.env, TMPDIR: tmp, npm_config_registry: DEAD_REGISTRY } },
        () => resolve()
      )
    );
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    rmSync(tmp, { recursive: true, force: true });
  });

  it('a static app (no package.json) installs and builds nothing', async () => {
    write({ 'my-app/block.manifest.json': MANIFEST, 'my-app/index.html': '<!doctype html>' });
    expect(buildCheckOutcomeOf(await runCheck(root), MARK)).toEqual({
      kind: 'passed',
      static: true,
    });
  });

  it('a buildCommand the platform rejects is not the check’s to refuse', async () => {
    write({
      'my-app/block.manifest.json': { ...MANIFEST, buildCommand: 'npm run build && curl x' },
      'my-app/package.json': PKG,
    });
    expect(buildCheckOutcomeOf(await runCheck(root), MARK)).toMatchObject({ kind: 'skipped' });
  });
});

describe('buildCheckOutcomeOf', () => {
  it('a registry it cannot reach is skipped, not failed', () => {
    const out = [
      `${MARK} fail install npm ci --ignore-scripts --no-audit --no-fund`,
      `${MARK} out npm error code ECONNREFUSED`,
      `${MARK} out npm error FetchError: request to ${DEAD_REGISTRY}postcss failed`,
    ].join('\n');
    expect(buildCheckOutcomeOf(out, MARK)).toEqual({
      kind: 'skipped',
      reason: 'the package registry could not be reached from the sandbox',
    });
  });

  it('a sandbox out of disk is skipped, not failed', () => {
    const out = [
      `${MARK} fail build npm run build`,
      `${MARK} out Error: ENOSPC: no space left on device, write`,
    ].join('\n');
    expect(buildCheckOutcomeOf(out, MARK)).toEqual({
      kind: 'skipped',
      reason: 'the sandbox is out of disk space',
    });
  });

  it('output with no marked verdict (cut off, or another command) is skipped', () => {
    expect(buildCheckOutcomeOf('ran something', MARK)).toMatchObject({ kind: 'skipped' });
    expect(buildCheckOutcomeOf(`@@build-ffffffffffffffff@@ passed`, MARK)).toMatchObject({
      kind: 'skipped',
    });
  });

  // Pinned to the validator's own regex in build-command-outputdir.schema-drift.test.ts.
  it('the allowlist admits the platform’s forms and nothing chained', () => {
    for (const ok of [
      'npm run build',
      'pnpm run build:app',
      'yarn run b_1',
      'vite build',
      'npx vite build',
    ])
      expect(BUILD_CHECK_COMMAND_RE.test(ok)).toBe(true);
    for (const bad of [
      'npm run build && x',
      'npm ci',
      'npx vite',
      'bun run build',
      'npm run build;x',
    ])
      expect(BUILD_CHECK_COMMAND_RE.test(bad)).toBe(false);
  });
});

const failed: BuildCheckOutcome = {
  kind: 'failed',
  step: 'install',
  command: 'npm ci --ignore-scripts --no-audit --no-fund',
  lines: [
    '`npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.',
    'Missing: @emnapi/core@2.0.0-beta.2 from lock file',
    'Missing: @emnapi/runtime@2.0.0-beta.2 from lock file',
  ],
};

/** The gate on its own: submit_for_review once report_ready passed, with a given build check. */
describe('submit_for_review and the build check', () => {
  const ctx = { conversationId: 'c-1', reply: 1 };
  const run = (command: string) => ({
    name: 'sandbox__run_command',
    input: { command },
    output: 'exit_code: 0\ntimed_out: false\n---\n',
    isError: false,
  });

  async function readyGate(buildCheck?: () => Promise<BuildCheckOutcome>) {
    let calls = 0;
    const core = createGateCore({
      openApp: () => 'my-app',
      ...(buildCheck
        ? {
            buildCheck: () => {
              calls++;
              return buildCheck();
            },
          }
        : {}),
    });
    // As the chat runs each call: asked of the gate, then its result told to it.
    const step = async (name: string, input: Record<string, unknown>, output: unknown) => {
      expect(core.beforeToolCall(name, input, ctx)).toEqual({ allow: true });
      core.onToolResult({ name, input, output, isError: false });
    };
    await step('create_app', {}, { app: 'my-app' });
    const items = { items: [{ label: 'Tips', done: true }] };
    await step('set_checklist', items, await core.tools.set_checklist.execute(items));
    await step('sandbox__preview_check', {}, 'render: ok');
    for (const r of [run('cd my-app && npm test'), run('cd my-app && npx tsc --noEmit')])
      await step(r.name, r.input, r.output);
    expect(core.beforeToolCall('report_ready', { data: 'civitai' }, ctx)).toEqual({ allow: true });
    const ready = await core.tools.report_ready.execute({ data: 'civitai' });
    expect(ready).toMatchObject({ ready: true });
    core.onToolResult({
      name: 'report_ready',
      input: { data: 'civitai' },
      output: ready,
      isError: false,
    });
    expect(core.beforeToolCall(SUBMIT_FOR_REVIEW, {}, ctx)).toEqual({ allow: true });
    return { core, calls: () => calls };
  }

  it('a failing build refuses the offer, quoting the tool and naming the fix', async () => {
    const { core } = await readyGate(async () => failed);
    await expect(core.tools[SUBMIT_FOR_REVIEW].execute({})).rejects.toThrow(
      /^Not ready yet\. Civitai builds this app with `npm ci --ignore-scripts --no-audit --no-fund`, which installs only from the lockfile, and it failed in a clean copy of the app:\n {2}`npm ci` can only install.*\n {2}Missing: @emnapi\/core@2\.0\.0-beta\.2 from lock file\n {2}Missing: @emnapi\/runtime@2\.0\.0-beta\.2 from lock file\nThe lockfile does not match package\.json\. Run `cd my-app && npm install` so the lockfile is rewritten to match, and keep it\. Then run the preview check, the tests and the typecheck again, and call submit_for_review again\.$/s
    );
  });

  it('a passing build offers the button with the usual note', async () => {
    const { core } = await readyGate(async () => ({ kind: 'passed', static: false }));
    const offer = (await core.tools[SUBMIT_FOR_REVIEW].execute({})) as {
      awaitsUser: boolean;
      note: string;
    };
    expect(offer.awaitsUser).toBe(true);
    expect(offer.note).toMatch(/^The user now sees/);
  });

  it('a check that could not run, or throws, offers the button and says so', async () => {
    for (const buildCheck of [
      async (): Promise<BuildCheckOutcome> => ({
        kind: 'skipped',
        reason: 'it did not finish within 180 s',
      }),
      async (): Promise<BuildCheckOutcome> => {
        throw new Error('sandbox went away');
      },
    ]) {
      const { core } = await readyGate(buildCheck);
      const offer = (await core.tools[SUBMIT_FOR_REVIEW].execute({})) as {
        awaitsUser: boolean;
        note: string;
      };
      expect(offer.awaitsUser).toBe(true);
      expect(offer.note).toMatch(
        /^The pre-submit build check could not run in this app's sandbox \(.+\)\. Tell the user/
      );
    }
  });

  it('is not run while anything else refuses the offer', async () => {
    let calls = 0;
    const core = createGateCore({
      openApp: () => 'my-app',
      buildCheck: async () => {
        calls++;
        return failed;
      },
    });
    core.beforeToolCall('create_app', {}, ctx);
    core.onToolResult({ name: 'create_app', input: {}, output: { app: 'my-app' }, isError: false });
    await expect(core.tools[SUBMIT_FOR_REVIEW].execute({})).rejects.toThrow(
      /call report_ready first/i
    );
    expect(calls).toBe(0);
  });
});

/**
 * The runner's own submit_for_review, over a fake sandbox whose `run_command` runs the build check
 * in a real shell over a real directory with real npm.
 */
describe('submit_for_review in the runner refuses an app whose lockfile is out of sync', () => {
  let fake: FakeSandboxService;
  let opened: OpenTools[];
  let root: string;
  let checkRuns: number;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'build-check-runner-'));
    checkRuns = 0;
    fake = new FakeSandboxService();
    await fake.start();
    opened = [];
    fake.tools.set('read_file', (args) => {
      if (args.path !== 'my-app/block.manifest.json') throw new Error('ENOENT: no such file');
      const content = JSON.stringify(MANIFEST);
      return JSON.stringify({ path: args.path, size: content.length, truncated: false, content });
    });
    // The build check (`@@build-…@@` marked) runs for real; the checks and anything else exit 0.
    fake.tools.set('run_command', (args) => {
      const command = String(args.command);
      if (!/@@build-[0-9a-f]+@@/.test(command)) return `exit_code: 0\ntimed_out: false\n---\n`;
      checkRuns++;
      return new Promise<string>((resolve) =>
        execFile(
          'bash',
          ['-c', command],
          { cwd: root, env: { ...process.env, npm_config_registry: DEAD_REGISTRY } },
          (err, stdout) => {
            const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
            resolve(`exit_code: ${code}\ntimed_out: false\n---\n${stdout}`);
          }
        )
      );
    });
  });

  afterEach(async () => {
    await Promise.all(opened.map((tools) => tools.close()));
    await fake.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

  async function open() {
    fake.add('my-app');
    const tools = await new AppAssistantTools({
      // A complete store listing: the gate refuses a submit without a listing read.
      covers: completeListingCovers(),
      sandboxUrl: fake.url,
      // TEST-ONLY stand-in for a minted token: never a real credential.
      tokens: () => async (purpose) => `test-token-${purpose}`,
      log: quiet,
      wakePollMs: 5,
      wakeTimeoutMs: 5_000,
    }).open({
      userId: 'u-1',
      runId: 'run-1',
      conversationId: 'conv-1',
      page: { app: 'my-app' },
      history: chosenApp('my-app'),
      signal: new AbortController().signal,
    });
    opened.push(tools);
    return tools.tools;
  }

  let callId = 0;
  function call(tools: ToolSet, name: string, input: Record<string, unknown> = {}) {
    const tool = tools[name];
    if (!tool?.execute) throw new Error(`no tool ${name}`);
    return Promise.resolve(
      tool.execute(input as never, { toolCallId: `t-${++callId}`, messages: [] } as never)
    ) as Promise<Record<string, unknown>>;
  }

  it.runIf(haveNpm() || process.env.CI)('refuses, quoting npm, and offers no button', async () => {
    for (const [path, body] of Object.entries({
      'my-app/block.manifest.json': MANIFEST,
      'my-app/package.json': PKG,
      'my-app/package-lock.json': OUT_OF_SYNC_LOCK,
      'my-app/local-dep/package.json': { name: 'local-dep', version: '1.0.0' },
    })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), JSON.stringify(body));
    }
    const tools = await open();
    await call(tools, 'set_checklist', { items: [{ label: 'Tips', done: true }] });
    await call(tools, 'sandbox__preview_check');
    await call(tools, 'sandbox__run_command', { command: 'cd my-app && npm test' });
    await call(tools, 'sandbox__run_command', { command: 'cd my-app && npx tsc --noEmit' });
    expect(await call(tools, 'report_ready', { data: 'civitai' })).toMatchObject({ ready: true });

    const submitted = await call(tools, 'submit_for_review');
    expect(submitted).not.toHaveProperty('awaitsUser');
    expect(submitted).toMatchObject({
      error: expect.stringContaining('Missing: local-dep@1.0.0 from lock file'),
    });
    expect(String(submitted.error)).toContain('Run `cd my-app && npm install`');
    expect(checkRuns).toBe(1);
  });
});

describe('openAppBuildCheck', () => {
  const sandbox = (text: string, isError = false) => ({
    active: { name: 'sb-1', app: 'my-app', state: 'running' as const },
    call: async () => ({ text, isError }),
  });

  it('a sandbox timeout, an error result or a throw is skipped', async () => {
    expect(
      await openAppBuildCheck(sandbox('exit_code: 137\ntimed_out: true\n---\n'))
    ).toMatchObject({ kind: 'skipped' });
    expect(await openAppBuildCheck(sandbox('boom', true))).toMatchObject({ kind: 'skipped' });
    expect(
      await openAppBuildCheck({
        active: { name: 'sb-1', app: 'my-app', state: 'running' },
        call: async () => {
          throw new Error('gone');
        },
      })
    ).toMatchObject({ kind: 'skipped' });
  });

  it('no app open is skipped without a call', async () => {
    let called = false;
    expect(
      await openAppBuildCheck({
        active: null,
        call: async () => {
          called = true;
          return { text: '', isError: false };
        },
      })
    ).toMatchObject({ kind: 'skipped' });
    expect(called).toBe(false);
  });
});
