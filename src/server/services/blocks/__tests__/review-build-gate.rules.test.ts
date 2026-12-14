import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';

import {
  isReviewBuildVerified,
  MODERATOR_HIDDEN_PENDING_WHERE,
  MODERATOR_VISIBLE_GATES,
  MODERATOR_VISIBLE_PENDING_SQL,
  MODERATOR_VISIBLE_PENDING_WHERE,
  reviewBuildApproveRefusal,
  reviewBuildGateOf,
  reviewBuildGateOfRow,
  type ReviewBuildGate,
} from '~/shared/constants/app-review-build-gate';
import { STORED_REVIEW_PREVIEW_STATES } from '~/shared/constants/app-review-preview.constants';
import type { BuildFailedStep } from '~/shared/constants/app-block-build.constants';
import { deriveFailureClass } from '~/server/services/blocks/build-signals';
import { describeBuildFailure } from '~/components/Apps/buildFailure';
import {
  classifyReviewBuildFailure,
  REVIEW_BUILD_MAX_ATTEMPTS,
  REVIEW_BUILD_RETRY_DELAYS_MS,
  reviewBuildFailureOutcome,
  type ReviewBuildFailureSource,
} from '~/server/services/blocks/review-build-failure';
import {
  BUILD_FAILURE_TRUNCATION_MARKER,
  buildFailureDeployDetail,
  INTERNAL_HOST_PLACEHOLDER,
  MAX_BUILD_FAILURE_REASON_CHARS,
  redactBuildFailureExcerpt,
} from '~/server/services/blocks/build-failure-reason';
import {
  REVIEW_BUILD_CHECKING_GUIDANCE,
  REVIEW_BUILD_FAILED_GUIDANCE,
  REVIEW_BUILD_PLATFORM_GUIDANCE,
  reviewBuildAuthorView,
} from '~/shared/utils/review-build-author-view';

/**
 * THE BUILD GATE's pure rules, in one file: the gate itself (which pending requests a moderator
 * may see and approve, and the queue queries that must agree with it), the classifier of a failed
 * review build with its retry policy, the redaction of the stored build-log excerpt, and what the
 * author is told. No database, no mocks: each rule is loaded directly.
 */

/**
 * THE BUILD GATE's one rule (`reviewBuildGateOf`) and its two query spellings (the moderator queue
 * and its "still checking" filter), which must agree on every row.
 *
 * The queries are evaluated THREE-VALUED here, the way Postgres reads them: an operator on a NULL
 * column is NULL (unknown), `NOT NULL` is NULL, and a row is selected only when the whole `where`
 * is TRUE. A two-valued reading lets a `NOT` over a nullable column look right while Postgres
 * silently drops the row (the shape `MODERATOR_HIDDEN_PENDING_WHERE` is written to avoid).
 */

type Tri = boolean | null;
type Row = { deployState: string | null; deployDetail: string | null };
type Where = Record<string, unknown>;

const and = (xs: Tri[]): Tri =>
  xs.some((x) => x === false) ? false : xs.some((x) => x === null) ? null : true;
const or = (xs: Tri[]): Tri =>
  xs.some((x) => x === true) ? true : xs.some((x) => x === null) ? null : false;
const not = (x: Tri): Tri => (x === null ? null : !x);

/** Postgres's reading of the Prisma `where` subset the gate writes. Unknown operators throw. */
function evalWhere(row: Row, where: Where): Tri {
  return and(
    Object.entries(where).map(([key, cond]): Tri => {
      if (key === 'OR') return or((cond as Where[]).map((w) => evalWhere(row, w)));
      if (key === 'AND') return and((cond as Where[]).map((w) => evalWhere(row, w)));
      if (key === 'NOT') return not(evalWhere(row, cond as Where));
      const value = (row as Record<string, string | null>)[key];
      if (cond === null) return value === null; // IS NULL is never unknown
      if (typeof cond === 'string') return value === null ? null : value === cond;
      const c = cond as { in?: string[]; notIn?: string[]; contains?: string };
      if (value === null) return null;
      if (c.in) return c.in.includes(value);
      if (c.notIn) return !c.notIn.includes(value);
      if (c.contains !== undefined) return value.includes(c.contains);
      throw new Error(`operator not modelled: ${key} ${JSON.stringify(cond)}`);
    })
  );
}

