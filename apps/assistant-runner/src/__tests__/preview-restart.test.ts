import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app';
import {
  CivitaiDevTunnels,
  DevTunnelError,
  type DevTunnels,
  type DevTunnelStartInput,
  type PreviewOpenAnswer,
  type PreviewOpenInput,
} from '../app-assistant/dev-tunnel';
import {
  PreviewRestarter,
  TUNNEL_START_BUDGET_MS,
  restartGrantConversation,
  RESTART_LIMIT,
  RESTART_MESSAGES,
  type PreviewRestarts,
  type RestartOutcome,
} from '../app-assistant/preview-restart';
import { devServerWarmUp } from '../app-assistant/preview';
import { AppSandbox } from '../app-assistant/sandbox';
import { MintRefusedError } from '../minter';
import type { RunService } from '../core/service';
import { FAKE_TUNNEL_PUBLIC_KEY, FakeSandboxService } from '../test-support/fake-sandbox';
import { signGrant, signViewer, testKeys } from '../test-support/keys';
import { createTokenVerifier, viewerAuthenticator } from '../tokens';

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** The tunnel's id civitai answers with: distinct from every other string here, so a leak shows. */
const SESSION = 'bki_TEST_ONLY_restart_4c1d8e';
const HOST = 'dev-fedcba9876543210.civit.ai';
const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestOnlyRestartHostKey';
const APP = 'my-shop';
const MANIFEST_BLOCK = 'my-shop-block';
const PREVIEW_ID = 'd'.repeat(32);

/** civitai's dev-tunnel endpoints, recording what they were asked. */
class FakeTunnels implements DevTunnels {
  readonly started: DevTunnelStartInput[] = [];
  readonly kept: ({ host: string } | { blockId: string })[] = [];
  readonly stopped: string[] = [];
  readonly opens: PreviewOpenInput[] = [];
  readonly blockStops: string[] = [];
  /** What `preview/open` answers: `tunnel` (direct preview off) unless set. */
  openAnswers: PreviewOpenAnswer[] = [];
  startError: unknown = null;
  /** Holds every start until released, so two restarts can overlap. */
  gate: Promise<void> | null = null;

  async start(input: DevTunnelStartInput) {
    this.started.push(input);
    if (this.gate) await this.gate;
    if (this.startError) throw this.startError;
    return { sessionId: SESSION, host: HOST, sshHostPublicKey: HOST_KEY };
  }

  async open(input: PreviewOpenInput): Promise<PreviewOpenAnswer> {
    this.opens.push(input);
    return this.openAnswers[this.opens.length - 1] ?? { mode: 'tunnel' };
  }

  async keepalive(target: { host: string } | { blockId: string }) {
    this.kept.push(target);
  }

  async stop(sessionId: string) {
    this.stopped.push(sessionId);
  }

  async stopBlock(blockId: string) {
    this.blockStops.push(blockId);
    return true;
  }
}

let fake: FakeSandboxService;
let tunnels: FakeTunnels;
let grantsSeen: string[];
let tokenError: unknown;

beforeEach(async () => {
  fake = new FakeSandboxService();
  await fake.start();
  tunnels = new FakeTunnels();
  grantsSeen = [];
  tokenError = null;
  // The dev server runs in `web/`, whose manifest names another block id than the app's key.
  fake.tools.set('dev_server_status', () =>
    JSON.stringify({ running: true, pid: 41, command: 'cd web && npm run dev' })
  );
  fake.tools.set('read_file', (args) =>
    args.path === 'web/block.manifest.json'
      ? JSON.stringify({
          path: args.path,
          content: JSON.stringify({ blockId: MANIFEST_BLOCK, scopes: ['models:read'] }),
        })
      : 'no such file'
  );
});

afterEach(async () => {
  await fake.stop();
});

function restarter(
  options: { waitMs?: number; now?: () => number; devServerWaitMs?: number } = {}
) {
  return new PreviewRestarter({
    sandboxUrl: fake.url,
    forGrant: (grant) => {
      grantsSeen.push(grant);
      return {
        tokens: async (purpose) => {
          if (tokenError) throw tokenError;
          return `test-token-${purpose}`;
        },
        tunnels,
      };
    },
    log: quiet,
    pollMs: 5,
    ...options,
  });
}

/** The warm-up's script, up to the numbers it is run with (it holds no single quote of its own). */
const WARM_UP_SCRIPT = devServerWarmUp().slice(0, devServerWarmUp().lastIndexOf("'") + 1);

const tunnelCalls = () => fake.calls.filter((c) => c.tool.startsWith('tunnel_')).map((c) => c.tool);

