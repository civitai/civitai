/**
 * Offline replay of the auto-feature selector over the last N days of candidates, in dry run.
 *
 * For each UTC day it takes the images curated into the auto-feature source pool that day (the
 * job's own candidate query, one-day window ending at that day's close), runs them through the
 * same gate and twin check the job applies, then through `runSelector` with the exclusion flag on
 * and dry run forced, and prints how many landed in each leg. `childTag` counts the judged images
 * with an enabled child-browsing tag (what the gate's former child-tag clause dropped). Counts only;
 * no image id is printed.
 *
 * It approximates, and says so in its output: the gate, block markers and vectors are read as they
 * are NOW, not as they were that day, and it does not dedupe against the target collection (an
 * image featured since is still counted).
 *
 * Usage:
 *   pnpm run tsscript scripts/replay-curation-selector.ts --head-file <head.json> \
 *     --tags-file <ids.txt> --policy-file <a.json> [--policy-file <b.json> ...] \
 *     --max-retrieves <n> [--gap-ms 1500] [--days 7] [--controls-file <controls.txt>] \
 *     [--stop-file <path>] [--count-only]
 *
 * The head, the excluded tag ids (comma- or newline-separated) and each policy are files on the
 * desk running it, never arguments or env, so no value reaches a shell history or this repository.
 * Each policy file is replayed separately; output names it by file name only.
 *
 * Controls: one known image per leg, as `<leg>=<imageId>` lines in a file (a file, so no id reaches
 * the command line), each run through the same path on its own. Each prints PASS when it lands in
 * the leg named, FAIL otherwise, and MISSING for a leg with none; never the id. Legs: unservable,
 * twin, videoExcluded, gateFailed, noVector, preempt, keep. Exit 1 when any control fails.
 *
 * Pacing (`replay-curation-pacing.ts`): one Qdrant retrieve at a time, at most 256 ids each,
 * `--gap-ms` apart, each id fetched once per run. The run stops with exit 1 before a retrieve past
 * `--max-retrieves`, at the first non-2xx or failed read, or at a read that takes over 2 s (each
 * read times out at 2 s). The operator's stop is SIGTERM (suspending the Job) or `--stop-file`
 * existing: the run ends before its next retrieve (SIGTERM: within 20 s regardless), prints
 * `status STOPPED_BY_CONTROL` under the rows printed so far, and exits 1, since only a complete run
 * succeeds. `--count-only` makes no Qdrant call: it prints the
 * per-day counts up to the selector and the retrieves the full run would make (its selector columns
 * are not judgements: every image reads as noVector).
 *
 * Environment (the app's server env, loaded the usual `tsscript` way): the read database, and
 * QDRANT_URL / QDRANT_API_KEY for the vector reads. Before anything else it prints
 * `dbRead replica=<bool> host=<ip>` and exits 1 unless the read database is a replica.
 *
 * What it never does: write. It reads through `dbRead` only, and the selector's one write (the
 * exclusion rows) is replaced by a function that throws; dry run never calls it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { childBrowsingTagIds } from '@civitai/shared';
import { env } from '~/env/server';
import { dbRead } from '~/server/db/client';
import { getAutoFeatureBlockConfig } from '~/server/common/auto-feature';
import {
  buildCandidatesQuery,
  withoutUnservable,
} from '~/server/services/auto-feature-images.service';
import { gateKept, nonImageIds } from '~/server/services/curation-gate';
import { AUTO_FEATURE_SURFACE, buildUndoneSql } from '~/server/services/curation-exclusion.service';
import type { SelectorDeps } from '~/server/services/curation-selector.service';
import { runSelector, SELECTOR_MODEL } from '~/server/services/curation-selector.service';
import { readCurationVectors } from '~/server/services/curation-vectors';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import { onReplicaOnly, pacedVectorReader, StoppedByControl } from './replay-curation-pacing';

const READ_TIMEOUT_MS = 2_000;
// Kubernetes kills the pod 30 s after SIGTERM; end before that even if no retrieve comes first.
const SIGTERM_DEADLINE_MS = 20_000;
let sigterm = false;

const SELECTOR_LEGS = ['videoExcluded', 'gateFailed', 'noVector', 'preempt', 'keep'] as const;
const LEGS = ['unservable', 'twin', ...SELECTOR_LEGS] as const;
type Leg = (typeof LEGS)[number];
type SelectorLeg = (typeof SELECTOR_LEGS)[number];
const DAY_MS = 86_400_000;
// No collection has id 0, so the candidate query's target dedupe drops nothing.
const NO_TARGET = 0;

function parseControls(raw: string) {
  const controls = new Map<Leg, number>();
  for (const [n, entry] of raw
    .split('\n')
    .map((l) => l.trim())
    .entries()) {
    if (!entry) continue;
    const [leg, id] = entry.split('=');
    if (!LEGS.includes(leg as Leg) || !/^\d+$/.test(id ?? ''))
      throw new Error(
        `Bad controls line ${n + 1}: want <leg>=<imageId>, leg one of ${LEGS.join(', ')}`
      );
    controls.set(leg as Leg, Number(id));
  }
  return controls;
}

type Config = SelectorDeps['config'];

/** Dry-run deps: the site's reads, an audit that records each id's leg, and no write. */
function replayDeps(
  legOf: Map<number, SelectorLeg>,
  config: Config,
  readVectors: SelectorDeps['readVectors']
): SelectorDeps {
  return {
    nonImageIds,
    gateKept,
    readVectors,
    undoneIds: async (ids) => {
      const rows = await dbRead.$queryRaw<{ imageId: number }[]>(
        buildUndoneSql(AUTO_FEATURE_SURFACE, SELECTOR_MODEL, ids)
      );
      return new Set(rows.map((r) => r.imageId));
    },
    writeExclusions: () => {
      throw new Error('replay never writes');
    },
    audit: async (rows) => {
      for (const r of rows) legOf.set(r.imageId, r.decision);
    },
    config,
  };
}

