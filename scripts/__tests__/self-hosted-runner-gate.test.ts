import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// This repo is public: a job on a self-hosted runner executes whatever the triggering commit
// contains, so fork PRs and bot branches must never land on one. Every job naming the
// self-hosted label must use exactly this gate.
const SELF_HOSTED = 'civitai-dc';
// A workflow whose dispatch declares a `runner` input (auto|dc) may let a dispatch with runner=dc
// past the CIVITAI_DC_OFF kill switch; nothing else gets past it.
const KILL_SWITCH = "vars.CIVITAI_DC_OFF != 'true'";
const DISPATCH_OVERRIDE =
  "(vars.CIVITAI_DC_OFF != 'true' || (github.event_name == 'workflow_dispatch' && inputs.runner == 'dc'))";
// Who is trusted: a push or dispatch in this repo by a person, or a same-repo pull_request by an
// owner or member, never a bot. The civitai-dc gate is this plus the kill switch; the private ghcr
// mirror's credentials are exactly this, on any runner, so a fork's or bot's token never meets the
// private package.
const BOT_FREE =
  "!endsWith(github.actor, '[bot]') && !endsWith(github.event.pull_request.user.login || '', '[bot]') && " +
  "(github.event_name == 'push' || github.event_name == 'workflow_dispatch' || " +
  "(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && " +
  "(github.event.pull_request.author_association == 'OWNER' || github.event.pull_request.author_association == 'MEMBER')))";
const TRUST = "github.repository == 'civitai/civitai' && " + BOT_FREE;
// The ghcr mirror also trusts github-actions[bot]: the full-ci label and the main batches start
// lint.yml by workflow_dispatch with the workflow's own token, so their actor is that bot. Only a
// workflow already running in this repo can act as it (no pull_request_target or workflow_run here,
// and a dispatch needs a ref in this repo), and the token it lends is that run's read-only one.
// Every other bot (dependabot, renovate) still gets Docker Hub and no login. The civitai-dc gate
// keeps BOT_FREE unchanged.
const MIRROR_TRUST = TRUST.replace(
  "!endsWith(github.actor, '[bot]')",
  "(github.actor == 'github-actions[bot]' || !endsWith(github.actor, '[bot]'))"
);
const gate = (fallback: string, override = false) =>
  "${{ github.repository == 'civitai/civitai' && " +
  (override ? DISPATCH_OVERRIDE : KILL_SWITCH) +
  ' && ' +
  BOT_FREE +
  ` && '${SELF_HOSTED}' || '${fallback}' }}`;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW_DIR = path.resolve(HERE, '../../.github/workflows');

type Job = {
  if?: string;
  'runs-on'?: unknown;
  permissions?: unknown;
  services?: Record<string, Service>;
  env?: Record<string, string>;
};
type Workflow = {
  on?:
    | string
    | string[]
    | {
        workflow_dispatch?: {
          inputs?: Record<string, { type?: string; options?: string[] }>;
        } | null;
        [trigger: string]: unknown;
      };
  permissions?: unknown;
  jobs?: Record<string, Job>;
};

const triggersOf = (on: Workflow['on']) =>
  typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});

const workflows = readdirSync(WORKFLOW_DIR)
  .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
  .map((file) => ({
    file,
    doc: parse(readFileSync(path.join(WORKFLOW_DIR, file), 'utf8')) as Workflow,
  }));

const selfHostedJobs = workflows.flatMap(({ file, doc }) =>
  Object.entries(doc.jobs ?? {})
    .filter(([, job]) => JSON.stringify(job['runs-on'] ?? '').includes(SELF_HOSTED))
    .map(([name, job]) => ({
      file,
      name,
      job,
      runsOn: job['runs-on'],
      triggers: triggersOf(doc.on),
      runnerInput:
        typeof doc.on === 'object' && !Array.isArray(doc.on)
          ? doc.on.workflow_dispatch?.inputs?.runner
          : undefined,
      workflowPermissions: doc.permissions,
    }))
);