const SHA = 'c'.repeat(40);
const DETAILS: Record<string, string | null> = {
  none: null,
  'empty object': '{}',
  'legacy plain string': 'review build failed',
  'started build': JSON.stringify({ sha: SHA, buildStartedAt: '2026-12-01T00:00:00.000Z' }),
  verified: JSON.stringify({ sha: SHA, verifiedSha: SHA, verifiedAt: '2026-12-01T00:00:00.000Z' }),
  'build-only pass': JSON.stringify({ sha: SHA, buildOnly: true }),
  deferred: JSON.stringify({ actor: 'system', deferredUntil: '2026-12-03T00:00:00.000Z' }),
  'app failure': JSON.stringify({ sha: SHA, buildFailure: { cause: 'app', excerpt: 'x' } }),
  // App-produced text that SPELLS a mark inside a string value: JSON escapes the quotes, so it can
  // never read as one.
  'excerpt spelling a mark': JSON.stringify({
    buildFailure: { excerpt: '"verifiedSha":"cccc" "buildOnly":true "deferredUntil":"x"' },
  }),
};
const STATES: (string | null)[] = [null, ...STORED_REVIEW_PREVIEW_STATES, 'preview-something-new'];
const ROWS: Array<{ label: string; row: Row }> = STATES.flatMap((deployState) =>
  Object.entries(DETAILS).map(([d, deployDetail]) => ({
    label: `${deployState ?? 'null'} / ${d}`,
    row: { deployState, deployDetail },
  }))
);

describe('reviewBuildGateOf — the rule', () => {
  it.each<[string, string | null, string | null, ReviewBuildGate]>([
    ['a live preview passed its build', 'preview-live', null, 'verified'],
    ['a deploying preview passed its build', 'preview-deploying', null, 'verified'],
    ['a passed build outlives a teardown', null, DETAILS.verified, 'verified'],
    ['a passed build outlives a failed deploy', 'preview-failed', DETAILS.verified, 'verified'],
    ['a passed build outlives a rebuild', 'preview-building', DETAILS.verified, 'verified'],
    ['a build-only pass (PR previews)', 'preview-failed', DETAILS['build-only pass'], 'verified'],
    ['queued', 'preview-queued', null, 'verifying'],
    ['building', 'preview-building', DETAILS['started build'], 'verifying'],
    ['waiting for an automatic retry', 'preview-retrying', null, 'verifying'],
    ['waiting for the daily allowance', null, DETAILS.deferred, 'verifying'],
    ["the app's own build failed", 'preview-build-failed', DETAILS['app failure'], 'build-failed'],
    ['a failure without a recorded pass', 'preview-failed', '{}', 'needs-attention'],
    ['an unknown stored state', 'preview-something-new', null, 'needs-attention'],
    ['no build, none coming', null, null, 'awaiting-build'],
    ['a torn-down build (started detail)', null, DETAILS['started build'], 'awaiting-build'],
    [
      'app text spelling a mark is not a mark',
      'preview-building',
      DETAILS['excerpt spelling a mark'],
      'verifying',
    ],
  ])('%s → %s', (_label, deployState, deployDetail, gate) => {
    expect(reviewBuildGateOfRow({ deployState, deployDetail })).toBe(gate);
  });

  it('a verifiedSha that is not a full commit sha is not a pass', () => {
    expect(reviewBuildGateOf('preview-building', { verifiedSha: 'abc' })).toBe('verifying');
    expect(reviewBuildGateOf(null, { verifiedSha: SHA.toUpperCase() })).toBe('awaiting-build');
  });

  it('only `verified` is approvable', () => {
    for (const { row } of ROWS) {
      expect(isReviewBuildVerified(row)).toBe(reviewBuildGateOfRow(row) === 'verified');
    }
  });

  it('every gate but verified has a refusal, and it names no internals', () => {
    for (const gate of [
      'verifying',
      'build-failed',
      'needs-attention',
      'awaiting-build',
    ] as ReviewBuildGate[]) {
      expect(reviewBuildApproveRefusal(gate)).toMatch(/^Cannot approve/);
    }
    expect(reviewBuildApproveRefusal('verified')).toBe('');
  });
});