describe('PreviewRestarter', () => {
  describe('a grant too close to running out opens no tunnel', () => {
    it('with less left, it asks civitai nothing and answers `unavailable`, which a fresh click fixes', async () => {
      fake.add(APP);
      const outcome = await restarter().restart(
        'u-1',
        APP,
        'test-preview-grant',
        new Date(Date.now() + 280_000)
      );
      expect(outcome).toEqual({
        ok: false,
        error: 'unavailable',
        message: RESTART_MESSAGES.unavailable,
      });
      expect(tunnels.started).toEqual([]);
      // The sandbox made its single-use key; it was never sent, and nothing dialed.
      expect(tunnelCalls()).toEqual(['tunnel_key']);
    });

    it('with the budget left, it opens the preview (the control)', async () => {
      fake.add(APP);
      const outcome = await restarter().restart(
        'u-1',
        APP,
        'test-preview-grant',
        new Date(Date.now() + 300_000)
      );
      expect(outcome).toMatchObject({ ok: true, blockId: MANIFEST_BLOCK, host: HOST });
      expect(tunnels.started).toHaveLength(1);
    });
  });

  it('opens the running app’s preview for its manifest’s block, and answers only the block and host', async () => {
    fake.add(APP);
    const outcome = await restarter().restart('u-1', APP, 'test-preview-grant');

    expect(outcome).toEqual({ ok: true, blockId: MANIFEST_BLOCK, host: HOST });
    expect(JSON.stringify(outcome)).not.toContain(SESSION);
    // Control: civitai did hand the runner that id, for the block and scopes the manifest names.
    expect(tunnels.started).toEqual([
      {
        blockId: MANIFEST_BLOCK,
        sshPublicKey: FAKE_TUNNEL_PUBLIC_KEY,
        declaredScopes: ['models:read'],
      },
    ]);
    expect(tunnelCalls()).toEqual(['tunnel_key', 'tunnel_connect']);
    expect(fake.calls.find((c) => c.tool === 'tunnel_connect')!.args).toEqual({
      host: HOST,
      ssh_host_public_key: HOST_KEY,
    });
    // With the request's own grant, and nothing kept alive or closed: no run is live.
    expect(grantsSeen).toEqual(['test-preview-grant']);
    expect(tunnels.kept).toEqual([]);
    expect(tunnels.stopped).toEqual([]);
    // Its dev server already runs: nothing starts a second one.
    expect(fake.callsTo('dev_server_start')).toBe(0);
    expect(fake.callsTo('dev_server_restart')).toBe(0);
  });

  describe('direct preview (civitai serves it with no tunnel)', () => {
    it('opens it through preview/open, takes no tunnel step, and answers its block with no host', async () => {
      fake.add(APP).previewId = PREVIEW_ID;
      tunnels.openAnswers = [{ mode: 'direct', sessionId: SESSION }];
      const outcome = await restarter().restart('u-1', APP, 'test-preview-grant');
      // No host: the session host is the preview's credential; the page fetches its frame by block.
      expect(outcome).toEqual({ ok: true, blockId: MANIFEST_BLOCK });
      expect(JSON.stringify(outcome)).not.toContain(SESSION);
      expect(tunnels.opens).toEqual([
        { blockId: MANIFEST_BLOCK, previewId: PREVIEW_ID, declaredScopes: ['models:read'] },
      ]);
      expect(tunnelCalls()).toEqual([]);
      expect(tunnels.started).toEqual([]);
      // No run is live: nothing kept alive.
      expect(tunnels.kept).toEqual([]);
      // The manifest declares scopes: the app's direct session was ended first, so the open wrote
      // one with them (never a reused session with older ones).
      expect(tunnels.blockStops).toEqual([MANIFEST_BLOCK]);
    });

    // The restart's grant leaves a fixed time for its tunnel start (`tunnelStartBy`): retrying a
    // civitai that keeps answering `unavailable` must not use up what the tunnel fallback needs.
    it('a preview/open that keeps answering unavailable is asked once, and the tunnel still opens', async () => {
      fake.add(APP).previewId = PREVIEW_ID;
      const opens: string[] = [];
      const civitai = new CivitaiDevTunnels({
        civitaiUrl: 'https://civitai.example',
        secret: 'test-only-runner-secret',
        log: quiet,
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith('/preview/open')) {
            opens.push(url);
            return Response.json({ error: 'busy', code: 'unavailable' }, { status: 503 });
          }
          if (url.endsWith('/start'))
            return Response.json({ sessionId: SESSION, host: HOST, sshHostPublicKey: HOST_KEY });
          return Response.json({ stopped: false });
        },
      });
      const restarts = new PreviewRestarter({
        sandboxUrl: fake.url,
        forGrant: (grant) => ({
          tokens: async (purpose) => `test-token-${purpose}`,
          tunnels: civitai.forRun(async () => grant),
        }),
        log: quiet,
        pollMs: 5,
      });
      // About 2 s of headroom before the tunnel start's deadline: less than the open's retries.
      const outcome = await restarts.restart(
        'u-1',
        APP,
        'test-preview-grant',
        new Date(Date.now() + TUNNEL_START_BUDGET_MS + 2_000)
      );
      expect(opens).toHaveLength(1);
      expect(outcome).toEqual({ ok: true, blockId: MANIFEST_BLOCK, host: HOST });
      expect(tunnelCalls()).toEqual(['tunnel_key', 'tunnel_connect']);
    });

    it('an id whose session ended is rotated once; a second `fresh` answers unavailable', async () => {
      fake.add(APP).previewId = PREVIEW_ID;
      tunnels.openAnswers = [
        { mode: 'direct', fresh: true },
        { mode: 'direct', fresh: true },
      ];
      const outcome = await restarter().restart('u-1', APP, 'test-preview-grant');
      expect(outcome).toEqual({
        ok: false,
        error: 'unavailable',
        message: RESTART_MESSAGES.unavailable,
      });
      expect(fake.rotations).toHaveLength(1);
      expect(tunnels.opens.map((o) => o.previewId)).toEqual([
        PREVIEW_ID,
        fake.rotations[0]!.previewId,
      ]);
      expect(tunnelCalls()).toEqual([]);
    });
  });

  it('never wakes a paused app, which would pause the one that runs', async () => {
    fake.add(APP, 'suspended');
    const outcome = await restarter().restart('u-1', APP, 'g');
    expect(outcome).toEqual({
      ok: false,
      error: 'not-running',
      message: 'Your app is not running. Start it, then restart the preview.',
    });
    expect(fake.sandboxes[0]!.state).toBe('suspended');
    expect(fake.requests.some((r) => r.method === 'POST')).toBe(false);
    expect(tunnels.started).toEqual([]);
  });

  it('waits for an app the page just started, then opens its preview', async () => {
    fake.add(APP, 'starting');
    fake.startsAfter = 2;
    const outcome = await restarter().restart('u-1', APP, 'g');
    expect(outcome).toEqual({ ok: true, blockId: MANIFEST_BLOCK, host: HOST });
    // Looked at, never opened: the page's start did that.
    expect(fake.requests.some((r) => r.method === 'POST' && r.path === '/v1/sandboxes')).toBe(
      false
    );
  });

  it('gives up on an app that does not run in time', async () => {
    fake.add(APP, 'starting');
    fake.startsAfter = 1_000;
    const outcome = await restarter({ waitMs: 30 }).restart('u-1', APP, 'g');
    expect(outcome).toMatchObject({ ok: false, error: 'not-running' });
    expect(tunnels.started).toEqual([]);
  });

  describe('when the dev server is not running (as after every resume)', () => {
    /** The exact command the assistant is told to start it with, in the project's directory. */
    const devCommand = (dir: string) =>
      `cd ${dir} && CIVITAI_DEV_TUNNEL_HMR=1 npm run dev -- --host 0.0.0.0 --port 5173`;
    const runResult = (exitCode: number, output = '') =>
      `exit_code: ${exitCode}\ntimed_out: false\nduration_ms: 3\noutput_bytes: ${output.length}\n---\n${output}`;

    /** The sandbox as a resumed one answers: a fresh sandbox-mcp that remembers no dev server. */
    function resumed(
      options: {
        /** The top-level projects (directories with a block.manifest.json). */
        projects?: string[];
        /** What dev_server_start answers; by default it starts and runs. */
        start?: (args: Record<string, unknown>) => string;
        /** Port probes that find nothing listening before one does (Infinity: never). */
        quietProbes?: number;
        /**
         * The project's dependencies: `installed` (by default), `none` (no `node_modules`), or
         * `partial` (a `node_modules` an install killed at its bound left, with no
         * `.package-lock.json`).
         */
        deps?: 'installed' | 'none' | 'partial';
        /** What the is-it-installed check answers instead of the file's state (a tool error, say). */
        installedCheck?: () => string;
        /** What the is-another-install-running check answers; by default `idle`. */
        installRunning?: () => string;
        /** What its `npm install` answers; by default it exits 0 and installs. */
        install?: (args: Record<string, unknown>) => string;
        /** What the dev server's warm-up answers; by default it exits 0. */
        warmUp?: () => string;
      } = {}
    ) {
      const state = {
        running: false,
        command: null as string | null,
        probes: 0,
        lastExit: null as unknown,
        deps: options.deps ?? 'installed',
      };
      const status = () =>
        JSON.stringify({
          running: state.running,
          pid: state.running ? 77 : null,
          command: state.command,
          lastExit: state.lastExit,
        });
      fake.tools.set('dev_server_status', status);
      fake.tools.set(
        'dev_server_start',
        options.start ??
          ((args) => {
            if (state.running) throw new Error('a dev server is already running (pid 77)');
            state.running = true;
            state.command = String(args.command);
            return status();
          })
      );
      fake.tools.set('run_command', (args) => {
        const command = String(args.command);
        if (command.includes('block.manifest.json'))
          return runResult(0, (options.projects ?? ['web']).map((p) => `${p}\n`).join(''));
        // As a shell answers it: a killed install's `node_modules` is a directory all the same.
        if (command.startsWith('test -d '))
          return runResult(command === 'test -d web/node_modules' && state.deps !== 'none' ? 0 : 1);
        if (command.startsWith('test -f ')) {
          if (options.installedCheck) return options.installedCheck();
          return runResult(
            command === 'test -f web/node_modules/.package-lock.json' && state.deps === 'installed'
              ? 0
              : 1
          );
        }
        if (command.includes('/cmdline')) return options.installRunning?.() ?? runResult(0, 'idle');
        if (command.startsWith(WARM_UP_SCRIPT)) {
          warmUps.push(command.slice(WARM_UP_SCRIPT.length).trim().split(' ').map(Number));
          return options.warmUp?.() ?? runResult(0, '/ 200, 12 modules');
        }
        if (command.includes('npm install')) {
          if (options.install) return options.install(args);
          state.deps = 'installed';
          return runResult(0, 'added 42 packages');
        }
        state.probes++;
        return state.probes > (options.quietProbes ?? 0) ? runResult(0) : runResult(3);
      });
      return state;
    }
    /** Each warm-up's numbers, as `devServerWarmUp` puts them: port, budget, listen, cap, concurrency. */
    let warmUps: number[][] = [];
    beforeEach(() => {
      warmUps = [];
    });
    const starts = () => fake.calls.filter((c) => c.tool === 'dev_server_start').map((c) => c.args);
    /** Every sandbox call, as `tool` or `run_command: <command>`, in order. */
    const steps = () =>
      fake.calls.map((c) =>
        c.tool === 'run_command' ? `run_command: ${String(c.args.command)}` : c.tool
      );

    const INSTALL = 'run_command: cd web && npm install --no-audit --no-fund';
    const INSTALLED_CHECK = 'run_command: test -f web/node_modules/.package-lock.json';
    const installs = () => steps().filter((step) => step.includes('npm install'));
    const INSTALL_FAILED =
      'Your app’s dependencies could not be installed, so its dev server could not start. Ask the assistant to look at it, and the preview opens by itself.';
    const INSTALLING =
      'Your app is still installing its dependencies. Try again in a minute, and the preview opens by itself.';

    describe('a project whose dependencies are not installed (woken from hibernation, remixed)', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      it('installs them before it starts the dev server, then opens the preview', async () => {
        const call = vi.spyOn(AppSandbox.prototype, 'call');
        fake.add(APP);
        resumed({ deps: 'none' });
        const outcome = await restarter().restart('u-1', APP, 'g');

        expect(outcome).toEqual({ ok: true, blockId: MANIFEST_BLOCK, host: HOST });
        const order = steps();
        const install = order.indexOf(INSTALL);
        expect(install).toBeGreaterThan(-1);
        expect(order.indexOf(INSTALLED_CHECK)).toBeLessThan(install);
        expect(install).toBeLessThan(order.indexOf('dev_server_start'));
        // Bounded in the sandbox as the SDK upgrade's install is (90 s), and waited for 10 s more.
        const installCall = call.mock.calls.find((args) =>
          String(args[1]?.command).includes('npm install')
        );
        expect(installCall?.[1]).toEqual({
          command: 'cd web && npm install --no-audit --no-fund',
          timeout_ms: 90_000,
        });
        expect(installCall?.[3]).toEqual({ timeoutMs: 100_000 });
        expect(starts()).toEqual([{ command: devCommand('web') }]);
      });

      it('installs into a node_modules a killed install left (no .package-lock.json)', async () => {
        fake.add(APP);
        resumed({ deps: 'partial' });
        expect(await restarter().restart('u-1', APP, 'g')).toMatchObject({ ok: true });
        expect(installs()).toEqual([INSTALL]);
        expect(starts()).toEqual([{ command: devCommand('web') }]);
      });

      it('installs nothing in a project whose dependencies are installed', async () => {
        fake.add(APP);
        resumed({ deps: 'installed' });
        expect(await restarter().restart('u-1', APP, 'g')).toMatchObject({ ok: true });
        expect(steps()).toContain(INSTALLED_CHECK);
        expect(installs()).toEqual([]);
        expect(starts()).toEqual([{ command: devCommand('web') }]);
      });

      it('installs when the is-it-installed check fails: an install is safe, a skipped one is exit 127', async () => {
        fake.add(APP);
        resumed({
          deps: 'installed',
          installedCheck: () => {
            throw new Error('no answer');
          },
        });
        expect(await restarter().restart('u-1', APP, 'g')).toMatchObject({ ok: true });
        expect(installs()).toEqual([INSTALL]);
      });

      it.each([
        ['exits non-zero', () => runResult(1, 'npm ERR! code E404')],
        [
          'does not answer',
          () => {
            throw new Error('the install did not answer');
          },
        ],
      ])(
        'says the dependencies could not be installed, and starts nothing, when the install %s',
        async (_, install) => {
          fake.add(APP);
          resumed({ deps: 'none', install });
          expect(await restarter().restart('u-1', APP, 'g')).toEqual({
            ok: false,
            error: 'not-running',
            message: INSTALL_FAILED,
          });
          expect(installs()).toEqual([INSTALL]);
          expect(starts()).toEqual([]);
          expect(tunnels.started).toEqual([]);
        }
      );

      it.each([
        ['another install runs (the assistant’s own)', () => runResult(0, 'installing')],
        [
          'the sandbox will not say whether one runs',
          () => {
            throw new Error('no answer');
          },
        ],
        ['the check answers something else', () => runResult(1, '')],
      ])(
        'installs and starts nothing when %s, and says to try again',
        async (_, installRunning) => {
          fake.add(APP);
          resumed({ deps: 'none', installRunning });
          expect(await restarter().restart('u-1', APP, 'g')).toEqual({
            ok: false,
            error: 'not-running',
            message: INSTALLING,
          });
          expect(steps().some((step) => step.includes('/cmdline'))).toBe(true);
          expect(installs()).toEqual([]);
          expect(starts()).toEqual([]);
          expect(tunnels.started).toEqual([]);
        }
      );

      it('installs when the check says no other install runs (the control)', async () => {
        fake.add(APP);
        resumed({ deps: 'none', installRunning: () => runResult(0, 'idle\n') });
        expect(await restarter().restart('u-1', APP, 'g')).toMatchObject({ ok: true });
        expect(installs()).toEqual([INSTALL]);
      });
    });

    it('starts the dev server itself, then opens the preview, with no run', async () => {
      fake.add(APP);
      resumed();
      const outcome = await restarter().restart('u-1', APP, 'g');

      expect(outcome).toEqual({ ok: true, blockId: MANIFEST_BLOCK, host: HOST });
      // Started once, in the project that holds the manifest, with the assistant's own command.
      expect(starts()).toEqual([{ command: devCommand('web') }]);
      expect(tunnelCalls()).toEqual(['tunnel_key', 'tunnel_connect']);
      // Started before the tunnel was asked for.
      const order = fake.calls.map((c) => c.tool);
      expect(order.indexOf('dev_server_start')).toBeLessThan(order.indexOf('tunnel_key'));
    });

    describe('Start on a paused app: the dev server it started is warmed before the preview opens', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });
      const WARMED = (step: string) => step.startsWith(`run_command: ${WARM_UP_SCRIPT}`);

      it('loads its page and module graph once, after it listens and before the tunnel is asked for', async () => {
        const call = vi.spyOn(AppSandbox.prototype, 'call');
        fake.add(APP);
        const state = resumed({ quietProbes: 1 });
        expect(await restarter().restart('u-1', APP, 'g')).toEqual({
          ok: true,
          blockId: MANIFEST_BLOCK,
          host: HOST,
        });
        const order = steps();
        const warm = order.findIndex(WARMED);
        expect(warm, 'the resumed dev server was never warmed').toBeGreaterThan(-1);
        expect(order.filter(WARMED)).toHaveLength(1);
        // After the start and the port probe that found it listening; before the tunnel's key.
        expect(state.probes).toBe(2);
        expect(order.indexOf('dev_server_start')).toBeLessThan(warm);
        const probes = order.flatMap((step, i) => (step.includes('net.connect') ? [i] : []));
        expect(probes).toHaveLength(2);
        expect(probes[1]).toBeLessThan(warm);
        expect(warm).toBeLessThan(order.indexOf('tunnel_key'));
        // The new-app warm-up's own numbers: port 5173, 45 s, 20 s for the port, 400 modules, 6 at once.
        expect(warmUps).toEqual([[5173, 45_000, 20_000, 400, 6]]);
        const warmCall = call.mock.calls.find((args) =>
          String(args[1]?.command).startsWith(WARM_UP_SCRIPT)
        );
        expect(warmCall?.[1]).toMatchObject({ timeout_ms: 47_000 });
        expect(warmCall?.[3]).toEqual({ timeoutMs: 57_000 });
      });

      it('warms nothing when the dev server already runs (the control: nothing was started cold)', async () => {
        fake.add(APP);
        const state = resumed();
        state.running = true;
        state.command = devCommand('web');
        expect(await restarter().restart('u-1', APP, 'g')).toMatchObject({ ok: true });
        expect(starts()).toEqual([]);
        expect(warmUps).toEqual([]);
      });

      it.each([
        ['exits 4 (out of time)', () => runResult(4, 'out of time, 3 modules')],
        ['answers with no exit code', () => 'killed'],
        [
          'fails as a tool error',
          () => {
            throw new Error('the warm-up failed');
          },
        ],
      ])('still opens the preview when the warm-up %s', async (_, warmUp) => {
        fake.add(APP);
        resumed({ warmUp });
        expect(await restarter().restart('u-1', APP, 'g')).toEqual({
          ok: true,
          blockId: MANIFEST_BLOCK,
          host: HOST,
        });
        expect(warmUps).toHaveLength(1);
        expect(tunnels.started).toHaveLength(1);
      });

      it('takes only the time the grant leaves before its tunnel start', async () => {
        fake.add(APP);
        resumed();
        // 30 s left before the start's deadline: the warm-up and its answer must end inside it.
        expect(
          await restarter().restart(
            'u-1',
            APP,
            'g',
            new Date(Date.now() + TUNNEL_START_BUDGET_MS + 30_000)
          )
        ).toMatchObject({ ok: true });
        expect(warmUps).toHaveLength(1);
        const budget = warmUps[0]![1]!;
        // Its own bound, plus 2 s to exit and 10 s for the answer, fits in the 30 s.
        expect(budget).toBeGreaterThan(10_000);
        expect(budget).toBeLessThanOrEqual(18_000);
        expect(tunnels.started).toHaveLength(1);
      });

      it('ends within 60 s of the request, so its one answer stays inside the edge proxy’s ~100 s', async () => {
        fake.add(APP);
        resumed();
        // The request arrived 30 s ago (a slow start, say): 60 - 30 - 12 s for the answer leaves 18 s.
        const arrivedAgo = (ms: number) => () => Date.now() - ms;
        expect(await restarter({ now: arrivedAgo(30_000) }).restart('u-1', APP, 'g')).toMatchObject(
          { ok: true }
        );
        expect(warmUps).toHaveLength(1);
        expect(warmUps[0]![1]).toBeGreaterThan(10_000);
        expect(warmUps[0]![1]).toBeLessThanOrEqual(18_000);
        expect(tunnels.started).toHaveLength(1);
      });

      it('warms nothing when the request has already used its warm-up time, and still opens', async () => {
        fake.add(APP);
        resumed();
        expect(
          await restarter({ now: () => Date.now() - 50_000 }).restart('u-1', APP, 'g')
        ).toMatchObject({ ok: true });
        expect(warmUps).toEqual([]);
        expect(tunnels.started).toHaveLength(1);
      });

      it('warms nothing when the grant leaves too little before its tunnel start, and still opens', async () => {
        fake.add(APP);
        resumed();
        // 5 s left: less than the warm-up's answer alone may take.
        expect(
          await restarter().restart(
            'u-1',
            APP,
            'g',
            new Date(Date.now() + TUNNEL_START_BUDGET_MS + 5_000)
          )
        ).toMatchObject({ ok: true });
        expect(warmUps).toEqual([]);
        expect(tunnels.started).toHaveLength(1);
      });
    });

    it('starts it in the app key’s own project when that holds the manifest', async () => {
      fake.add(APP);
      resumed({ projects: ['other', APP] });
      fake.tools.set('read_file', (args) =>
        args.path === `${APP}/block.manifest.json`
          ? JSON.stringify({ path: args.path, content: JSON.stringify({ blockId: APP }) })
          : 'no such file'
      );
      expect(await restarter().restart('u-1', APP, 'g')).toEqual({
        ok: true,
        blockId: APP,
        host: HOST,
      });
      expect(starts()).toEqual([{ command: devCommand(APP) }]);
    });

    it('starts it in the directory the sandbox last ran it in, when it remembers one', async () => {
      fake.add(APP);
      const state = resumed({ projects: ['other', 'web'] });
      state.command = 'cd web && npm run dev';
      state.lastExit = { code: 1, signal: null, at: '2026-10-25T03:29:00.000Z' };
      expect(await restarter().restart('u-1', APP, 'g')).toMatchObject({ ok: true });
      expect(starts()).toEqual([{ command: devCommand('web') }]);
    });

    it('passes over a remembered directory that is no longer a project', async () => {
      fake.add(APP);
      const state = resumed({ projects: ['web'] });
      state.command = 'cd gone && npm run dev';
      expect(await restarter().restart('u-1', APP, 'g')).toMatchObject({ ok: true });
      expect(starts()).toEqual([{ command: devCommand('web') }]);
    });

    it('never puts a project name that is not a plain name into the command', async () => {
      fake.add(APP);
      resumed({ projects: ['$(touch x)'] });
      expect(await restarter().restart('u-1', APP, 'g')).toEqual({
        ok: false,
        error: 'not-running',
        message:
          'Your app’s dev server is not running, and the preview could not tell which project to start. Ask the assistant to start it, and the preview opens by itself.',
      });
      expect(starts()).toEqual([]);
    });

    it('says the app would not start it when the sandbox refuses and nothing runs', async () => {
      fake.add(APP);
      resumed({
        start: () => {
          throw new Error('spawn failed');
        },
      });
      expect(await restarter().restart('u-1', APP, 'g')).toEqual({
        ok: false,
        error: 'not-running',
        message:
          'Your app’s dev server is not running, and your app would not start it. Ask the assistant to start it, and the preview opens by itself.',
      });
      expect(starts()).toHaveLength(1);
      expect(tunnels.started).toEqual([]);
    });

    it('stops waiting, and says so, when the dev server exits before it listens', async () => {
      fake.add(APP);
      const state = resumed({ quietProbes: Infinity });
      // It crashes after its start answered running (vite failing to load its config, say).
      fake.tools.set('run_command', (args) => {
        if (String(args.command).includes('block.manifest.json')) return runResult(0, 'web\n');
        // Its node_modules is there: nothing is installed.
        if (String(args.command).startsWith('test -f ')) return runResult(0);
        state.probes++;
        state.running = false;
        state.lastExit = { code: 2, signal: null, at: '2026-10-25T03:29:00.000Z' };
        return runResult(3);
      });
      expect(await restarter({ devServerWaitMs: 60_000 }).restart('u-1', APP, 'g')).toEqual({
        ok: false,
        error: 'not-running',
        message:
          'Your app’s dev server stopped as soon as it started (exit code 2). Ask the assistant to fix and start it, and the preview opens by itself.',
      });
      // Not waited out: one probe, then the look that found it stopped.
      expect(state.probes).toBe(1);
      expect(tunnels.started).toEqual([]);
    });

    it('waits, bounded, for the dev server it started to listen before opening the tunnel', async () => {
      fake.add(APP);
      const state = resumed({ quietProbes: 2 });
      expect(await restarter().restart('u-1', APP, 'g')).toMatchObject({ ok: true });
      expect(state.probes).toBe(3);
      expect(tunnels.started).toHaveLength(1);
    });

    it('gives up when the dev server never listens, and asks civitai for nothing', async () => {
      fake.add(APP);
      resumed({ quietProbes: Infinity });
      const outcome = await restarter({ devServerWaitMs: 40 }).restart('u-1', APP, 'g');
      expect(outcome).toEqual({
        ok: false,
        error: 'not-running',
        message:
          'Your app’s dev server was started but did not answer in time. Ask the assistant to look at it, and the preview opens by itself.',
      });
      expect(tunnelCalls()).toEqual([]);
      expect(tunnels.started).toEqual([]);
    });

    it('says what failed when the dev server stops right after it starts', async () => {
      fake.add(APP);
      resumed({
        start: (args) =>
          JSON.stringify({
            running: false,
            pid: null,
            command: args.command,
            lastExit: { code: 1, signal: null, at: '2026-10-25T03:29:00.000Z' },
          }),
      });
      expect(await restarter().restart('u-1', APP, 'g')).toEqual({
        ok: false,
        error: 'not-running',
        message:
          'Your app’s dev server stopped as soon as it started (exit code 1). Ask the assistant to fix and start it, and the preview opens by itself.',
      });
      expect(tunnels.started).toEqual([]);
    });

    it('says so when it cannot tell which project to start, and starts nothing', async () => {
      fake.add(APP);
      resumed({ projects: ['one', 'two'] });
      expect(await restarter().restart('u-1', APP, 'g')).toEqual({
        ok: false,
        error: 'not-running',
        message:
          'Your app’s dev server is not running, and the preview could not tell which project to start. Ask the assistant to start it, and the preview opens by itself.',
      });
      expect(starts()).toEqual([]);
      expect(tunnels.started).toEqual([]);
    });

    it('never starts a second dev server when another start won the race', async () => {
      fake.add(APP);
      const state = resumed({
        // Another start (the assistant's, in a reply) got there first.
        start: () => {
          state.running = true;
          state.command = devCommand('web');
          throw new Error('a dev server is already running (pid 77)');
        },
      });
      expect(await restarter().restart('u-1', APP, 'g')).toEqual({
        ok: true,
        blockId: MANIFEST_BLOCK,
        host: HOST,
      });
      expect(starts()).toHaveLength(1);
      expect(fake.callsTo('dev_server_restart')).toBe(0);
      expect(fake.callsTo('dev_server_stop')).toBe(0);
    });

    it('two clicks at once start it once', async () => {
      fake.add(APP);
      resumed();
      const restarts = restarter();
      const [a, b] = await Promise.all([
        restarts.restart('u-1', APP, 'g-1'),
        restarts.restart('u-1', APP, 'g-2'),
      ]);
      expect(a).toMatchObject({ ok: true });
      expect(b).toEqual(a);
      expect(starts()).toHaveLength(1);
      // Control: the next click finds it running, and starts nothing more.
      expect(await restarts.restart('u-1', APP, 'g-3')).toMatchObject({ ok: true });
      expect(starts()).toHaveLength(1);
    });
  });

  it('answers not-found for an app the user has no sandbox for', async () => {
    fake.add('another-app');
    expect(await restarter().restart('u-1', APP, 'g')).toEqual({
      ok: false,
      error: 'not-found',
      message: 'That app was not found among yours.',
    });
  });

  it.each<[number, string, RestartOutcome]>([
    [403, 'FORBIDDEN', { ok: false, error: 'refused', message: RESTART_MESSAGES.refused }],
    [403, 'refused', { ok: false, error: 'refused', message: RESTART_MESSAGES.refused }],
    [404, 'NOT_FOUND', { ok: false, error: 'not-found', message: RESTART_MESSAGES['not-found'] }],
    [
      429,
      'TOO_MANY_REQUESTS',
      {
        ok: false,
        error: 'rate-limited',
        message:
          'Too many previews were started in the last hour. Wait a few minutes, then try again.',
      },
    ],
    [
      503,
      'unavailable',
      { ok: false, error: 'unavailable', message: RESTART_MESSAGES.unavailable },
    ],
    [
      401,
      'invalid_grant',
      { ok: false, error: 'unavailable', message: RESTART_MESSAGES.unavailable },
    ],
  ])('surfaces civitai’s refusal %i %s, and connects nothing', async (status, code, expected) => {
    fake.add(APP);
    tunnels.startError = new DevTunnelError('civitai says no', status, code);
    expect(await restarter().restart('u-1', APP, 'g')).toEqual(expected);
    expect(tunnelCalls()).toEqual(['tunnel_key']);
  });

  it('answers refused when civitai refuses the user a sandbox token', async () => {
    fake.add(APP);
    tokenError = new MintRefusedError('refused', 'Banned.', 403);
    expect(await restarter().restart('u-1', APP, 'g')).toEqual({
      ok: false,
      error: 'refused',
      message: 'Live preview is not available on this account.',
    });
    expect(tunnels.started).toEqual([]);
  });

  it('answers failed, and closes civitai’s tunnel, when the sandbox cannot dial it', async () => {
    fake.add(APP);
    fake.tools.set('tunnel_connect', () => {
      throw new Error('ssh exited');
    });
    expect(await restarter().restart('u-1', APP, 'g')).toEqual({
      ok: false,
      error: 'failed',
      message:
        'The preview could not connect to your app. Make sure its dev server runs, then try again.',
    });
    expect(tunnels.stopped).toEqual([SESSION]);
  });

  it('two clicks at once make one tunnel, and both get its answer', async () => {
    fake.add(APP);
    let release!: () => void;
    tunnels.gate = new Promise<void>((resolve) => (release = resolve));
    const restarts = restarter();
    const first = restarts.restart('u-1', APP, 'g-1');
    const second = restarts.restart('u-1', APP, 'g-2');
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ ok: true, blockId: MANIFEST_BLOCK, host: HOST });
    expect(b).toEqual(a);
    expect(tunnels.started).toHaveLength(1);
    expect(tunnelCalls()).toEqual(['tunnel_key', 'tunnel_connect']);
    // Control: once it ended, the next click is a restart of its own.
    await restarts.restart('u-1', APP, 'g-3');
    expect(tunnels.started).toHaveLength(2);
  });

  it(`allows each user ${RESTART_LIMIT} restarts in the window, then refuses without asking anyone`, async () => {
    fake.add(APP);
    let now = 1_000_000;
    const restarts = restarter({ now: () => now });
    for (let i = 0; i < RESTART_LIMIT; i++)
      expect(await restarts.restart('u-1', APP, 'g')).toMatchObject({ ok: true });
    expect(await restarts.restart('u-1', APP, 'g')).toEqual({
      ok: false,
      error: 'rate-limited',
      message: 'You restarted the preview many times just now. Wait a few minutes, then try again.',
    });
    expect(tunnels.started).toHaveLength(RESTART_LIMIT);
    // Another user is not held to this one's count, and the window moves on.
    expect(await restarts.restart('u-2', APP, 'g')).toMatchObject({ ok: true });
    now += 10 * 60_000;
    expect(await restarts.restart('u-1', APP, 'g')).toMatchObject({ ok: true });
  });
});