// Evaluates the gate the way the Actions expression engine does for this subset: property
// lookups on a missing object give null, `==`/`!=` compare, and `&&`/`||` return an operand.
function evaluate(
  expr: string,
  ctx: { github: unknown; vars: Record<string, string>; inputs?: Record<string, string> }
) {
  const endsWith = (s: unknown, suffix: string) =>
    String(s ?? '')
      .toLowerCase()
      .endsWith(suffix.toLowerCase());
  const body = expr
    .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replace(/\b(github(?:\.[\w-]+)+)\.\*\.([\w-]+)/g, "names($1, '$2')")
    .replace(/!=/g, '!==')
    .replace(/(?<![!=])==(?!=)/g, '===')
    .replace(
      /\b(github|vars|inputs)((?:\.[\w-]+)+)/g,
      (_, root: string, rest: string) => `(${root}${rest.replace(/\./g, '?.')} ?? null)`
    );
  const format = (template: string, ...args: unknown[]) =>
    template.replace(/\{\{|\}\}|\{(\d+)\}/g, (m, i?: string) =>
      i === undefined ? m[0] : String(args[Number(i)])
    );
  const names = (list: unknown, key: string) =>
    Array.isArray(list) ? list.map((x: Record<string, unknown>) => x[key]) : [];
  const contains = (haystack: unknown, needle: string) =>
    Array.isArray(haystack) ? haystack.includes(needle) : String(haystack ?? '').includes(needle);
  const startsWith = (s: unknown, prefix: string) => String(s ?? '').startsWith(prefix);
  return new Function(
    'github',
    'vars',
    'inputs',
    'endsWith',
    'fromJSON',
    'format',
    'names',
    'contains',
    'startsWith',
    `return (${body});`
  )(
    ctx.github,
    ctx.vars,
    ctx.inputs ?? {},
    endsWith,
    JSON.parse,
    format,
    names,
    contains,
    startsWith
  ) as string;
}

type Service = { image?: unknown; credentials?: unknown };