describe('the queue queries spell the same rule (three-valued, as Postgres reads them)', () => {
  // A row is SELECTED only when its `where` is TRUE (unknown selects nothing): every pending row
  // is in exactly one of the two lists, and in the one its gate says.
  const selected = (row: Row, where: Where) => evalWhere(row, where) === true;
  it.each(ROWS)('$label', ({ row }) => {
    const visible = MODERATOR_VISIBLE_GATES.includes(reviewBuildGateOfRow(row));
    expect(selected(row, MODERATOR_VISIBLE_PENDING_WHERE)).toBe(visible);
    expect(selected(row, MODERATOR_HIDDEN_PENDING_WHERE)).toBe(!visible);
  });

  it('POSITIVE CONTROL: the evaluator does see SQL NULL — a naive NOT drops a hidden row', () => {
    // `NOT(visible)` reads a queued row with no detail as unknown, so Postgres would NOT return it:
    // the reason the hidden query is written out rather than negated.
    const row = { deployState: 'preview-queued', deployDetail: null };
    expect(reviewBuildGateOfRow(row)).toBe('verifying');
    expect(evalWhere(row, { NOT: MODERATOR_VISIBLE_PENDING_WHERE })).toBeNull();
    expect(evalWhere(row, MODERATOR_HIDDEN_PENDING_WHERE)).toBe(true);
  });

  it('the raw-SQL spelling (the publish-queue metric) selects exactly the visible rows, in Postgres', async () => {
    const db = new PGlite();
    try {
      await db.exec(
        `CREATE TABLE app_block_publish_requests (id TEXT, status TEXT, deploy_state TEXT, deploy_detail TEXT)`
      );
      for (const [i, { row }] of ROWS.entries()) {
        await db.query(`INSERT INTO app_block_publish_requests VALUES ($1, 'pending', $2, $3)`, [
          String(i),
          row.deployState,
          row.deployDetail,
        ]);
      }
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM app_block_publish_requests WHERE status = 'pending' AND ${MODERATOR_VISIBLE_PENDING_SQL}`
      );
      const got = rows.map((r) => Number(r.id)).sort((a, b) => a - b);
      const want = ROWS.flatMap(({ row }, i) =>
        MODERATOR_VISIBLE_GATES.includes(reviewBuildGateOfRow(row)) ? [i] : []
      );
      expect(want.length).toBeGreaterThan(0);
      expect(want.length).toBeLessThan(ROWS.length);
      expect(got).toEqual(want);
    } finally {
      await db.close();
    }
  });

  it('the matrix covers every gate', () => {
    const seen = new Set(ROWS.map(({ row }) => reviewBuildGateOfRow(row)));
    expect([...seen].sort()).toEqual(
      ['awaiting-build', 'build-failed', 'needs-attention', 'verified', 'verifying'].sort()
    );
  });
});

/**
 * THE CLASSIFIER of a failed review build (app / platform / unknown) and the retry policy that
 * follows it. Pure: every row of the table in `review-build-failure.ts`, from realistic build
 * output, and every boundary of the attempt bound.
 */

const LOCKFILE = [
  'npm error code EUSAGE',
  'npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.',
  'npm error Missing: left-pad@1.3.0 from lock file',
].join('\n');
const TSC = "src/App.tsx(12,7): error TS2322: Type 'string' is not assignable to type 'number'.";
const VITE =
  'error during build:\n[vite]: Rollup failed to resolve import "lodsh" from "src/main.ts".';
const ESBUILD = '✘ [ERROR] Could not resolve "./missing"\n\n    src/main.ts:1:7:';
const PRECHECK = 'ERROR: no package-lock.json is committed. Run npm install and commit it.';
const SCRIPT = 'npm error Lifecycle script `build` failed with error:\nnpm error code 1';
const NETWORK =
  'npm error code ECONNRESET\nnpm error network aborted\nnpm error Missing: x from lock file';
const REGISTRY_429 = 'error pulling image: toomanyrequests: You have reached your pull rate limit';
const DISK = 'write /workspace/node_modules/x: no space left on device';
const OOM = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
const UNRECOGNISED = 'something odd happened\nexit status 1';
// A quoted command line is not an error line: the pre-check pattern is anchored at line start.
const QUOTED = 'RUN sh -c \'if [ ! -f package-lock.json ]; then echo "ERROR: no lockfile"; fi\'';

const cb = (
  failedStep: BuildFailedStep | undefined,
  failedReason?: string,
  excerpt?: string
): ReviewBuildFailureSource => ({ kind: 'callback', failedStep, failedReason, excerpt });

describe('classifyReviewBuildFailure — the table', () => {
  it.each<[string, ReviewBuildFailureSource, string, boolean, string]>([
    [
      'clone: the platform wrote that repo',
      cb('clone', 'Failed'),
      'platform',
      true,
      'derived-platform',
    ],
    [
      'validate that RAN and failed: the manifest',
      cb('validate', 'Failed'),
      'app',
      false,
      'derived-author',
    ],
    [
      'validate with no reason (cancelled upstream)',
      cb('validate'),
      'unknown',
      true,
      'derived-unknown',
    ],
    ['validate timed out', cb('validate', 'TaskRunTimeout'), 'unknown', true, 'derived-unknown'],
    [
      'build timed out',
      cb('build', 'TaskRunTimeout', LOCKFILE),
      'platform',
      true,
      'derived-transient',
    ],
    [
      'build: lockfile out of sync',
      cb('build', 'Failed', LOCKFILE),
      'app',
      false,
      'build-app-pattern',
    ],
    ['build: TypeScript error', cb('build', 'Failed', TSC), 'app', false, 'build-app-pattern'],
    [
      'build: vite cannot resolve an import',
      cb('build', 'Failed', VITE),
      'app',
      false,
      'build-app-pattern',
    ],
    [
      'build: esbuild cannot resolve',
      cb('build', 'Failed', ESBUILD),
      'app',
      false,
      'build-app-pattern',
    ],
    [
      'build: the platform pre-check',
      cb('build', 'Failed', PRECHECK),
      'app',
      false,
      'build-precheck-error',
    ],
    [
      "build: the app's build script failed",
      cb('build', 'Failed', SCRIPT),
      'app',
      false,
      'build-app-pattern',
    ],
    [
      'build: a network error beats an app line',
      cb('build', 'Failed', NETWORK),
      'platform',
      true,
      'build-platform-pattern',
    ],
    [
      'build: registry rate limit',
      cb('build', 'Failed', REGISTRY_429),
      'platform',
      true,
      'build-platform-pattern',
    ],
    ['build: disk full', cb('build', 'Failed', DISK), 'platform', true, 'build-platform-pattern'],
    [
      'build: out of memory',
      cb('build', 'Failed', OOM),
      'platform',
      true,
      'build-platform-pattern',
    ],
    [
      'build: unrecognised output',
      cb('build', 'Failed', UNRECOGNISED),
      'unknown',
      true,
      'build-unrecognised',
    ],
    [
      'build: a quoted ERROR: is not a pre-check line',
      cb('build', 'Failed', QUOTED),
      'unknown',
      true,
      'build-unrecognised',
    ],
    [
      'build: no excerpt (the pipeline sent none)',
      cb('build', 'Failed'),
      'unknown',
      true,
      'build-unrecognised',
    ],
    ['scan: not retried, not blamed', cb('scan', 'Failed', LOCKFILE), 'unknown', false, 'scan'],
    ['push: the platform publishes', cb('push', 'Failed'), 'platform', true, 'derived-transient'],
    ['a failed run naming no step', cb('none'), 'unknown', true, 'derived-unknown'],
    ['an older pipeline reporting nothing', cb(undefined), 'unknown', true, 'derived-unknown'],
    ['no callback ever came', { kind: 'stalled' }, 'platform', true, 'stalled'],
    ['the build could not be started', { kind: 'start' }, 'platform', true, 'start'],
  ])('%s', (_label, source, cause, retryable, rule) => {
    expect(classifyReviewBuildFailure(source)).toEqual({ cause, retryable, rule });
  });

  it('app text in a NON-build step never blames the app (only the build step reads the log)', () => {
    for (const step of ['clone', 'push', 'none'] as const) {
      expect(classifyReviewBuildFailure(cb(step, 'Failed', LOCKFILE)).cause).not.toBe('app');
    }
  });
});

// 🔴 ONE CLASSIFIER, NOT TWO: every non-build-text row is `deriveFailureClass`'s own answer, and the
// pre-check text rule is the author UI's. The two cannot disagree.
describe('classifyReviewBuildFailure rests on the shared classifiers', () => {
  const STEPS = ['clone', 'validate', 'build', 'scan', 'push', 'none'] as const;
  const REASONS = [undefined, 'Failed', 'TaskRunTimeout', 'TaskRunCancelled'];
  const CAUSE = { author: 'app', platform: 'platform', transient: 'platform' } as const;

  it('every step x reason with a positive deriveFailureClass answer maps onto it', () => {
    for (const step of STEPS)
      for (const reason of REASONS) {
        const derived = deriveFailureClass(step, reason);
        const got = classifyReviewBuildFailure(cb(step, reason, UNRECOGNISED));
        if (derived === 'unknown') expect(got.cause).not.toBe('app');
        else expect(got.cause).toBe(CAUSE[derived]);
      }
  });

  it('wherever the author UI blames the app for a build failure, so does the gate', () => {
    for (const excerpt of [PRECHECK, `${PRECHECK}\n${NETWORK}`, LOCKFILE, NETWORK, QUOTED, TSC]) {
      const ui = describeBuildFailure(`Build Failed\n\n${excerpt}`, {
        failedStep: 'build',
        failureClass: 'unknown',
      });
      if (ui.failureClass === 'author') {
        expect(classifyReviewBuildFailure(cb('build', 'Failed', excerpt)).cause).toBe('app');
      }
    }
    // POSITIVE CONTROL: the loop above did compare at least one author verdict.
    expect(
      describeBuildFailure(`Build Failed\n\n${PRECHECK}\n${NETWORK}`, {
        failedStep: 'build',
        failureClass: 'unknown',
      }).failureClass
    ).toBe('author');
  });
});

describe('reviewBuildFailureOutcome — the retry policy and its bound', () => {
  const NOW = new Date('2026-12-02T12:00:00.000Z');
  const platform = classifyReviewBuildFailure({ kind: 'stalled' });
  const app = classifyReviewBuildFailure(cb('validate', 'Failed'));
  const scan = classifyReviewBuildFailure(cb('scan'));

  it('the bound is three builds: the first and two retries, 2 and 10 minutes apart', () => {
    expect(REVIEW_BUILD_MAX_ATTEMPTS).toBe(3);
    expect(REVIEW_BUILD_RETRY_DELAYS_MS).toEqual([120_000, 600_000]);
  });

  it.each([
    [1, { next: 'retry', attempt: 2, retryAt: new Date('2026-12-02T12:02:00.000Z') }],
    [2, { next: 'retry', attempt: 3, retryAt: new Date('2026-12-02T12:10:00.000Z') }],
    [3, { next: 'needs-attention' }],
    [4, { next: 'needs-attention' }],
  ])('platform failure of attempt %i (automatic) → %o', (attempt, outcome) => {
    expect(
      reviewBuildFailureOutcome({ classification: platform, attempt, automatic: true, now: NOW })
    ).toEqual(outcome);
  });

  it("the app's own failure is never retried, whatever the attempt", () => {
    for (const attempt of [1, 2, 3]) {
      expect(
        reviewBuildFailureOutcome({ classification: app, attempt, automatic: true, now: NOW })
      ).toEqual({ next: 'build-failed' });
    }
  });

  it("a moderator's own build is not retried: it goes straight to the moderator", () => {
    expect(
      reviewBuildFailureOutcome({
        classification: platform,
        attempt: 1,
        automatic: false,
        now: NOW,
      })
    ).toEqual({ next: 'needs-attention' });
  });

  it('a non-retryable unknown (a scan finding) goes straight to moderators', () => {
    expect(
      reviewBuildFailureOutcome({ classification: scan, attempt: 1, automatic: true, now: NOW })
    ).toEqual({ next: 'needs-attention' });
  });

  it('a missing or nonsense attempt number counts as the first', () => {
    for (const attempt of [0, -1, Number.NaN, 1.5]) {
      expect(
        reviewBuildFailureOutcome({ classification: platform, attempt, automatic: true, now: NOW })
      ).toMatchObject({ next: 'retry', attempt: 2 });
    }
  });
});

describe('redactBuildFailureExcerpt — what may be stored and shown', () => {
  it('keeps the actionable lines, removes credentials and internal hosts', () => {
    const raw = [
      'npm error Missing: left-pad@1.3.0 from lock file',
      'npm error request to http://registry-proxy.npm.svc.cluster.local:4873/left-pad failed',
      'GET https://example.com/x?token=s3cr3t-value&page=2',
      'Authorization: Bearer abcdefghijklmnop1234',
      'connect 10.42.7.19:443 refused; also 192.168.1.4 and 172.20.0.3 and 100.100.1.1',
      'peer build-cache.internal answered',
    ].join('\n');
    const out = redactBuildFailureExcerpt(raw) as string;
    expect(out).toContain('npm error Missing: left-pad@1.3.0 from lock file');
    for (const leaked of [
      'svc.cluster.local',
      'registry-proxy',
      's3cr3t-value',
      'abcdefghijklmnop1234',
      '10.42.7.19',
      '192.168.1.4',
      '172.20.0.3',
      '100.100.1.1',
      'build-cache.internal',
    ]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain('token=[redacted]');
    expect(out).toContain(INTERNAL_HOST_PLACEHOLDER);
    // A public address and a public host are not internal.
    expect(redactBuildFailureExcerpt('fetch https://registry.npmjs.org from 8.8.8.8')).toBe(
      'fetch https://registry.npmjs.org from 8.8.8.8'
    );
  });

  it('removes a host the caller names (the platform’s own service host), any case', () => {
    expect(
      redactBuildFailureExcerpt('clone from GIT.Platform.Example failed', {
        hosts: ['git.platform.example'],
      })
    ).toBe(`clone from ${INTERNAL_HOST_PLACEHOLDER} failed`);
  });

  it('keeps the sanitizer guarantees: escapes stripped, nothing usable → undefined', () => {
    const ESC = String.fromCharCode(0x1b);
    expect(redactBuildFailureExcerpt(`${ESC}[31mnpm error x${ESC}[0m`)).toBe('npm error x');
    expect(redactBuildFailureExcerpt('   ')).toBeUndefined();
    expect(redactBuildFailureExcerpt(42)).toBeUndefined();
  });

  // Container-sandbox details an author's own build script can print into its log. Expected
  // outputs are pinned literally, whole-string.
  const CONTAINER_ID = '0123456789abcdef'.repeat(4);

  it('removes cgroup paths, build pod names, platform env names and uid from npm output', () => {
    const raw = [
      'npm error code 1',
      'npm error path /workspace/source',
      'npm error command failed',
      'npm error cwd=/workspace/source host=abc123-1a2b3c4d-9f8e7d-build-pod uid=0',
      'npm error cgroup=0::/kubepods.slice/kubepods-besteffort.slice/' +
        'kubepods-besteffort-pod1a2b3c4d_5e6f_7a8b_9c0d_1e2f3a4b5c6d.slice/' +
        `cri-containerd-${CONTAINER_ID}.scope|netif=lo,eth0`,
      'npm error envkeys=KUBERNETES_SERVICE_PORT,KUBERNETES_PORT,HOSTNAME,HOME,' +
        'TEKTON_RESULTS_DIR,FOO_SERVICE_HOST,FOO_PORT_80_TCP_ADDR,PATH',
      'npm error retried on abc123-1a2b3c4d-9f8e7d-push-pod-retry2',
    ].join('\n');
    expect(redactBuildFailureExcerpt(raw)).toBe(
      [
        'npm error code 1',
        'npm error path /workspace/source',
        'npm error command failed',
        'npm error cwd=/workspace/source host=<build-host> uid=<redacted>',
        'npm error cgroup=<cgroup>|netif=lo,eth0',
        'npm error envkeys=<platform-env>,<platform-env>,HOSTNAME,HOME,' +
          '<platform-env>,FOO_SERVICE_HOST,FOO_PORT_80_TCP_ADDR,PATH',
        'npm error retried on <build-host>',
      ].join('\n')
    );
  });

  it('removes each container id shape and a /kubepods path, nothing around them', () => {
    expect(redactBuildFailureExcerpt(`npm error at /crio-${CONTAINER_ID}.scope end`)).toBe(
      'npm error at /<cgroup> end'
    );
    expect(
      redactBuildFailureExcerpt(`npm error at /system.slice/docker-${CONTAINER_ID}.scope`)
    ).toBe('npm error at /system.slice/<cgroup>');
    expect(redactBuildFailureExcerpt(`npm error id "cri-containerd-${CONTAINER_ID}"`)).toBe(
      'npm error id "<cgroup>"'
    );
    expect(
      redactBuildFailureExcerpt(
        `npm error cgroup "/kubepods/besteffort/pod1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d/x"`
      )
    ).toBe('npm error cgroup "<cgroup>"');
  });

  it('removes a pod UID after pod / pods/, in either separator, outside a cgroup token', () => {
    expect(
      redactBuildFailureExcerpt(
        [
          'npm error stat /var/lib/kubelet/pods/1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d/volumes failed',
          'npm error slice pod1a2b3c4d_5e6f_7a8b_9c0d_1e2f3a4b5c6d',
          'npm error name pod-1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d',
          'npm error name pod_1a2b3c4d_5e6f_7a8b_9c0d_1e2f3a4b5c6d',
        ].join('\n')
      )
    ).toBe(
      [
        'npm error stat /var/lib/kubelet/pods/<uid>/volumes failed',
        'npm error slice pod<uid>',
        'npm error name pod-<uid>',
        'npm error name pod_<uid>',
      ].join('\n')
    );
  });

  it('removes the sandbox details from compiler / bundler / node error shapes', () => {
    const raw = [
      'src/index.ts(1,1): error TS2322: host=abc-review-demo-1a2b3c4d-9f8e7d-build-pod',
      'src/index.ts(1,1): error TS2322: envkeys=HOME,PATH,KUBERNETES_SERVICE_HOST,KUBERNETES_PORT_443_TCP_ADDR',
      'src/index.ts(1,1): error TS2322: id=uid=0(root) gid=0(root) groups=0(root),1(bin)',
      'X [ERROR] Could not resolve "x-abc-review-demo-1a2b3c4d-9f8e7d-build-pod"',
      "Error: Cannot find module './x-abc-review-demo-1a2b3c4d-9f8e7d-build-pod-uid0-0____'",
    ].join('\n');
    expect(redactBuildFailureExcerpt(raw)).toBe(
      [
        'src/index.ts(1,1): error TS2322: host=<build-host>',
        'src/index.ts(1,1): error TS2322: envkeys=HOME,PATH,<platform-env>,<platform-env>',
        'src/index.ts(1,1): error TS2322: id=uid=<redacted> gid=<redacted> groups=<redacted>',
        'X [ERROR] Could not resolve "<build-host>"',
        "Error: Cannot find module './<build-host>____'",
      ].join('\n')
    );
  });

  it('removes a build pod name for every task', () => {
    const tasks = ['clone', 'scan', 'validate-manifest', 'publish', 'callback'];
    expect(
      redactBuildFailureExcerpt(
        tasks.map((t) => `npm error on abc123-1a2b3c4d-9f8e7d-${t}-pod`).join('\n')
      )
    ).toBe(tasks.map(() => 'npm error on <build-host>').join('\n'));
  });

  it('keeps an esbuild resolve error of a crio-* package classified as the app’s own', () => {
    const raw = 'X [ERROR] Could not resolve "crio-utils" from "src/a.ts"';
    const excerpt = redactBuildFailureExcerpt(raw);
    expect(excerpt).toBe(raw);
    expect(
      classifyReviewBuildFailure({
        kind: 'callback',
        failedStep: 'build',
        failedReason: 'Failed',
        excerpt,
      })
    ).toEqual({ cause: 'app', retryable: false, rule: 'build-app-pattern' });
  });

  it('leaves ordinary npm / vite / tsc error text unchanged (negative control)', () => {
    const raw = [
      '> my-app@1.0.0 build',
      '> tsc -b && vite build',
      'npm error code ERESOLVE',
      'npm error ERESOLVE unable to resolve dependency tree',
      'npm error Found: react@18.2.0',
      'npm error peer react@"^17.0.0" from some-ui-kit@2.1.0',
      '[vite]: Rollup failed to resolve import "@/components/Button" from "/workspace/source/src/App.tsx".',
      'error during build:',
      "Error: ENOENT: no such file or directory, open '/tmp/build-cache/3f2a9c1e-8b7d-4e6f-a1b2-c3d4e5f6a7b8.json'",
      'Error: Missing env var VITE_API_URL (set NODE_OPTIONS and API_PORT in .env.production)',
      "src/main.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      'npm error notarget No matching version found for podium@^9.0.0.',
      'npm error 404 Not Found - GET https://registry.npmjs.org/ci-build-podman - Not found',
      'npm error 404 Not Found - GET https://registry.npmjs.org/my-push-pod - Not found',
      'X [ERROR] Could not resolve "kubepods-helper" from "src/a.ts"',
      'Error: Missing required env var API_SERVICE_HOST',
      'VITE_BACKEND_SERVICE_PORT is not set; myKUBERNETES_FLAG=1',
      'npm error A complete log of this run can be found in: /root/.npm/_logs/2026-01-01T00_00_00_000Z-debug-0.log',
    ].join('\n');
    expect(redactBuildFailureExcerpt(raw)).toBe(raw);
  });

  it('stays within the length cap when placeholders are longer than what they replace', () => {
    const out = redactBuildFailureExcerpt('uid=0\n'.repeat(1000)) as string;
    expect(out.length).toBe(MAX_BUILD_FAILURE_REASON_CHARS);
    expect(out.endsWith(BUILD_FAILURE_TRUNCATION_MARKER)).toBe(true);
    expect(out.startsWith('uid=<redacted>\nuid=<redacted>\n')).toBe(true);
  });

  it('redacts before it cuts: no fragment of a token survives at the boundary', () => {
    const raw = `${'x'.repeat(2950)} /docker-${CONTAINER_ID}.scope ${'y'.repeat(100)}`;
    expect(redactBuildFailureExcerpt(raw)).toBe(
      `${'x'.repeat(2950)} /<cgroup> ${'y'.repeat(23)}\n... [truncated]`
    );
  });

  it('never cuts through the middle of a placeholder', () => {
    const raw = `${'x'.repeat(2980)} KUBERNETES_PORT ${'y'.repeat(100)}`;
    expect(redactBuildFailureExcerpt(raw)).toBe(`${'x'.repeat(2980)}\n... [truncated]`);
  });

  it('the build callback’s stored deploy_detail takes the same redaction', () => {
    expect(
      buildFailureDeployDetail(
        'failed',
        'npm error host=abc123-1a2b3c4d-9f8e7d-build-pod uid=0 KUBERNETES_PORT'
      )
    ).toBe('Build failed\n\nnpm error host=<build-host> uid=<redacted> <platform-env>');
  });
});

/**
 * What an AUTHOR is told about a pending version's build check, on every author surface (history,
 * CLI, App Assistant). Only the app's own failure is theirs, and only then is the excerpt shown.
 */

const AUTHOR_SHA = 'd'.repeat(40);
const EXCERPT = 'npm error Missing: left-pad@1.3.0 from lock file';
const pending = (deployState: string | null, detail: Record<string, unknown> | null) => ({
  status: 'pending',
  deployState,
  deployDetail: detail ? JSON.stringify(detail) : null,
});

describe('reviewBuildAuthorView', () => {
  it("the app's own failure: failed, the step and the excerpt, and what to do", () => {
    expect(
      reviewBuildAuthorView(
        pending('preview-build-failed', {
          buildFailure: { cause: 'app', failedStep: 'build', excerpt: EXCERPT },
        })
      )
    ).toEqual({
      state: 'failed',
      headline: 'The build failed — a fix is needed in your app',
      guidance: REVIEW_BUILD_FAILED_GUIDANCE,
      failedStepLabel: 'build',
      excerpt: EXCERPT,
    });
  });

  it('a platform failure shown to moderators reads as "checking", without its log, never as theirs', () => {
    const view = reviewBuildAuthorView(
      pending('preview-failed', { buildFailure: { cause: 'platform', excerpt: 'ECONNRESET' } })
    );
    expect(view).toMatchObject({
      state: 'checking',
      guidance: REVIEW_BUILD_PLATFORM_GUIDANCE,
      excerpt: null,
      failedStepLabel: null,
    });
  });

  it.each([
    ['queued', 'preview-queued', null],
    ['building', 'preview-building', { sha: AUTHOR_SHA }],
    ['retrying', 'preview-retrying', { buildFailure: { cause: 'unknown', excerpt: 'x' } }],
    ['deferred to the next day', null, { deferredUntil: '2026-12-03T00:00:00.000Z' }],
    ['no build yet', null, null],
  ])('%s → checking', (_label, state, detail) => {
    expect(reviewBuildAuthorView(pending(state, detail))).toMatchObject({
      state: 'checking',
      guidance: REVIEW_BUILD_CHECKING_GUIDANCE,
      excerpt: null,
    });
  });

  it('a passed build → passed (whatever the preview did after)', () => {
    expect(reviewBuildAuthorView(pending('preview-live', null))?.state).toBe('passed');
    expect(
      reviewBuildAuthorView(
        pending('preview-failed', { verifiedSha: AUTHOR_SHA, error: 'deploy failed' })
      )?.state
    ).toBe('passed');
  });

  it('a decided request has no build check', () => {
    for (const status of ['approved', 'rejected', 'withdrawn']) {
      expect(
        reviewBuildAuthorView({ status, deployState: 'preview-build-failed', deployDetail: null })
      ).toBeNull();
    }
  });
});
