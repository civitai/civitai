// Experiment readout: users exposed per arm, outcome rates with 95% CIs, each arm against control,
// and a sample-ratio check. Read-only on both stores.
//
// Usage:
//   CLICKHOUSE_HOST=... CLICKHOUSE_USERNAME=... CLICKHOUSE_PASSWORD=... \
//   READOUT_DATABASE_URL=postgres://...replica... \
//   pnpm exec tsx scripts/experiments/readout.ts --exp hatTurfFeedCard \
//     [--event birthday2026] [--since 2026-11-06] [--until 2026-12-01] [--json]
//   (--event is Hat Turf only; trainingCheckoutMembershipOffer reads memberships instead.)
//
// Exit codes: 0 read, 2 sample-ratio mismatch (do not read the results), 1 error.
// The ClickHouse account must be read-only and the Postgres URL should be a replica; the script
// refuses a writable ClickHouse account and sets its Postgres session read-only.
import { createClient } from '@clickhouse/client';
import { Client as PgClient } from 'pg';
import {
  experiments,
  HAT_TURF_FEED_SOURCE,
  type ExperimentKey,
} from '../../src/shared/constants/experiments.constants';
import {
  moments,
  sampleRatio,
  twoProportion,
  welch,
  wilson,
  type Comparison,
  type Interval,
} from './stats';

export const METRICS = {
  joined: { kind: 'rate', label: 'joined Turf (opt-in)' },
  placedAny: { kind: 'rate', label: 'placed ≥1 hat' },
  placedFromFeed: { kind: 'rate', label: 'placed ≥1 hat from the feed' },
  returned2Days: { kind: 'rate', label: 'placed on 2+ distinct days' },
  placements: { kind: 'mean', label: 'placements per exposed user' },
  inviteDismissed: { kind: 'rate', label: 'dismissed the invite' },
  feedSaved: { kind: 'rate', label: 'saved a placement from the feed' },
  hatCountOpened: { kind: 'rate', label: 'opened the hat-count row' },
  hidAllHats: { kind: 'rate', label: 'turned on hide-all-hats' },
  membership30d: { kind: 'rate', label: 'started a membership within 30 days' },
} as const;
export type MetricKey = keyof typeof METRICS;

type ReadoutPlan = {
  /** Which outcome loader in `main` reads this experiment's metrics. */
  loader: 'hatTurf' | 'membership';
  primary: MetricKey;
  secondary: MetricKey[];
  guardrail: MetricKey[];
  /** Expected share of users per arm, in `experiments[key].variants` order. */
  split: number[];
  readOn: string;
};

// Pre-registered with the Team Hats lead on 2026-11-03. Change a plan only before its experiment
// starts; a primary metric chosen after looking is not a test.
export const READOUT_PLANS: Record<ExperimentKey, ReadoutPlan> = {
  hatTurfFeedCard: {
    loader: 'hatTurf',
    primary: 'placedFromFeed',
    secondary: ['returned2Days', 'placements', 'feedSaved', 'hatCountOpened'],
    guardrail: ['hidAllHats'],
    split: [0.5, 0.5],
    readOn: '2026-11-24',
  },
  // One primary, no secondaries. A training-start guardrail can't be read here (runs live in the
  // orchestrator), and the offer opens in a new tab, leaving Review in place.
  trainingCheckoutMembershipOffer: {
    loader: 'membership',
    primary: 'membership30d',
    secondary: [],
    guardrail: [],
    split: [0.5, 0.5],
    // Counts exposures from 2026-12-30 (flag on) for 8 weeks, then 30 days for the last of them:
    // read with `--since 2026-12-30 --until 2027-02-23`.
    readOn: '2027-03-26',
  },
};

export const SRM_ALPHA = 0.001;

export type ExposedUser = {
  userId: number;
  variant: string;
  nVariants: number;
  /** Only the metrics this experiment's loader reads; a missing one reads as 0. */
  outcomes: Partial<Record<MetricKey, number>>;
};

type ArmMetric =
  | { kind: 'rate'; successes: number; n: number; rate: number; ci: Interval }
  | { kind: 'mean'; n: number; mean: number; ci: Interval };