// The condition part of a gate: what decides civitai-dc, without the two runner labels.
const conditionOf = (runsOn: string) =>
  runsOn.replace(/^\$\{\{ /, '').replace(/ && 'civitai-dc' \|\| '[^']+' \}\}$/, '');
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The one shape a service may log in with, on any runner: the whole credentials mapping switches on
// TRUST, to the job's own github.token for a trusted run and to an empty mapping (no login)
// otherwise. Not a username and password each switching to '': the workflow schema types both as
// non-empty strings and fails the job at setup when one evaluates empty.
const credentialsOn = (cond: string) =>
  `\${{ ${cond} && fromJSON(format('{{"username":"{0}","password":"{1}"}}', github.actor, github.token)) || fromJSON('{}') }}`;

// A credentialed service on any runner: packages: read, credentials switching as a whole on TRUST,
// and an image that is the ghcr mirror on TRUST, else Docker Hub at the same digest. An untrusted run
// (a fork PR, a bot other than github-actions[bot]) gets no credentials and Docker Hub's copy, so a
// fork's token never meets the private package. Hosted runners pull the mirror too: Docker Hub
// rate-limits their anonymous pulls as well (every hosted run 429'd while CIVITAI_DC_OFF was on).
function serviceViolations(job: Job, scrubbed: Job = structuredClone(job)): string[] {
  const cond = MIRROR_TRUST;
  const found: string[] = [];
  for (const [name, svc] of Object.entries(scrubbed.services ?? {})) {
    if (svc.credentials === undefined) continue;
    if ((job.permissions as Record<string, string> | undefined)?.packages !== 'read')
      found.push(`${name}: credentials without packages: read`);
    if (svc.credentials !== credentialsOn(cond)) {
      found.push(`${name}: credentials do not switch as a whole on the trust condition`);
      continue;
    }
    const image = new RegExp(
      `^\\$\\{\\{ ${escapeRegExp(
        cond
      )} && 'ghcr\\.io/civitai/[\\w.-]+:[\\w.-]+@(sha256:[0-9a-f]{64})' \\|\\| '(?!ghcr\\.io/)[\\w./-]+:[\\w.-]+@(sha256:[0-9a-f]{64})' \\}\\}$`
    ).exec(String(svc.image));
    if (!image || image[1] !== image[2])
      found.push(`${name}: image not ghcr on the trust condition, else Docker Hub, same digest`);
    delete svc.credentials;
  }
  return found;
}

// What a civitai-dc job may not carry: a write permission, or any token or secret beyond its own
// read-only github.token in a service's credentials for the private ghcr mirror.
function tokenViolations(job: Job): string[] {
  const found: string[] = [];
  if (JSON.stringify(job.permissions ?? {}).includes('write')) found.push('write permission');
  const scrubbed = structuredClone(job);
  found.push(...serviceViolations(job, scrubbed));
  if (/secrets\.|github\.token/.test(JSON.stringify(scrubbed))) found.push('token or secret');
  return found;
}

const repo = 'civitai/civitai';
const pr = (
  headRepo: string | null,
  author = 'someone',
  actor = author,
  association = 'MEMBER'
) => ({
  repository: repo,
  event_name: 'pull_request',
  actor,
  event: {
    pull_request: {
      user: { login: author },
      author_association: association,
      head: { repo: headRepo === null ? null : { full_name: headRepo } },
    },
  },
});

describe('self-hosted runner gate', () => {
  it('finds the jobs it guards', () => {
    expect(selfHostedJobs.length).toBeGreaterThan(0);
  });

  it.each(selfHostedJobs)('$file → $name uses the fork-safe gate', ({ runsOn, runnerInput }) => {
    expect(typeof runsOn).toBe('string');
    const fallback = /\|\| '([^']+)' \}\}$/.exec(runsOn as string)?.[1] ?? '';
    expect(fallback).toMatch(/^ubuntu-/);
    expect(runsOn).toBe(gate(fallback, runnerInput !== undefined));
  });

  // The override reads inputs.runner, which only a dispatch sets: as a choice of exactly
  // auto|dc, a typo cannot silently mean "kill switch ignored".
  it.each(selfHostedJobs.filter((j) => j.runnerInput !== undefined))(
    '$file declares runner as a choice of auto or dc',
    ({ runnerInput }) => {
      expect(runnerInput).toMatchObject({
        type: 'choice',
        default: 'auto',
        options: ['auto', 'dc'],
      });
    }
  );

  it('lets a lint.yml dispatch reach civitai-dc while the kill switch is on', () => {
    const unit = selfHostedJobs.find((j) => j.file === 'lint.yml' && j.name === 'unit');
    expect(unit?.runsOn).toBe(gate('ubuntu-latest', true));
  });

  it.each(selfHostedJobs)(
    '$file → $name is in a workflow with no privileged trigger',
    ({ triggers }) => {
      expect(triggers).not.toContain('pull_request_target');
      expect(triggers).not.toContain('workflow_run');
    }
  );

  // A runner whose lifetime is not ours to guarantee must not hold a write token or a secret.
  it.each(selfHostedJobs)(
    '$file → $name holds no write permission and no secret',
    ({ job, workflowPermissions }) => {
      expect(workflowPermissions).toBeDefined();
      expect(JSON.stringify(workflowPermissions)).not.toMatch(/write/);
      expect(tokenViolations(job)).toEqual([]);
    }
  );

  const credentialedJobs = workflows.flatMap(({ file, doc }) =>
    Object.entries(doc.jobs ?? {})
      .filter(([, job]) => Object.values(job.services ?? {}).some((s) => s.credentials))
      .map(([name, job]) => ({ file, name, job }))
  );

  it('logs in to a registry from the jobs that pull the ghcr mirror', () => {
    expect(credentialedJobs.map((j) => `${j.file} → ${j.name}`)).toEqual(
      expect.arrayContaining([
        'lint.yml → unit',
        'lint.yml → related-tests',
        'apps.yml → apps',
        'trpc-server-parity.yml → parity',
      ])
    );
  });

  it.each(credentialedJobs)('$file → $name logs in only in the trusted shape', ({ job }) => {
    expect(serviceViolations(job)).toEqual([]);
  });

  const unit = selfHostedJobs.find((j) => j.file === 'lint.yml' && j.name === 'unit');
  const unitJob = unit?.job as Job;
  const unitRunsOn = unit?.runsOn as string;

  // The runner logs in to ghcr.io with the job's token by itself for any ghcr.io service or
  // container image that has no credentials, so a ghcr.io image must sit behind the trusted
  // credentials, and no job container may name one.
  it('pulls a ghcr.io image only behind the trusted credentials', () => {
    const bare = workflows.flatMap(({ file, doc }) =>
      Object.entries(doc.jobs ?? {}).flatMap(([name, job]) => [
        ...(JSON.stringify((job as { container?: unknown }).container ?? '').includes('ghcr.io')
          ? [`${file} → ${name} → container`]
          : []),
        ...Object.entries(job.services ?? {})
          .filter(([, s]) => String(s.image).includes('ghcr.io') && !s.credentials)
          .map(([svc]) => `${file} → ${name} → ${svc}`),
      ])
    );
    expect(bare).toEqual([]);
  });

  it('names no ghcr.io image on the untrusted branch of any service', () => {
    const hostedBranch = (image: unknown) =>
      /\|\| '([^']+)' \}\}$/.exec(String(image))?.[1] ?? String(image);
    const ghcrOnHosted = workflows
      .flatMap(({ file, doc }) =>
        Object.entries(doc.jobs ?? {}).map(([name, job]) => ({ file, name, job }))
      )
      .flatMap(({ file, name, job }) =>
        Object.entries((job as Job).services ?? {})
          .filter(([, s]) => hostedBranch(s.image).startsWith('ghcr.io/'))
          .map(([svc]) => `${file} → ${name} → ${svc}`)
      );
    expect(ghcrOnHosted).toEqual([]);
  });

  it('lint.yml unit pulls both services from the ghcr mirror on civitai-dc', () => {
    expect(Object.values(unitJob.services ?? {}).filter((s) => s.credentials)).toHaveLength(2);
  });

  it('unit-verify re-runs on the images unit pulls on hosted runners', () => {
    const verify = workflows.find((w) => w.file === 'lint.yml')?.doc.jobs?.['unit-verify'] as Job;
    const fallbacks = Object.fromEntries(
      Object.entries(unitJob.services ?? {}).map(([name, s]) => [
        name,
        /\|\| '([^']+)' \}\}$/.exec(String(s.image))?.[1],
      ])
    );
    expect(
      Object.fromEntries(Object.entries(verify.services ?? {}).map(([n, s]) => [n, s.image]))
    ).toEqual(fallbacks);
  });

  const redis = (j: Job) => j.services!.redis;
  const dcCond = () => MIRROR_TRUST;
  // Each mutant is one way a future edit could hand the token to a hosted run or a broader one, or
  // fail every hosted run at setup.
  const mutants: Array<[string, (job: Job) => void]> = [
    [
      'unconditional credentials',
      (j) =>
        (redis(
          j
        ).credentials = `\${{ fromJSON(format('{{"username":"{0}","password":"{1}"}}', github.actor, github.token)) }}`),
    ],
    [
      'credentials whose condition drops the fork check',
      (j) =>
        (redis(j).credentials = credentialsOn(
          dcCond().replace(
            'github.event.pull_request.head.repo.full_name == github.repository && ',
            ''
          )
        )),
    ],
    [
      'credentials that switch on the runner instead of trust',
      (j) => (redis(j).credentials = credentialsOn(conditionOf(unitRunsOn))),
    ],
    [
      'secrets.GITHUB_TOKEN in place of github.token',
      (j) =>
        (redis(j).credentials = credentialsOn(dcCond()).replace(
          'github.token',
          'secrets.GITHUB_TOKEN'
        )),
    ],
    [
      'a username and password that evaluate to empty strings on hosted runs',
      (j) =>
        (redis(j).credentials = {
          username: `\${{ ${dcCond()} && github.actor || '' }}`,
          password: `\${{ ${dcCond()} && github.token || '' }}`,
        }),
    ],
    [
      'credentials that trust every bot, not only github-actions[bot]',
      (j) =>
        (redis(j).credentials = credentialsOn(
          dcCond().replace(
            "(github.actor == 'github-actions[bot]' || !endsWith(github.actor, '[bot]'))",
            'true'
          )
        )),
    ],
    ['the token in the job env', (j) => (j.env = { ...j.env, GH_TOKEN: '${{ github.token }}' })],
    ['packages: write', (j) => (j.permissions = { contents: 'read', packages: 'write' })],
    ['no packages: read', (j) => (j.permissions = { contents: 'read' })],
    [
      'an unconditional ghcr image',
      (j) => (redis(j).image = String(redis(j).image).replace(/^.* && '(ghcr[^']+)'.*$/, '$1')),
    ],
    [
      'a ghcr image pinned by tag only',
      (j) =>
        (redis(j).image = String(redis(j).image).replace(/@sha256:[0-9a-f]{64}(?=' \|\|)/, '')),
    ],
    [
      'a ghcr.io fallback at the same digest',
      (j) =>
        (redis(j).image = String(redis(j).image).replace(
          /\|\| '[^']+@(sha256:[0-9a-f]{64})' \}\}$/,
          (_m, digest: string) => `|| 'ghcr.io/civitai/redis:7@${digest}' }}`
        )),
    ],
    [
      'a Docker Hub fallback on another digest',
      (j) =>
        (redis(j).image = String(redis(j).image).replace(
          /[0-9a-f]{64}(?=' \}\}$)/,
          '0'.repeat(64)
        )),
    ],
  ];

  it.each(mutants)('rejects %s', (_label, mutate) => {
    const job = structuredClone(unitJob);
    mutate(job);
    expect(JSON.stringify(job)).not.toBe(JSON.stringify(unitJob));
    expect(tokenViolations(job)).not.toEqual([]);
  });

  const cases: Array<[string, unknown, Record<string, string>, string]> = [
    ['fork pull_request', pr('someone/civitai'), {}, 'ubuntu-latest'],
    ['pull_request whose fork was deleted', pr(null), {}, 'ubuntu-latest'],
    ['same-repo pull_request', pr(repo), {}, SELF_HOSTED],
    [
      'same-repo pull_request by an outside collaborator',
      pr(repo, 'someone', 'someone', 'COLLABORATOR'),
      {},
      'ubuntu-latest',
    ],
    [
      'same-repo pull_request by an owner',
      pr(repo, 'someone', 'someone', 'OWNER'),
      {},
      SELF_HOSTED,
    ],
    ['dependabot pull_request', pr(repo, 'dependabot[bot]'), {}, 'ubuntu-latest'],
    ['renovate pull_request', pr(repo, 'renovate[bot]'), {}, 'ubuntu-latest'],
    [
      'a person pushing to a bot pull_request',
      pr(repo, 'renovate[bot]', 'someone'),
      {},
      'ubuntu-latest',
    ],
    [
      'push by a bot',
      { repository: repo, event_name: 'push', actor: 'renovate[bot]', event: {} },
      {},
      'ubuntu-latest',
    ],
    ['push', { repository: repo, event_name: 'push', event: {} }, {}, SELF_HOSTED],
    [
      'workflow_dispatch',
      { repository: repo, event_name: 'workflow_dispatch', event: {} },
      {},
      SELF_HOSTED,
    ],
    [
      'pull_request_target',
      { repository: repo, event_name: 'pull_request_target', event: {} },
      {},
      'ubuntu-latest',
    ],
    [
      'push inside a fork',
      { repository: 'someone/civitai', event_name: 'push', event: {} },
      {},
      'ubuntu-latest',
    ],
    [
      'kill switch on',
      { repository: repo, event_name: 'push', event: {} },
      { CIVITAI_DC_OFF: 'true' },
      'ubuntu-latest',
    ],
  ];

  it.each(cases)('%s', (_label, github, vars, expected) => {
    expect(evaluate(gate('ubuntu-latest'), { github, vars })).toBe(expected);
    // With no runner=dc, the override gate decides every case the same way.
    expect(evaluate(gate('ubuntu-latest', true), { github, vars })).toBe(expected);
    expect(
      evaluate(gate('ubuntu-latest', true), { github, vars, inputs: { runner: 'auto' } })
    ).toBe(expected);
  });

  const labelled = (headRepo: string | null) => {
    const github = pr(headRepo);
    return {
      ...github,
      event: { pull_request: { ...github.event.pull_request, labels: [{ name: 'full-ci' }] } },
    };
  };
  // The unit shards never run on a pull_request event, labelled or not: the `full-ci` label runs
  // them through full-ci.yml's dispatch, once (lint.yml header). The dispatch cases are the
  // positive control: the same evaluation that reads false for every PR reads true there.
  it.each([
    ['a same-repo', repo],
    ['a fork', 'someone/civitai'],
    ['a deleted fork', null],
  ] as const)('unit does not run on %s pull_request labelled full-ci', (_label, headRepo) => {
    expect(evaluate(String(unitJob.if), { github: labelled(headRepo), vars: {} })).toBe(false);
    expect(evaluate(String(unitJob.if), { github: pr(headRepo), vars: {} })).toBe(false);
  });
  it.each<[string, Record<string, string>]>([
    ['the full-ci dispatch', { only: 'all', skip_passed: 'true' }],
    ['the batch dispatch', { only: 'unit' }],
    ['a one-shard dispatch', { only: 'unit-3' }],
  ])('unit runs on %s', (_label, inputs) => {
    const github = { repository: repo, event_name: 'workflow_dispatch', event: {} };
    expect(evaluate(String(unitJob.if), { github, vars: {}, inputs })).toBe(true);
  });
  it('unit does not run on a push', () => {
    const github = { repository: repo, event_name: 'push', event: {} };
    expect(evaluate(String(unitJob.if), { github, vars: {} })).toBe(false);
  });

  const off = { CIVITAI_DC_OFF: 'true' };
  const dispatch = (actor = 'someone', repository = repo) => ({
    repository,
    event_name: 'workflow_dispatch',
    actor,
    event: {},
  });
  // `inputs` is empty on every event but a dispatch; these give the other events runner=dc anyway,
  // so dropping the event_name check from the override turns the same-repo pull_request and push
  // cases red.
  const overrideCases: Array<[string, unknown, Record<string, string>, string]> = [
    ['dispatch with runner=dc, kill switch on', dispatch(), off, SELF_HOSTED],
    ['dispatch with runner=dc, kill switch off', dispatch(), {}, SELF_HOSTED],
    [
      'dispatch by a bot with runner=dc, kill switch on',
      dispatch('renovate[bot]'),
      off,
      'ubuntu-latest',
    ],
    [
      'dispatch in a fork with runner=dc, kill switch on',
      dispatch('someone', 'someone/civitai'),
      off,
      'ubuntu-latest',
    ],
    ['same-repo pull_request with runner=dc, kill switch on', pr(repo), off, 'ubuntu-latest'],
    ['fork pull_request with runner=dc', pr('someone/civitai'), {}, 'ubuntu-latest'],
    [
      'push with runner=dc, kill switch on',
      { repository: repo, event_name: 'push', event: {} },
      off,
      'ubuntu-latest',
    ],
    [
      'pull_request_target with runner=dc, kill switch on',
      { repository: repo, event_name: 'pull_request_target', event: {} },
      off,
      'ubuntu-latest',
    ],
  ];

  it.each(overrideCases)('%s', (_label, github, vars, expected) => {
    expect(evaluate(gate('ubuntu-latest', true), { github, vars, inputs: { runner: 'dc' } })).toBe(
      expected
    );
  });

  // The registry and the credentials follow trust, on any runner: a trusted run pulls the ghcr mirror
  // with its token even on a hosted runner (kill switch on), an untrusted one pulls Docker Hub with no
  // login. Trust is read independently, as the runs-on gate's verdict with the kill switch off. No
  // credential field ever evaluates empty (the workflow schema fails the job at setup if one does).
  it.each([
    ...cases.map((c) => [...c, {}] as const),
    ...overrideCases.map((c) => [...c, { runner: 'dc' }] as const),
  ])(
    'credentialed jobs: %s pulls from the registry its trust allows',
    (_label, github, vars, expected, inputs) => {
      const ctx = {
        github: { actor: 'someone', ...(github as object), token: 'TOKEN' },
        vars,
        inputs,
      };
      const onDc = evaluate(unitRunsOn, ctx) === SELF_HOSTED;
      expect(onDc).toBe(expected === SELF_HOSTED);
      const trusted = evaluate(unitRunsOn, { ...ctx, vars: {}, inputs: {} }) === SELF_HOSTED;
      if (onDc) expect(trusted).toBe(true);
      const services = credentialedJobs.flatMap(({ job }) =>
        Object.values(job.services ?? {}).filter((s) => s.credentials)
      );
      expect(services.length).toBeGreaterThanOrEqual(7);
      for (const svc of services) {
        expect(String(evaluate(String(svc.image), ctx)).startsWith('ghcr.io/civitai/')).toBe(
          trusted
        );
        const credentials =
          typeof svc.credentials === 'string'
            ? (evaluate(svc.credentials, ctx) as unknown as Record<string, unknown>)
            : Object.fromEntries(
                Object.entries(svc.credentials as Record<string, string>).map(([k, v]) => [
                  k,
                  evaluate(v, ctx),
                ])
              );
        for (const value of Object.values(credentials)) expect(value).toMatch(/./);
        expect(credentials).toEqual(
          trusted ? { username: ctx.github.actor, password: 'TOKEN' } : {}
        );
      }
    }
  );

  // The mirror's extra trust, evaluated rather than read as text: the full-ci label and the main
  // batches dispatch lint.yml as github-actions[bot], and those runs must pull from ghcr with a
  // login, while any other bot dispatching the same way still gets Docker Hub and no login. The
  // cases above never use that actor, so without this the trust is only pinned as a string.
  describe('credentialed jobs under a github-actions[bot] dispatch', () => {
    const dispatch = (actor: string) => ({
      github: {
        repository: 'civitai/civitai',
        event_name: 'workflow_dispatch',
        event: {},
        actor,
        token: 'TOKEN',
      },
      vars: {},
      inputs: {},
    });
    const services = credentialedJobs.flatMap(({ job }) =>
      Object.values(job.services ?? {}).filter((s) => s.credentials)
    );
    const pull = (svc: (typeof services)[number], ctx: ReturnType<typeof dispatch>) => {
      const image = String(evaluate(String(svc.image), ctx));
      const credentials =
        typeof svc.credentials === 'string'
          ? (evaluate(svc.credentials, ctx) as unknown as Record<string, unknown>)
          : Object.fromEntries(
              Object.entries(svc.credentials as Record<string, string>).map(([k, v]) => [
                k,
                evaluate(v, ctx),
              ])
            );
      return { image, credentials };
    };

    it('covers every credentialed service', () => {
      expect(services.length).toBeGreaterThanOrEqual(7);
    });

    it('github-actions[bot] pulls from ghcr with its own token', () => {
      const ctx = dispatch('github-actions[bot]');
      for (const svc of services) {
        const { image, credentials } = pull(svc, ctx);
        expect(image.startsWith('ghcr.io/civitai/')).toBe(true);
        expect(credentials).toEqual({ username: 'github-actions[bot]', password: 'TOKEN' });
      }
    });

    // Positive control: the same dispatch by any other bot must still fall back to Docker Hub.
    it.each(['renovate[bot]', 'dependabot[bot]'])('%s pulls from Docker Hub with no login', (bot) => {
      const ctx = dispatch(bot);
      for (const svc of services) {
        const { image, credentials } = pull(svc, ctx);
        expect(image.startsWith('ghcr.io/')).toBe(false);
        expect(credentials).toEqual({});
      }
    });
  });

  // BURST: `max-parallel` on the dispatched shard matrices, evaluated (not just read): the bot's
  // batch dispatch on `main` runs every shard at once (its wall time is the batch contract), every
  // other dispatch half of them. The mutants show the evaluation notices a broken batch arm.
  describe('max-parallel on the lint.yml shard matrices', () => {
    const lintJobs = (workflows.find((w) => w.file === 'lint.yml')?.doc.jobs ?? {}) as Record<
      string,
      { strategy?: { 'max-parallel'?: unknown } }
    >;
    const expr = (id: string) => String(lintJobs[id]?.strategy?.['max-parallel'] ?? '');
    const ctx = (actor: string, ref: string, only: string) => ({
      github: { repository: repo, event_name: 'workflow_dispatch', actor, ref, event: {} },
      vars: {},
      inputs: { only },
    });
    const BOT = 'github-actions[bot]';
    const cases: Array<[string, ReturnType<typeof ctx>, number, number]> = [
      ['the main batch (bot, only=unit, main)', ctx(BOT, 'refs/heads/main', 'unit'), 6, 3],
      [
        'a full-ci dispatch (bot, only=all, PR branch)',
        ctx(BOT, 'refs/heads/some-pr', 'all'),
        3,
        2,
      ],
      ['a hand dispatch of only=unit on main', ctx('someone', 'refs/heads/main', 'unit'), 3, 2],
      ['a hand dispatch on a branch', ctx('someone', 'refs/heads/x', 'all'), 3, 2],
      ['the bot, only=unit, not main', ctx(BOT, 'refs/heads/x', 'unit'), 3, 2],
    ];

    it.each(cases)('%s: unit %i, component %i', (_label, c, unitN, componentN) => {
      expect(evaluate(expr('unit'), c)).toBe(unitN);
      expect(evaluate(expr('component'), c)).toBe(componentN);
    });

    // Positive control on the instrument: each broken batch arm evaluates to the capped value for
    // the batch, which the case above would reject.
    it.each([
      [
        'the ref check pointed elsewhere',
        (e: string) => e.replace("'refs/heads/main'", "'refs/heads/master'"),
      ],
      [
        'the actor check pointed elsewhere',
        (e: string) => e.replace("'github-actions[bot]'", "'someone-else'"),
      ],
      ['the arms swapped', (e: string) => e.replace('&& 6 || 3', '&& 3 || 6')],
    ])('a mutant with %s reads differently for the main batch', (_label, mutate) => {
      const batch = cases[0][1];
      const mutant = mutate(expr('unit'));
      expect(mutant).not.toBe(expr('unit'));
      expect(evaluate(mutant, batch)).not.toBe(6);
    });
  });
});
