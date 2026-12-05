import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * scripts/ci/run-bundle-budget.sh — the Dockerfile's report-only bundle-budget step.
 *
 * A release image build once hung in this step for 27+ minutes: the node process had written
 * both reports and then never exited, and nothing bounded the step. The runner stage COPYs
 * bundle-budget.txt and bundle-budget.json from it, so the step must also always leave both.
 *
 * Each case runs the real wrapper under `sh` with a stand-in for scripts/bundle-budget.mjs
 * and a 2 s limit (1 s more before SIGKILL), and checks: exit 0, finished within the bound,
 * and what is in the two files.
 */

const WRAPPER = resolve(__dirname, '../ci/run-bundle-budget.sh');
const LIMIT_S = 2;
const KILL_AFTER_S = 1;
/** Upper bound on a run's wall time: limit + kill grace + slack for a loaded CI box. */
const MAX_WALL_MS = (LIMIT_S + KILL_AFTER_S + 6) * 1000;

/** What the stand-ins write when they "succeed": distinct, non-placeholder numbers. */
const REAL_SNAPSHOT = {
  commit: 'abc1234',
  builtAt: '2026-12-04T16:54:00.000Z',
  unit: 'bytes-brotli',
  shared: 301234,
  total: 9876543,
  routes: { '/': 456789, '/models': 512345 },
};
const REPORT_LINE = '===== bundle budget — First Load JS (brotli) =====';

const WRITE_OUTPUTS = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.BUNDLE_JSON_FILE, ${JSON.stringify(JSON.stringify(REAL_SNAPSHOT))});
console.log(${JSON.stringify(REPORT_LINE)});
console.log('within budget (report-only)');
`;

/** Stand-ins for scripts/bundle-budget.mjs. */
const STAND_INS: Record<string, string> = {
  // The observed failure: all output written, then the process never exits.
  'writes-then-hangs': `${WRITE_OUTPUTS}\nsetInterval(() => {}, 1000);\n`,
  // Hangs before writing anything, and ignores SIGTERM, so only the SIGKILL ends it.
  'hangs-ignoring-sigterm': `process.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
  'fails-without-json': `console.error('bundle-budget: boom');\nprocess.exit(1);\n`,
  succeeds: `${WRITE_OUTPUTS}\nprocess.exit(0);\n`,
  'writes-truncated-json': `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.BUNDLE_JSON_FILE, '{"routes": {"/": 12');
process.exit(0);
`,
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'run-bundle-budget-'));
  for (const [name, src] of Object.entries(STAND_INS)) {
    writeFileSync(join(dir, `${name}.mjs`), src);
  }
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(standIn: string, env: Record<string, string> = {}) {
  const started = Date.now();
  const res = spawnSync('sh', [WRAPPER], {
    cwd: dir,
    encoding: 'utf8',
    // Outer bound so a regression fails this test instead of hanging the suite.
    timeout: MAX_WALL_MS * 2,
    env: {
      ...process.env,
      SOURCE_COMMIT: '',
      ...env,
      BUNDLE_BUDGET_TIMEOUT: String(LIMIT_S),
      BUNDLE_BUDGET_KILL_AFTER: String(KILL_AFTER_S),
      BUNDLE_BUDGET_SCRIPT: join(dir, `${standIn}.mjs`),
      BUNDLE_TXT_FILE: join(dir, 'bundle-budget.txt'),
      BUNDLE_JSON_FILE: join(dir, 'bundle-budget.json'),
    },
  });
  const wallMs = Date.now() - started;
  const txtPath = join(dir, 'bundle-budget.txt');
  const jsonPath = join(dir, 'bundle-budget.json');
  return {
    res,
    wallMs,
    txt: existsSync(txtPath) ? readFileSync(txtPath, 'utf8') : null,
    json: existsSync(jsonPath) ? JSON.parse(readFileSync(jsonPath, 'utf8')) : null,
  };
}

const placeholder = (extra: Record<string, unknown>) => ({
  commit: null,
  builtAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
  unit: 'bytes-brotli',
  shared: null,
  total: null,
  routes: null,
  ...extra,
});