/** The selector in dry run with the flag on, recording which leg each id lands in. */
async function select(
  rows: { imageId: number }[],
  collectionId: number,
  config: Config,
  readVectors: SelectorDeps['readVectors']
) {
  const legOf = new Map<number, SelectorLeg>();
  const result = await runSelector(rows, true, {
    dryRun: true,
    collectionId,
    userId: 0,
    deps: replayDeps(legOf, config, readVectors),
  });
  return { result, legOf };
}

/**
 * One known image through its own leg's step: the servable gate and twin check for `unservable`
 * and `twin`, the selector alone for the rest (so a video control reaches `videoExcluded` rather
 * than stopping at the servable gate, which drops every video first).
 */
async function runControl(
  leg: Leg,
  imageId: number,
  collectionId: number,
  config: Config,
  readVectors: SelectorDeps['readVectors']
) {
  const [row] = await dbRead.$queryRaw<{ imageId: number; type: string }[]>`
    SELECT id AS "imageId", type::text AS type FROM "Image" WHERE id = ${imageId}`;
  if (!row) return 'FAIL (no such image)';
  if (leg === 'unservable' || leg === 'twin') {
    const { gate } = await withoutUnservable([row]);
    const landed = gate.unservable ? 'unservable' : gate.twins ? 'twin' : 'servable';
    return landed === leg ? 'PASS' : `FAIL (landed in ${landed})`;
  }
  const { result, legOf } = await select([row], collectionId, config, readVectors);
  if (result.status !== 'ran')
    return `FAIL (selector ${result.status}${'reason' in result ? `: ${result.reason}` : ''})`;
  const landed = legOf.get(imageId);
  return landed === leg ? 'PASS' : `FAIL (landed in ${landed ?? 'nothing'})`;
}

/**
 * How many of `ids` carry an enabled child-browsing tag: what the gate's former child-tag clause
 * dropped. Counted for the moderation lead's ruling that removed it; counts only.
 */
async function childTagged(ids: number[]) {
  if (!ids.length) return 0;
  const [{ n }] = await dbRead.$queryRaw<{ n: number }[]>`
    SELECT count(DISTINCT t."imageId")::int AS n FROM "TagsOnImageDetails" t
    WHERE t."imageId" = ANY(${ids}::int[]) AND NOT t."disabled"
      AND t."tagId" = ANY(${childBrowsingTagIds}::int[])`;
  return n;
}

/** A database error can echo query parameters; no id leaves this script. */
const redact = (message: string) => message.replace(/\d{5,}/g, '#');

/** Existence alone stops the run, so a half-written file stops it too. */
function stopFileExists(path: string | undefined) {
  return !!path && existsSync(path);
}

async function main() {
  return onReplicaOnly(
    () =>
      dbRead.$queryRaw<{ replica: boolean | null; host: string | null }[]>`
        SELECT pg_is_in_recovery() AS replica, host(inet_server_addr()) AS host`,
    replay
  );
}