// ── The route ─────────────────────────────────────────────────────────────────────────────────

// TEST-ONLY keys standing in for civitai's (see test-support/keys.ts).
const keys = testKeys();
const verifier = createTokenVerifier(keys.publicPem);
const previewGrant = (
  userId: string,
  app: string,
  extra: Record<string, unknown> = { use: 'preview' }
) =>
  // For 9 minutes, as civitai signs one (`PREVIEW_GRANT_TTL_SECONDS`): a shorter one leaves a
  // restart too little to start a tunnel with (`TUNNEL_START_BUDGET_MS`).
  signGrant(keys, { userId, conversationId: `preview:${app}`, idempotencyKey: 'pk-1' }, 540, extra);

/** The run API's own service is not what this route uses: any call to it fails the test. */
const noRuns = new Proxy({} as RunService, {
  get: (_target, name) =>
    name === 'ready'
      ? () => true
      : () => {
          throw new Error(`the run service was called (${String(name)})`);
        },
});

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function serve(previews?: PreviewRestarts): Promise<string> {
  app = buildApp({
    service: noRuns,
    authenticator: viewerAuthenticator(verifier),
    grants: verifier,
    acceptsModel: () => true,
    ...(previews ? { previews } : {}),
    basePath: '/api/assistant-runner',
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
}

/** A restarter that records each call and answers `outcome`. */
function recording(outcome: RestartOutcome = { ok: true, blockId: APP, host: HOST }) {
  const calls: [string, string, string][] = [];
  const expiries: (Date | undefined)[] = [];
  const previews: PreviewRestarts = {
    grantConversation: restartGrantConversation,
    restart: async (userId, appKey, grant, expiresAt) => {
      calls.push([userId, appKey, grant]);
      expiries.push(expiresAt);
      return outcome;
    },
  };
  return { calls, expiries, previews };
}

async function post(base: string, appKey: string, headers: Record<string, string>) {
  const res = await fetch(`${base}/api/assistant-runner/apps/${appKey}/preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ v: 1 }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
}

describe('POST apps/:app/preview', () => {
  it('answers 401 without a viewer token, restarting nothing', async () => {
    const { calls, previews } = recording();
    const base = await serve(previews);
    const grant = await previewGrant('u1', APP);
    expect((await post(base, APP, { 'x-run-grant': grant })).status).toBe(401);
    expect(
      (await post(base, APP, { authorization: 'Bearer not-a-token', 'x-run-grant': grant })).status
    ).toBe(401);
    expect(calls).toEqual([]);
  });

  it('answers 403 to a grant that is another user’s, another app’s, a run grant, or missing', async () => {
    const { calls, previews } = recording();
    const base = await serve(previews);
    const viewer = `Bearer ${await signViewer(keys, 'u1')}`;
    const cases = [
      await previewGrant('u2', APP),
      await previewGrant('u1', 'another-app'),
      await previewGrant('u1', APP, {}),
      await previewGrant('u1', APP, { use: 'run' }),
    ];
    for (const grant of cases)
      expect(await post(base, APP, { authorization: viewer, 'x-run-grant': grant })).toEqual({
        status: 403,
        body: {
          v: 1,
          error: 'refused',
          message: 'This restart needs a current preview grant for this app in x-run-grant.',
        },
      });
    expect((await post(base, APP, { authorization: viewer })).status).toBe(403);
    expect(calls).toEqual([]);
    // Control: the same viewer with their own preview grant for this app gets through.
    const own = await previewGrant('u1', APP);
    expect((await post(base, APP, { authorization: viewer, 'x-run-grant': own })).status).toBe(200);
    expect(calls).toEqual([['u1', APP, own]]);
  });

  it('hands the restart the grant’s own expiry, which bounds when it may start a tunnel', async () => {
    const { expiries, previews } = recording();
    const base = await serve(previews);
    const viewer = `Bearer ${await signViewer(keys, 'u1')}`;
    const before = Date.now();
    // Signed for 540 s here (`previewGrant`): the expiry is the grant's, not a default.
    const own = await previewGrant('u1', APP);
    expect((await post(base, APP, { authorization: viewer, 'x-run-grant': own })).status).toBe(200);
    expect(expiries).toHaveLength(1);
    const left = expiries[0]!.getTime() - before;
    expect(left).toBeGreaterThan(538_000);
    expect(left).toBeLessThanOrEqual(541_000);
  });

  it('refuses a preview grant for a reply start: it is good for nothing else', async () => {
    const base = await serve(recording().previews);
    const res = await fetch(`${base}/api/assistant-runner/runs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await signViewer(keys, 'u1')}`,
        'x-run-grant': await previewGrant('u1', APP),
      },
      body: JSON.stringify({
        v: 1,
        idempotencyKey: 'pk-1',
        conversationId: `preview:${APP}`,
        turn: { seq: 1, user: { content: 'hi', attachments: [] } },
        model: 'm',
        settings: {
          maxOutputTokens: 100,
          tier: 'auto',
          allowMature: false,
          autoRunLimit: 0,
          spokenReplies: false,
        },
      }),
    });
    expect(res.status).toBe(403);
  });

  it('answers 400 to a key that is not an app’s, and 503 when restarts are not set up', async () => {
    const viewer = `Bearer ${await signViewer(keys, 'u1')}`;
    const { calls, previews } = recording();
    const configured = await serve(previews);
    expect(
      (await post(configured, 'Not_An_App', { authorization: viewer, 'x-run-grant': 'x' })).status
    ).toBe(400);
    expect(calls).toEqual([]);
    await app!.close();
    app = undefined;
    const base = await serve();
    expect(
      await post(base, APP, { authorization: viewer, 'x-run-grant': await previewGrant('u1', APP) })
    ).toEqual({
      status: 503,
      body: { v: 1, error: 'unavailable', message: 'The live preview is not set up here.' },
    });
  });

  it.each<[RestartOutcome & { ok: false }, number]>([
    [{ ok: false, error: 'refused', message: 'r' }, 403],
    [{ ok: false, error: 'not-found', message: 'n' }, 404],
    [{ ok: false, error: 'not-running', message: 'nr' }, 409],
    [{ ok: false, error: 'rate-limited', message: 'rl' }, 429],
    [{ ok: false, error: 'failed', message: 'f' }, 502],
    [{ ok: false, error: 'unavailable', message: 'u' }, 503],
  ])('answers the refusal %j with %i and its words', async (outcome, status) => {
    const base = await serve(recording(outcome).previews);
    expect(
      await post(base, APP, {
        authorization: `Bearer ${await signViewer(keys, 'u1')}`,
        'x-run-grant': await previewGrant('u1', APP),
      })
    ).toEqual({ status, body: { v: 1, error: outcome.error, message: outcome.message } });
  });

  it('end to end: the browser gets exactly the block and host, never the tunnel’s id', async () => {
    fake.add(APP);
    const base = await serve(restarter());
    const res = await fetch(`${base}/api/assistant-runner/apps/${APP}/preview`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await signViewer(keys, 'u1')}`,
        'x-run-grant': await previewGrant('u1', APP),
      },
      body: JSON.stringify({ v: 1 }),
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text, 'the tunnel’s id reached the browser').not.toContain(SESSION);
    expect(JSON.parse(text)).toEqual({ v: 1, blockId: MANIFEST_BLOCK, host: HOST });
    // Control: civitai did hand the runner that id.
    expect(tunnels.started).toHaveLength(1);
  });

  it('end to end, direct preview: the browser gets the block alone, never the session host', async () => {
    fake.add(APP).previewId = PREVIEW_ID;
    tunnels.openAnswers = [{ mode: 'direct', sessionId: SESSION }];
    const base = await serve(restarter());
    const res = await fetch(`${base}/api/assistant-runner/apps/${APP}/preview`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await signViewer(keys, 'u1')}`,
        'x-run-grant': await previewGrant('u1', APP),
      },
      body: JSON.stringify({ v: 1 }),
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ v: 1, blockId: MANIFEST_BLOCK });
    expect(text).not.toContain(SESSION);
    // Control: civitai did answer the runner with that host.
    expect(tunnels.opens).toHaveLength(1);
  });

  it('end to end: civitai’s 429 reaches the browser as a 429 with words for the user', async () => {
    fake.add(APP);
    tunnels.startError = new DevTunnelError('Too many', 429, 'TOO_MANY_REQUESTS');
    const base = await serve(restarter());
    expect(
      await post(base, APP, {
        authorization: `Bearer ${await signViewer(keys, 'u1')}`,
        'x-run-grant': await previewGrant('u1', APP),
      })
    ).toEqual({
      status: 429,
      body: {
        v: 1,
        error: 'rate-limited',
        message:
          'Too many previews were started in the last hour. Wait a few minutes, then try again.',
      },
    });
  });
});
