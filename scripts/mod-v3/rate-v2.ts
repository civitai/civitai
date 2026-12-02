/**
 * Scores images on the v2 rater, offline: one bounded workflow at a time on the internal pool, read back by polling.
 * Nothing is written to the database: the workflow carries no callback (the shadow-scan webhook writes
 * Image.nsfwAxes), and the replica is only read for each image's url and type.
 *
 *   DATABASE_URL=<replica> ORCHESTRATOR_ENDPOINT=<url> pnpm exec tsx scripts/mod-v3/rate-v2.ts \
 *     --labels <dir>/export.csv --out <dir>/v2 --token-env <NAME>
 *     [--source mod_locked]        the export.csv source whose image ids are scored (default mod_locked)
 *     [--steps 50]                 imageScanning steps per workflow
 *     [--max-workflows N]          stop after N workflows (exit 3); a later run resumes from v2.csv
 *     [--sleep-ms 0]               pause between workflows
 *     [--poll-ms 5000] [--workflow-timeout-ms 600000]
 *     [--dry-run]                  print the first workflow body with urls redacted and exit; submits nothing
 *
 * Prints each submitted workflow id to stderr. The first workflow of a run is read back once by id and its stored
 * currencies, transactions and callbacks printed; if any is non-empty it stops (exit 4) before polling.
 * Refuses to submit (exit 1) a batch with any media url that is not absolute https: with NEXT_PUBLIC_IMAGE_LOCATION
 * unset the edge url is relative, and the orchestrator reads it as Base64.
 * Stops (exit 1) on any non-2xx submit or read, or a workflow still running at its timeout. Writes v2.csv
 * (imageId, status, sexual, violence, restricted: the rater's raw axes, no site-level mapping) and manifest.json.
 * Mapping axes to site levels happens in rating-head (--v2-map), from a file kept off the repo.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { createCivitaiClient, getWorkflow, submitWorkflow } from '@civitai/orchestration-client';
import type { WorkflowStepTemplate, WorkflowTemplate } from '@civitai/orchestration-client';
import { getEdgeUrl } from '~/client-utils/edge-url';
import { normalizeImageScanUrl } from '~/server/utils/image-scan-url';
import { RATER_V2 } from '~/server/services/rating-v2.constants';

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const num = (name: string, fallback: number) => {
  const v = Number(arg(name) ?? fallback);
  if (!Number.isInteger(v) || v < 0) throw new Error(`Bad ${name}`);
  return v;
};
const TERMINAL = new Set(['succeeded', 'failed', 'expired', 'canceled']);
/** An error response body for stderr, with every url replaced: urls carry signed media paths. */
export const redactError = (error: unknown) =>
  (JSON.stringify(error) ?? String(error))
    .replace(/https?:\/\/[^\s"'\\]+/g, '<url>')
    .slice(0, 4000);

/** The workflow for one batch. No `callbacks`: a callback would reach the webhook that writes nsfwAxes. */
export function workflowBody(items: { imageId: number; mediaUrl: string }[]): WorkflowTemplate {
  const body = {
    tags: ['mod-v3-offline-rating'],
    metadata: { offline: true },
    currencies: [],
    steps: items.map((item) => ({
      $type: 'imageScanning',
      name: String(item.imageId),
      // `rater-model` is not in the client's ImageScanningInput type yet.
      input: { image: item.mediaUrl, 'rater-model': RATER_V2 },
    })) as unknown as WorkflowStepTemplate[],
  } as WorkflowTemplate;
  if ('callbacks' in body) throw new Error('offline rating workflow must not carry callbacks');
  return body;
}

/** The raw axes of one step, or why there are none. */
export function readStep(step: { status?: string; output?: unknown } | undefined) {
  if (step?.status !== 'succeeded') return { status: step?.status ?? 'missing' };
  const v2 = (step.output as { ratingV2?: Record<string, unknown> } | null)?.ratingV2;
  const level = (axis: unknown, prefix: string) => {
    const label = (axis as { label?: unknown } | undefined)?.label;
    return typeof label === 'string' && new RegExp(`^${prefix}[0-4]$`).test(label)
      ? Number(label.slice(1))
      : null;
  };
  const sexual = level(v2?.sexual, 'S');
  const violence = level(v2?.violence, 'V');
  if (v2?.status !== 'ok' || sexual === null || violence === null) return { status: 'no_rating' };
  return {
    status: 'ok',
    sexual,
    violence,
    restricted: typeof v2.restricted === 'boolean' ? v2.restricted : null,
  };
}

async function main() {
  const labelsPath = arg('--labels');
  const out = arg('--out') && resolve(arg('--out')!);
  const tokenEnv = arg('--token-env');
  const source = arg('--source') ?? 'mod_locked';
  const steps = num('--steps', 50) || 1;
  const maxWorkflows = num('--max-workflows', Number.MAX_SAFE_INTEGER);
  const sleepMs = num('--sleep-ms', 0);
  const pollMs = num('--poll-ms', 5000) || 1000;
  const workflowTimeoutMs = num('--workflow-timeout-ms', 600000);
  const dryRun = process.argv.includes('--dry-run');
  if (!labelsPath || !out || !process.env.DATABASE_URL)
    throw new Error('--labels, --out and DATABASE_URL required');
  if (!dryRun && (!tokenEnv || !process.env[tokenEnv] || !process.env.ORCHESTRATOR_ENDPOINT))
    throw new Error('--token-env naming a set variable, and ORCHESTRATOR_ENDPOINT, required');

  const [header, ...lines] = readFileSync(labelsPath, 'utf8').trim().split(/\r?\n/);
  const cols = header.split(',');
  const [idCol, sourceCol] = ['imageId', 'source'].map((c) => cols.indexOf(c));
  const ids = [
    ...new Set(
      lines
        .map((l) => l.split(','))
        .filter((v) => v[sourceCol] === source)
        .map((v) => Number(v[idCol]))
    ),
  ].sort((a, b) => a - b);

  mkdirSync(out, { recursive: true });
  const csvPath = join(out, 'v2.csv');
  if (!existsSync(csvPath)) writeFileSync(csvPath, 'imageId,status,sexual,violence,restricted\n');
  const done = new Set(
    readFileSync(csvPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((l) => Number(l.split(',')[0]))
  );
  const todo = ids.filter((id) => !done.has(id));
  console.error(`${source}: ${ids.length} ids, ${done.size} already scored, ${todo.length} to go`);

  const db = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    application_name: 'mod-v3-rate-v2',
  });
  await db.connect();
  await db.query('SET statement_timeout = 30000; SET default_transaction_read_only = on');
  const client = createCivitaiClient({
    baseUrl: process.env.ORCHESTRATOR_ENDPOINT ?? '',
    env: 'prod',
    auth: tokenEnv ? process.env[tokenEnv] ?? '' : '',
  });
  let workflows = 0;
  try {
    for (let i = 0; i < todo.length; i += steps) {
      if (workflows >= maxWorkflows) {
        console.error(`--max-workflows ${maxWorkflows} reached`);
        process.exitCode = 3;
        return;
      }
      const slice = todo.slice(i, i + steps);
      const { rows } = await db.query(
        `SELECT id, url FROM "Image" WHERE id = ANY($1::int[]) AND type = 'image'`,
        [slice]
      );
      const items = rows.map((r) => ({
        imageId: Number(r.id),
        mediaUrl: getEdgeUrl(normalizeImageScanUrl(r.url), { type: 'image' }) ?? '',
      }));
      const missing = slice.filter((id) => !items.some((it) => it.imageId === id));
      const body = workflowBody(items.filter((it) => it.mediaUrl));
      const relative = items.filter((it) => it.mediaUrl && !it.mediaUrl.startsWith('https://'));
      if (relative.length && !dryRun) {
        console.error(
          `${relative.length} media urls are not absolute https (NEXT_PUBLIC_IMAGE_LOCATION unset?); not submitting`
        );
        process.exitCode = 1;
        return;
      }
      if (dryRun) {
        console.error(`absolute https urls: ${items.length - relative.length} of ${items.length}`);
        const redacted = JSON.parse(JSON.stringify(body));
        for (const s of redacted.steps) s.input.image = '<redacted>';
        console.log(JSON.stringify({ keys: Object.keys(body), body: redacted }, null, 2));
        return;
      }
      const started = Date.now();
      const submitted = await submitWorkflow({ client, body });
      if (!submitted.data?.id) {
        console.error(
          `submit failed: HTTP ${submitted.response?.status} ${redactError(submitted.error)}`
        );
        process.exitCode = 1;
        return;
      }
      workflows++;
      console.error(`submitted workflow ${submitted.data.id}`);
      let wf = submitted.data;
      if (workflows === 1) {
        const read = await getWorkflow({ client, path: { workflowId: wf.id! } });
        if (!read.data) {
          console.error(
            `readback failed: HTTP ${read.response?.status} ${redactError(read.error)}`
          );
          process.exitCode = 1;
          return;
        }
        const stored = {
          currencies: read.data.currencies ?? [],
          transactions: read.data.transactions?.list ?? [],
          callbacks: read.data.callbacks ?? [],
        };
        console.error(`workflow ${wf.id} stored: ${redactError(stored)}`);
        if (stored.currencies.length || stored.transactions.length || stored.callbacks.length) {
          console.error(
            `workflow ${wf.id} carries currencies, transactions or callbacks: stopping`
          );
          process.exitCode = 4;
          return;
        }
        wf = read.data;
      }
      while (!TERMINAL.has(String(wf.status))) {
        if (Date.now() - started > workflowTimeoutMs) {
          console.error(`workflow ${wf.id} still ${wf.status} at timeout`);
          process.exitCode = 1;
          return;
        }
        await new Promise((r) => setTimeout(r, pollMs));
        const read = await getWorkflow({ client, path: { workflowId: wf.id! } });
        if (!read.data) {
          console.error(`read failed: HTTP ${read.response?.status} ${redactError(read.error)}`);
          process.exitCode = 1;
          return;
        }
        wf = read.data;
      }
      const byName = new Map((wf.steps ?? []).map((s) => [s.name, s]));
      let text = '';
      for (const id of slice) {
        const r = missing.includes(id)
          ? { status: 'not_image' }
          : readStep(byName.get(String(id)) as { status?: string; output?: unknown } | undefined);
        const a = r as { sexual?: number; violence?: number; restricted?: boolean | null };
        text += `${id},${r.status},${a.sexual ?? ''},${a.violence ?? ''},${a.restricted ?? ''}\n`;
      }
      appendFileSync(csvPath, text);
      console.error(
        `${Math.min(i + steps, todo.length)}/${todo.length} (${Date.now() - started} ms)`
      );
      if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
    }
  } finally {
    await db.end();
    if (!dryRun) {
      const rowsOut = readFileSync(csvPath, 'utf8').trim().split(/\r?\n/).length - 1;
      writeFileSync(
        join(out, 'manifest.json'),
        JSON.stringify(
          [
            {
              path: csvPath,
              sha256: createHash('sha256').update(readFileSync(csvPath)).digest('hex'),
              rows: rowsOut,
            },
            { path: out, sha256: null, rows: null },
          ],
          null,
          2
        )
      );
    }
  }
}

if (process.argv[1]?.endsWith('rate-v2.ts')) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