export type Readout = {
  exp: ExperimentKey;
  interim: boolean;
  arms: { variant: string; users: number; metrics: Record<MetricKey, ArmMetric> }[];
  comparisons: {
    variant: string;
    metric: MetricKey;
    role: 'primary' | 'secondary' | 'guardrail';
    alpha: number;
    /** `null` when either arm has no users. */
    result: Comparison | null;
  }[];
  srm: { statistic: number; p: number; mismatch: boolean };
  contaminatedUsers: number;
};

export function buildReadout(
  exp: ExperimentKey,
  users: readonly ExposedUser[],
  now: Date = new Date()
): Readout {
  const plan = READOUT_PLANS[exp];
  const variants = experiments[exp].variants as readonly string[];
  const control = experiments[exp].defaultVariant;
  // A user seen in two arms broke the stable-assignment guarantee; count them and leave them out.
  const clean = users.filter((u) => u.nVariants === 1);
  const byArm = new Map(variants.map((v) => [v, clean.filter((u) => u.variant === v)]));
  const metricKeys = [plan.primary, ...plan.secondary, ...plan.guardrail];

  const armMetric = (arm: readonly ExposedUser[], metric: MetricKey): ArmMetric => {
    const values = arm.map((u) => u.outcomes[metric] ?? 0);
    if (METRICS[metric].kind === 'mean') {
      const m = moments(values);
      const half = 1.96 * Math.sqrt(m.variance / Math.max(m.n, 1));
      return {
        kind: 'mean',
        n: m.n,
        mean: m.mean,
        ci: { low: m.mean - half, high: m.mean + half },
      };
    }
    const successes = values.filter((v) => v > 0).length;
    return {
      kind: 'rate',
      successes,
      n: arm.length,
      rate: arm.length ? successes / arm.length : 0,
      ci: wilson(successes, arm.length),
    };
  };

  const arms = variants.map((variant) => {
    const arm = byArm.get(variant) ?? [];
    const metrics = Object.fromEntries(metricKeys.map((m) => [m, armMetric(arm, m)])) as Record<
      MetricKey,
      ArmMetric
    >;
    return { variant, users: arm.length, metrics };
  });

  const controlArm = byArm.get(control) ?? [];
  const role = (m: MetricKey): Readout['comparisons'][number]['role'] =>
    m === plan.primary ? 'primary' : plan.guardrail.includes(m) ? 'guardrail' : 'secondary';
  const comparisons = variants
    .filter((v) => v !== control)
    .flatMap((variant) => {
      const arm = byArm.get(variant) ?? [];
      return metricKeys.map((metric) => {
        const r = role(metric);
        const alpha = r === 'secondary' ? 0.05 / plan.secondary.length : 0.05;
        const pick = (xs: readonly ExposedUser[]) => xs.map((u) => u.outcomes[metric] ?? 0);
        if (!arm.length || !controlArm.length) {
          return { variant, metric, role: r, alpha, result: null };
        }
        const result =
          METRICS[metric].kind === 'mean'
            ? welch(moments(pick(controlArm)), moments(pick(arm)))
            : twoProportion(
                { successes: pick(controlArm).filter((v) => v > 0).length, n: controlArm.length },
                { successes: pick(arm).filter((v) => v > 0).length, n: arm.length }
              );
        return { variant, metric, role: r, alpha, result };
      });
    });

  const srm = sampleRatio(
    arms.map((a) => a.users),
    plan.split
  );
  return {
    exp,
    interim: now < new Date(`${plan.readOn}T00:00:00Z`),
    arms,
    comparisons,
    srm: { ...srm, mismatch: srm.p < SRM_ALPHA },
    contaminatedUsers: users.length - clean.length,
  };
}

// Exposure time is when the tracker received the batch (the browser flushes every ~3s) on a
// different clock from Postgres, so an outcome this close before it still counts as after.
export const ATTRIBUTION_SLACK_MS = 60_000;

export type Placement = { atMs: number; source: string | null };