describe('run-bundle-budget.sh', () => {
  it('ends a run that wrote its reports and never exited, keeping both reports', () => {
    const { res, wallMs, txt, json } = run('writes-then-hangs');
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(wallMs).toBeGreaterThanOrEqual(LIMIT_S * 1000);
    expect(wallMs).toBeLessThan(MAX_WALL_MS);
    expect(json).toEqual(REAL_SNAPSHOT);
    expect(txt).toContain(REPORT_LINE);
    expect(txt).toContain('bundle-budget: timed out after 2s\n');
    expect(txt).not.toContain('placeholder');
    // The build log gets the report too.
    expect(res.stdout).toContain(REPORT_LINE);
    expect(res.stdout).toContain('bundle-budget: timed out after 2s');
  });

  it('kills a run that ignores SIGTERM and writes a placeholder JSON', () => {
    const { res, wallMs, txt, json } = run('hangs-ignoring-sigterm');
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(wallMs).toBeGreaterThanOrEqual((LIMIT_S + KILL_AFTER_S) * 1000);
    expect(wallMs).toBeLessThan(MAX_WALL_MS);
    expect(json).toEqual(placeholder({ timedOut: true, error: 'timed out after 2s' }));
    // dash and BusyBox ash report the SIGKILL as a "Killed" line on the redirected stderr, so
    // it lands in the txt on those shells (not under bash). Drop such shell-job lines only.
    const withoutShellNotices = (txt ?? '').replace(/^(.*: )?(Killed|Terminated)\b.*\n/gm, '');
    expect(withoutShellNotices).toBe(
      'bundle-budget: timed out after 2s\n' +
        'bundle-budget: no valid ' +
        join(dir, 'bundle-budget.json') +
        ' from the run; wrote a placeholder\n'
    );
  });

  it('exits 0 and writes a placeholder when the script fails without JSON', () => {
    const { res, txt, json } = run('fails-without-json');
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(json).toEqual(
      placeholder({ timedOut: false, error: 'exited with status 1 without a valid snapshot' })
    );
    expect(txt).toContain('bundle-budget: boom\n');
    expect(txt).toContain(
      'bundle-budget: exited with status 1 (report-only, not failing the build)\n'
    );
    expect(txt).not.toContain('timed out');
  });

  it('replaces a truncated JSON file with the placeholder', () => {
    const { res, json } = run('writes-truncated-json');
    expect(res.status).toBe(0);
    expect(json).toEqual(
      placeholder({ timedOut: false, error: 'exited with status 0 without a valid snapshot' })
    );
  });

  it('leaves a normal run untouched', () => {
    const { res, txt, json } = run('succeeds');
    expect(res.status).toBe(0);
    expect(json).toEqual(REAL_SNAPSHOT);
    expect(txt).toBe(`${REPORT_LINE}\nwithin budget (report-only)\n`);
  });

  it('defaults to a 120 s limit and a 10 s kill grace (what the Dockerfile relies on)', () => {
    // Every run above overrides both, so pin the defaults the image build uses. A default of 0
    // means "no limit" to coreutils timeout, which would bring the original hang back.
    const src = readFileSync(WRAPPER, 'utf8');
    expect(src).toMatch(/^LIMIT="\$\{BUNDLE_BUDGET_TIMEOUT:-120\}"$/m);
    expect(src).toMatch(/^KILL_AFTER="\$\{BUNDLE_BUDGET_KILL_AFTER:-10\}"$/m);
  });

  it('does not keep a JSON file left over from before the run', () => {
    writeFileSync(join(dir, 'bundle-budget.json'), JSON.stringify(REAL_SNAPSHOT));
    const { res, json } = run('fails-without-json');
    expect(res.status).toBe(0);
    expect(json).toEqual(
      placeholder({ timedOut: false, error: 'exited with status 1 without a valid snapshot' })
    );
  });

  it('carries an alphanumeric SOURCE_COMMIT into the placeholder and drops anything else', () => {
    expect(run('fails-without-json', { SOURCE_COMMIT: '032071bbfa' }).json.commit).toBe(
      '032071bbfa'
    );
    expect(run('fails-without-json', { SOURCE_COMMIT: 'x","shared":1' }).json.commit).toBeNull();
  });
});