async function replay() {
  const { values } = parseArgs({
    options: {
      days: { type: 'string', default: '7' },
      'head-file': { type: 'string' },
      'tags-file': { type: 'string' },
      'policy-file': { type: 'string', multiple: true, default: [] },
      'controls-file': { type: 'string' },
      'gap-ms': { type: 'string', default: '1500' },
      'max-retrieves': { type: 'string' },
      'count-only': { type: 'boolean', default: false },
      'stop-file': { type: 'string' },
    },
  });
  const days = Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('--days: 1 to 30');
  const gapMs = Number(values['gap-ms']);
  if (!Number.isInteger(gapMs) || gapMs < 0) throw new Error('--gap-ms: an integer >= 0');
  const maxRetrieves = Number(values['max-retrieves']);
  if (!Number.isInteger(maxRetrieves) || maxRetrieves < 1)
    throw new Error('--max-retrieves is required: an integer >= 1');
  const countOnly = values['count-only'] ?? false;
  const controlsFile = values['controls-file'];
  const controls = parseControls(controlsFile ? readFileSync(controlsFile, 'utf8') : '');

  const headFile = values['head-file'];
  const tagsFile = values['tags-file'];
  const policyFiles = values['policy-file'] ?? [];
  if (!headFile || !tagsFile || !policyFiles.length)
    throw new Error('--head-file, --tags-file and at least one --policy-file are required');
  if (!countOnly && !env.QDRANT_URL) throw new Error('Unset: QDRANT_URL');
  const reader = pacedVectorReader({
    read: countOnly
      ? null
      : (ids) =>
          readCurationVectors(ids, {
            url: env.QDRANT_URL,
            apiKey: env.QDRANT_API_KEY,
            fetch: (url, init) => outboundFetch(url, { ...init, timeoutMs: READ_TIMEOUT_MS }),
          }),
    gapMs,
    maxRetrieves,
    slowMs: READ_TIMEOUT_MS,
    stopRequested: () => sigterm || stopFileExists(values['stop-file']),
  });
  const head = readFileSync(headFile, 'utf8');
  const excludedTagIds = readFileSync(tagsFile, 'utf8').trim().replace(/\s+/g, ',');

  const resolved = await getAutoFeatureBlockConfig();
  if (!resolved) throw new Error('No auto-feature config on the FeaturedCollections block');
  const { pool } = resolved;
  const collectionId = resolved.config.collectionId;

  console.log('Approximate: gate, markers and vectors as of now; no dedupe against the target.');
  if (countOnly)
    console.log('Count only: no Qdrant call; selector columns are not judgements (all noVector).');
  const todayUtc = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  // The servable gate and twin check don't depend on the policy: once per day.
  const daily: {
    day: string;
    kept: { imageId: number }[];
    gate: { rowsIn: number; unservable: number; twins: number };
  }[] = [];
  for (let i = days; i >= 1; i--) {
    const asOf = new Date(todayUtc - (i - 1) * DAY_MS);
    const rows = await dbRead.$queryRaw<{ imageId: number; type: string }[]>(
      buildCandidatesQuery({
        collectionIds: pool,
        targetCollectionId: NO_TARGET,
        windowDays: 1,
        asOf,
      })
    );
    const { kept, gate } = await withoutUnservable(rows);
    daily.push({ day: new Date(asOf.getTime() - DAY_MS).toISOString().slice(0, 10), kept, gate });
  }

  let failed = false;
  for (const policyFile of policyFiles) {
    const config: Config = { head, policy: readFileSync(policyFile, 'utf8'), excludedTagIds };
    console.log(`\npolicy ${basename(policyFile)}`);
    console.log(['day (UTC)', 'in', ...LEGS, 'childTag', 'retrieves', 'status'].join('\t'));
    for (const { day, kept, gate } of daily) {
      const before = reader.retrieves();
      const { result, legOf } = await reader.untilStopped(() =>
        select(kept, collectionId, config, reader.readVectors)
      );
      const count = (leg: SelectorLeg) => [...legOf.values()].filter((l) => l === leg).length;
      const judged = [...legOf].filter(([, l]) => l !== 'videoExcluded').map(([id]) => id);
      const child = await childTagged(judged);
      const status =
        result.status === 'skip'
          ? `skip: ${result.reason}${result.error ? ` (${redact(result.error)})` : ''}`
          : result.status;
      console.log(
        [
          day,
          gate.rowsIn,
          gate.unservable,
          gate.twins,
          ...SELECTOR_LEGS.map(count),
          child,
          reader.retrieves() - before,
          status,
        ].join('\t')
      );
    }
    for (const leg of LEGS) {
      const id = controls.get(leg);
      if (id === undefined) {
        console.log(`control ${leg}: MISSING`);
        continue;
      }
      const verdict = await reader.untilStopped(() =>
        runControl(leg, id, collectionId, config, reader.readVectors)
      );
      if (countOnly) {
        console.log(`control ${leg}: counted, not judged`);
        continue;
      }
      if (verdict !== 'PASS') failed = true;
      console.log(`control ${leg}: ${verdict}`);
    }
  }
  console.log(`\nretrieves ${countOnly ? 'the run would make' : 'made'}: ${reader.retrieves()}`);
  return failed ? 1 : 0;
}

process.on('SIGTERM', () => {
  sigterm = true;
  setTimeout(() => {
    console.log('\nstatus STOPPED_BY_CONTROL (SIGTERM deadline)');
    process.exit(1);
  }, SIGTERM_DEADLINE_MS).unref();
});

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    if (e instanceof StoppedByControl) {
      console.log(`\nstatus STOPPED_BY_CONTROL (retrieves made: ${e.retrievesMade})`);
      process.exit(1);
    }
    console.error(`${(e as Error).name}: ${redact((e as Error).message)}`);
    process.exit(1);
  });