export function toExposedUsers(
  rows: readonly ExposureRow[],
  placements: ReadonlyMap<number, readonly Placement[]>
): ExposedUser[] {
  return rows.map((r) => {
    const userId = Number(r.userId);
    const from = Number(r.firstSeen) * 1000 - ATTRIBUTION_SLACK_MS;
    const after = (placements.get(userId) ?? []).filter((p) => p.atMs >= from);
    const days = new Set(after.map((p) => new Date(p.atMs).toISOString().slice(0, 10)));
    return {
      userId,
      variant: r.variant,
      nVariants: Number(r.nVariants),
      outcomes: {
        joined: Number(r.joined),
        placedAny: after.length,
        placedFromFeed: after.filter((p) => p.source === HAT_TURF_FEED_SOURCE).length,
        returned2Days: days.size >= 2 ? 1 : 0,
        placements: after.length,
        inviteDismissed: Number(r.inviteDismissed),
        feedSaved: Number(r.feedSaved),
        hatCountOpened: Number(r.hatCountOpened),
        hidAllHats: Number(r.hidAllHats),
      },
    };
  });
}

export const MEMBERSHIP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export type SubscriptionStart = { atMs: number; buzzType: string; gift: boolean };

/** `membership30d`: a membership started within 30 days of first exposure. Gift and referral
 *  memberships are left out: the offer can't cause them. */
export function toMembershipUsers(
  rows: readonly BaseExposureRow[],
  starts: ReadonlyMap<number, readonly SubscriptionStart[]>
): ExposedUser[] {
  return rows.map((r) => {
    const userId = Number(r.userId);
    const seen = Number(r.firstSeen) * 1000;
    const bought = (starts.get(userId) ?? []).some(
      (s) =>
        !s.gift &&
        s.buzzType !== 'referral' &&
        s.atMs >= seen - ATTRIBUTION_SLACK_MS &&
        s.atMs <= seen + MEMBERSHIP_WINDOW_MS
    );
    return {
      userId,
      variant: r.variant,
      nVariants: Number(r.nVariants),
      outcomes: { membership30d: bought ? 1 : 0 },
    };
  });
}

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const num = (x: number) => x.toFixed(3);

export function formatReadout(r: Readout, dropped: Record<string, number> = {}): string {
  const lines: string[] = [];
  lines.push(`Experiment ${r.exp}${r.interim ? '  [INTERIM: before the read date]' : ''}`);
  lines.push(
    `Sample ratio: chi2=${num(r.srm.statistic)} p=${r.srm.p.toExponential(2)}${
      r.srm.mismatch ? '  ⛔ SRM: do not read results' : '  ok'
    }`
  );
  lines.push(`Users seen in more than one arm (excluded): ${r.contaminatedUsers}`);
  const droppedText = Object.entries(dropped)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  if (droppedText) lines.push(`Exposed users not randomised (excluded): ${droppedText}`);
  for (const arm of r.arms) {
    lines.push('', `Arm ${arm.variant}: ${arm.users} users`);
    for (const [key, m] of Object.entries(arm.metrics)) {
      const label = METRICS[key as MetricKey].label;
      lines.push(
        m.kind === 'rate'
          ? `  ${label}: ${pct(m.rate)} (${m.successes}/${m.n}) CI ${pct(m.ci.low)}..${pct(
              m.ci.high
            )}`
          : `  ${label}: ${num(m.mean)} CI ${num(m.ci.low)}..${num(m.ci.high)}`
      );
    }
  }
  lines.push('', 'Against control (treatment minus control):');
  for (const c of r.comparisons) {
    if (!c.result) {
      lines.push(`  [${c.role}] ${c.variant} ${METRICS[c.metric].label}: an arm has no users`);
      continue;
    }
    const isRate = METRICS[c.metric].kind === 'rate';
    const f = isRate ? pct : num;
    const verdict = c.result.p < c.alpha ? 'significant' : 'not significant';
    lines.push(
      `  [${c.role}] ${c.variant} ${METRICS[c.metric].label}: ${f(c.result.diff)} CI ${f(
        c.result.ci.low
      )}..${f(c.result.ci.high)} p=${c.result.p.toExponential(2)} (α=${c.alpha.toFixed(
        4
      )}, ${verdict})`
    );
  }
  return lines.join('\n');
}

// The queries below are not unit-tested: run them against a dev ClickHouse with seeded rows before
// trusting a change to them.

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export type BaseExposureRow = {
  userId: number;
  variant: string;
  firstSeen: number;
  nVariants: number;
};

export type ExposureRow = BaseExposureRow & {
  joined: number;
  inviteDismissed: number;
  feedSaved: number;
  hatCountOpened: number;
  hidAllHats: number;
};

type LoaderContext = {
  ch: ReturnType<typeof createClient>;
  params: Record<string, string>;
  exposedWhere: string;
  event: string;
  since: string;
  until: string;
};

// One row per randomised user: their first arm, first exposure, and how many arms they were seen in.
const firstExposureCte = (exposedWhere: string) => `e AS (
          SELECT userId,
                 argMin(JSONExtractString(details, 'variant'), time) AS variant,
                 min(time) AS firstSeen,
                 uniqExact(JSONExtractString(details, 'variant')) AS nVariants
          FROM actions
          WHERE ${exposedWhere} AND JSONExtractString(details, 'assignment') = 'rule'
          GROUP BY userId)`;

async function withReadOnlyPg(fn: (pg: PgClient) => Promise<void>) {
  const pg = new PgClient({ connectionString: process.env.READOUT_DATABASE_URL });
  await pg.connect();
  try {
    // Not a session SET: behind a transaction pooler that outlives this client and makes the
    // pooled backend read-only for whoever gets it next.
    await pg.query('BEGIN READ ONLY');
    await fn(pg);
    await pg.query('COMMIT');
  } finally {
    await pg.end();
  }
}

async function loadHatTurfUsers({
  ch,
  params,
  exposedWhere,
  event,
  since,
  until,
}: LoaderContext): Promise<ExposedUser[]> {
  const ui = (action: string) =>
    `countIf(a.userId != 0 AND a.time >= e.firstSeen - ${
      ATTRIBUTION_SLACK_MS / 1000
    } AND JSONExtractString(a.details, 'action') = '${action}')`;
  const rows = await (
    await ch.query({
      query: `WITH ${firstExposureCte(exposedWhere)}
        SELECT e.userId AS userId, e.variant AS variant, toUnixTimestamp(e.firstSeen) AS firstSeen,
               e.nVariants AS nVariants,
               ${ui('opt_in')} AS joined, ${ui('invite_dismiss')} AS inviteDismissed,
               ${ui('feed_place_save')} AS feedSaved, ${ui('hat_count_open')} AS hatCountOpened,
               ${ui('hide_all_hats_on')} AS hidAllHats
        FROM e LEFT JOIN (
          SELECT userId, time, details FROM actions
          WHERE type = 'HatTurf_Action' AND JSONExtractString(details, 'event') = {event:String}
            AND time >= toDateTime({since:String}, 'UTC') AND time <= toDateTime({until:String}, 'UTC')) AS a ON a.userId = e.userId
        GROUP BY e.userId, e.variant, e.firstSeen, e.nVariants`,
      query_params: params,
      format: 'JSONEachRow',
    })
  ).json<ExposureRow>();
  const hatTurfRows = await (
    await ch.query({
      query: `SELECT count() AS n FROM actions WHERE type = 'HatTurf_Action'
        AND JSONExtractString(details, 'event') = {event:String}
        AND time >= toDateTime({since:String}, 'UTC') AND time <= toDateTime({until:String}, 'UTC')`,
      query_params: params,
      format: 'JSONEachRow',
    })
  ).json<{ n: number | string }>();
  // Zero rows means the emitters or the tracker restart are missing, not that nobody acted: the
  // HatTurf metrics would read 0 in every arm with nothing failing.
  if (
    Number(hatTurfRows[0]?.n ?? 0) === 0 &&
    !process.argv.includes('--allow-no-hat-turf-actions')
  ) {
    throw new Error(
      `No HatTurf_Action rows for ${event} in the window. Check the emitters and the tracker restart, or pass --allow-no-hat-turf-actions.`
    );
  }

  const placements = new Map<number, Placement[]>();
  const ids = rows.map((r) => Number(r.userId));
  await withReadOnlyPg(async (pg) => {
    for (let i = 0; i < ids.length; i += 10_000) {
      // Removed stickers still count: a moderator's removal says nothing about how the arm worked.
      const res = await pg.query<{ userId: number; atMs: string; source: string | null }>(
        `SELECT "userId", (extract(epoch from "createdAt") * 1000)::bigint AS "atMs",
              data->>'source' AS source FROM "EventTurfSticker"
       WHERE event = $1 AND "userId" = ANY($2::int[])
         AND "createdAt" >= $3::timestamptz AND "createdAt" <= $4::timestamptz`,
        [event, ids.slice(i, i + 10_000), `${since}T00:00:00Z`, `${until}T23:59:59Z`]
      );
      for (const p of res.rows) {
        const list = placements.get(p.userId) ?? [];
        list.push({ atMs: Number(p.atMs), source: p.source });
        placements.set(p.userId, list);
      }
    }
  });
  return toExposedUsers(rows, placements);
}

async function loadMembershipUsers({
  ch,
  params,
  exposedWhere,
  since,
}: LoaderContext): Promise<ExposedUser[]> {
  const rows = await (
    await ch.query({
      query: `WITH ${firstExposureCte(exposedWhere)}
        SELECT userId, variant, toUnixTimestamp(firstSeen) AS firstSeen, nVariants FROM e`,
      query_params: params,
      format: 'JSONEachRow',
    })
  ).json<BaseExposureRow>();

  const starts = new Map<number, SubscriptionStart[]>();
  const ids = rows.map((r) => Number(r.userId));
  await withReadOnlyPg(async (pg) => {
    for (let i = 0; i < ids.length; i += 10_000) {
      const res = await pg.query<{ userId: number; atMs: string; buzzType: string; gift: boolean }>(
        `SELECT "userId", (extract(epoch from "startedAt") * 1000)::bigint AS "atMs", "buzzType",
              (metadata ? 'membershipGiftId') AS gift FROM "CustomerSubscriptionHistory"
       WHERE "userId" = ANY($1::int[]) AND "startedAt" >= $2::timestamptz`,
        [ids.slice(i, i + 10_000), `${since}T00:00:00Z`]
      );
      for (const r of res.rows) {
        const list = starts.get(r.userId) ?? [];
        list.push({ atMs: Number(r.atMs), buzzType: r.buzzType, gift: r.gift });
        starts.set(r.userId, list);
      }
    }
  });
  return toMembershipUsers(rows, starts);
}

export async function main() {
  const exp = arg('exp') as ExperimentKey | undefined;
  if (!exp || !Object.hasOwn(experiments, exp)) {
    throw new Error(`--exp must be one of: ${Object.keys(experiments).join(', ')}`);
  }
  const event = arg('event') ?? 'birthday2026';
  const since = arg('since') ?? '2026-11-06';
  const until = arg('until') ?? new Date().toISOString().slice(0, 10);
  const params = { exp, event, since: `${since} 00:00:00`, until: `${until} 23:59:59` };

  const ch = createClient({
    url: process.env.CLICKHOUSE_HOST,
    username: process.env.CLICKHOUSE_USERNAME,
    password: process.env.CLICKHOUSE_PASSWORD,
  });
  const readonly = await (
    await ch.query({ query: `SELECT getSetting('readonly') AS r`, format: 'JSONEachRow' })
  ).json<{ r: number | string }>();
  if (Number(readonly[0]?.r ?? 0) < 1) throw new Error('ClickHouse account is not read-only');

  const exposedWhere = `type = 'Experiment_Exposure'
      AND JSONExtractString(details, 'exp') = {exp:String}
      AND userId > 0 AND time >= toDateTime({since:String}, 'UTC') AND time <= toDateTime({until:String}, 'UTC')`;

  const droppedRows = await (
    await ch.query({
      query: `SELECT assignment, uniqExact(userId) AS users FROM (
          SELECT userId, JSONExtractString(details, 'assignment') AS assignment
          FROM actions WHERE ${exposedWhere}) WHERE assignment != 'rule' GROUP BY assignment`,
      query_params: params,
      format: 'JSONEachRow',
    })
  ).json<{ assignment: string; users: number | string }>();

  const ctx: LoaderContext = { ch, params, exposedWhere, event, since, until };
  let users: ExposedUser[];
  try {
    users =
      READOUT_PLANS[exp].loader === 'hatTurf'
        ? await loadHatTurfUsers(ctx)
        : await loadMembershipUsers(ctx);
  } finally {
    await ch.close();
  }
  const readout = buildReadout(exp, users);
  const dropped = Object.fromEntries(droppedRows.map((d) => [d.assignment, Number(d.users)]));
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ...readout, dropped }, null, 2));
  } else {
    console.log(formatReadout(readout, dropped));
  }
  if (readout.srm.mismatch) process.exitCode = 2;
}

if (process.argv[1]?.endsWith('readout.ts')) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
