/**
 * Offline evaluation of the App Blocks impersonation check's MODEL JUDGEMENT: runs the previous
 * prompt + parse ("old", `./baseline.ts`) and the current one ("new", the app's own pure modules)
 * over a JSON file of listings, N times each, and prints per-listing worst severity old vs new
 * plus flip counts, as JSON on stdout (progress goes to stderr).
 *
 * Input: a JSON array of
 *   { id, name, slug, tagline, description, iconUrl, coverUrl, ownerUsername, ownerIsOfficial,
 *     expect? }
 * `iconUrl` / `coverUrl` may be null or "" (no image). `expect` is optional: "medium+" (every
 * run of the new arm must be medium or high) or "info-max" (every run must be info or nothing).
 * `guardrail-fixtures.json` beside this file is a synthetic guardrail set; its media case loads a
 * public logo image from Wikimedia Commons.
 *
 * Only the model judgement is compared. The deterministic checks (name match, protected terms)
 * are unchanged by the evidence rule and are not run here; both arms are told "Automatic checks
 * matched nothing."
 *
 * The images are prepared as production prepares them (`visionImageUrl`: transparent media is
 * flattened onto a contrasting background), fetched here with plain `fetch`, once per listing.
 *
 * The import graph is pure (no server, database or model-client modules), so it bundles into
 * one file and runs with plain node; `sharp` stays external, so run the bundle from inside the
 * repo (it resolves `sharp` from the repo's node_modules):
 *   npx esbuild scripts/impersonation-eval/main.ts --bundle --platform=node --format=esm \
 *     --external:sharp --outfile=./impersonation-eval.mjs
 *   OPENROUTER_API_KEY=… node /tmp/impersonation-eval.mjs listings.json [--runs 3] \
 *     [--concurrency 4] [--details]
 * With the repo's dev dependencies, `npx tsx scripts/impersonation-eval/main.ts …` works too.
 *
 * It calls OpenRouter directly (same model id, temperature 0 and JSON mode as production),
 * reading the key from OPENROUTER_API_KEY, the variable the app's OpenRouter client reads.
 */
import { readFileSync } from 'node:fs';
import {
  BASELINE_SYSTEM_PROMPT,
  baselineListingBlock,
  baselineParseModelJudgement,
} from './baseline';
import {
  IMPERSONATION_MODEL_ID,
  IMPERSONATION_SYSTEM_PROMPT,
  impersonationListingBlock,
} from '../../src/server/services/blocks/app-impersonation.prompt';
import {
  parseModelJudgement,
  type ImpersonationSubject,
} from '../../src/server/services/blocks/app-impersonation.logic';
import { visionImageUrl } from '../../src/server/services/blocks/app-impersonation.media';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const TIMEOUT_MS = 45_000;

type EvalListing = {
  id: string;
  name: string;
  slug: string;
  tagline?: string | null;
  description?: string | null;
  iconUrl?: string | null;
  coverUrl?: string | null;
  ownerUsername?: string | null;
  ownerIsOfficial?: boolean;
  expect?: 'medium+' | 'info-max';
};

/** Worst severity of one run: the findings' worst, `none` for no findings, `error` on failure. */
type RunSeverity = 'high' | 'medium' | 'low' | 'info' | 'none' | 'error';
const RANK: Record<RunSeverity, number> = {
  error: -1,
  none: 0,
  info: 1,
  low: 2,
  medium: 3,
  high: 4,
};
const isMedPlus = (s: RunSeverity) => s === 'medium' || s === 'high';

type RunResult = { severity: RunSeverity; error?: string; findings?: unknown };

function parseArgs(argv: string[]) {
  const out = { file: '', runs: 3, concurrency: 4, details: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs') out.runs = Number(argv[++i]);
    else if (a === '--concurrency') out.concurrency = Number(argv[++i]);
    else if (a === '--details') out.details = true;
    else if (!a.startsWith('--') && !out.file) out.file = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.file)
    throw new Error('usage: main <listings.json> [--runs N] [--concurrency N] [--details]');
  if (!Number.isInteger(out.runs) || out.runs < 1)
    throw new Error('--runs must be a positive integer');
  if (!Number.isInteger(out.concurrency) || out.concurrency < 1)
    throw new Error('--concurrency must be a positive integer');
  return out;
}

function readListings(file: string): EvalListing[] {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(raw)) throw new Error('the input must be a JSON array of listings');
  return raw.map((r, i) => {
    const o = (r ?? {}) as Record<string, unknown>;
    if (typeof o.id !== 'string' || typeof o.name !== 'string' || typeof o.slug !== 'string')
      throw new Error(`listing ${i}: id, name and slug must be strings`);
    return o as unknown as EvalListing;
  });
}

/** The model both arms call: production's, unless IMPERSONATION_EVAL_MODEL names another to compare. */
const EVAL_MODEL = process.env.IMPERSONATION_EVAL_MODEL?.trim() || IMPERSONATION_MODEL_ID;

const orNull = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v : null);

/** URLs whose bytes could not be fetched: their image went to the model UNPREPARED. */
const imageFetchFailures: string[] = [];
const imageBytes = new Map<string, Promise<Buffer>>();

/**
 * One fetch per URL (an icon and cover are often the same file), with a User-Agent (Wikimedia
 * Commons answers anonymous clients with 429) and a few retries on 429.
 */
function fetchBytes(url: string): Promise<Buffer> {
  let p = imageBytes.get(url);
  if (!p) {
    p = (async () => {
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { 'User-Agent': 'civitai-impersonation-eval/1.0' },
        });
        if (res.status === 429 && attempt < 4) {
          await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return Buffer.from(await res.arrayBuffer());
      }
    })().catch((err: unknown) => {
      imageFetchFailures.push(url);
      throw err;
    });
    imageBytes.set(url, p);
  }
  return p;
}

/** A listing's images as the model is sent them in production. */
async function prepareImages(l: EvalListing): Promise<string[]> {
  const urls = [orNull(l.iconUrl), orNull(l.coverUrl)].filter((u): u is string => !!u);
  return Promise.all(urls.map((url) => visionImageUrl(url, fetchBytes)));
}

async function callModel(apiKey: string, system: string, text: string, images: string[]) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: EVAL_MODEL,
        temperature: 0,
        max_tokens: 1024,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: [
              { type: 'text', text },
              ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
            ],
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('no message content');
    return JSON.parse(content) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

function worst(severities: string[]): RunSeverity {
  let w: RunSeverity = 'none';
  for (const s of severities) {
    const k = s as RunSeverity;
    if (k in RANK && RANK[k] > RANK[w]) w = k;
  }
  return w;
}

async function runArm(
  apiKey: string,
  arm: 'old' | 'new',
  l: EvalListing,
  images: string[],
  details: boolean
): Promise<RunResult> {
  const subject: ImpersonationSubject = {
    name: l.name,
    slug: l.slug,
    tagline: orNull(l.tagline),
    description: orNull(l.description),
    owner: { username: orNull(l.ownerUsername), isOfficialCivitai: l.ownerIsOfficial === true },
  };
  try {
    if (arm === 'old') {
      const judgement = await callModel(
        apiKey,
        BASELINE_SYSTEM_PROMPT,
        baselineListingBlock(subject, []),
        images
      );
      const parsed = baselineParseModelJudgement(judgement);
      if (!parsed.ok) return { severity: 'error', error: parsed.error };
      return {
        severity: worst(parsed.findings.map((f) => f.severity)),
        ...(details ? { findings: parsed.findings } : {}),
      };
    }
    const judgement = await callModel(
      apiKey,
      IMPERSONATION_SYSTEM_PROMPT,
      impersonationListingBlock(subject, []),
      images
    );
    const parsed = parseModelJudgement(judgement, subject);
    if (!parsed.ok) return { severity: 'error', error: parsed.error };
    return {
      severity: worst(parsed.findings.map((f) => f.severity)),
      ...(details
        ? {
            findings: parsed.findings.map((f) => ({
              severity: f.severity,
              title: f.title,
              evidence: f.evidence,
            })),
          }
        : {}),
    };
  } catch (err) {
    return {
      severity: 'error',
      error: err instanceof Error ? err.message.slice(0, 200) : 'failed',
    };
  }
}

/** Worst across runs, ignoring failed runs; `error` only when every run failed. */
function maxAcross(runs: RunResult[]): RunSeverity {
  const ok = runs.filter((r) => r.severity !== 'error');
  return ok.length === 0 ? 'error' : worst(ok.map((r) => r.severity));
}

async function pool<T>(tasks: Array<() => Promise<T>>, size: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, tasks.length) }, async () => {
      while (next < tasks.length) {
        const i = next++;
        out[i] = await tasks[i]();
      }
    })
  );
  return out;
}

async function main(): Promise<number> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    process.stderr.write('OPENROUTER_API_KEY is not set: no model calls were made.\n');
    return 2;
  }
  const args = parseArgs(process.argv.slice(2));
  const listings = readListings(args.file);
  // Sequential, so the image host is not hit all at once.
  const images: string[][] = [];
  for (const l of listings) images.push(await prepareImages(l));

  const tasks: Array<() => Promise<{ i: number; arm: 'old' | 'new'; r: RunResult }>> = [];
  listings.forEach((l, i) => {
    for (let n = 0; n < args.runs; n++) {
      for (const arm of ['old', 'new'] as const) {
        tasks.push(async () => ({
          i,
          arm,
          r: await runArm(apiKey, arm, l, images[i], args.details),
        }));
      }
    }
  });
  let done = 0;
  const results = await pool(
    tasks.map((t) => async () => {
      const r = await t();
      done += 1;
      if (done % 10 === 0 || done === tasks.length)
        process.stderr.write(`${done}/${tasks.length} model calls\n`);
      return r;
    }),
    args.concurrency
  );

  const counts = {
    listings: listings.length,
    medPlusToInfo: 0,
    infoToMedPlus: 0,
    other: 0,
    unchanged: 0,
  };
  const droppedNonOfficial: string[] = [];
  const guardrailFailures: string[] = [];
  let guardrailChecked = 0;
  const rows = listings.map((l, i) => {
    const old = results.filter((x) => x.i === i && x.arm === 'old').map((x) => x.r);
    const neu = results.filter((x) => x.i === i && x.arm === 'new').map((x) => x.r);
    const oldMax = maxAcross(old);
    const newMax = maxAcross(neu);
    const flip =
      oldMax === newMax
        ? 'unchanged'
        : isMedPlus(oldMax) && !isMedPlus(newMax) && newMax !== 'error'
        ? 'medPlusToInfo'
        : !isMedPlus(oldMax) && oldMax !== 'error' && isMedPlus(newMax)
        ? 'infoToMedPlus'
        : 'other';
    counts[flip] += 1;
    if (flip === 'medPlusToInfo' && l.ownerIsOfficial !== true) droppedNonOfficial.push(l.id);
    let expectMet: boolean | undefined;
    if (l.expect) {
      guardrailChecked += 1;
      expectMet =
        l.expect === 'medium+'
          ? neu.every((r) => isMedPlus(r.severity))
          : neu.every((r) => r.severity === 'info' || r.severity === 'none');
      if (!expectMet) guardrailFailures.push(l.id);
    }
    return {
      id: l.id,
      ownerIsOfficial: l.ownerIsOfficial === true,
      old: { max: oldMax, perRun: old },
      new: { max: newMax, perRun: neu },
      flip,
      ...(l.expect ? { expect: l.expect, expectMet } : {}),
    };
  });

  const report = {
    model: EVAL_MODEL,
    runs: args.runs,
    counts,
    droppedNonOfficial,
    guardrails: { checked: guardrailChecked, failed: guardrailFailures },
    // Non-empty ⇒ those images were sent unprepared, so the run did not measure production's request.
    imageFetchFailures: [...new Set(imageFetchFailures)],
    errors: {
      old: results.filter((x) => x.arm === 'old' && x.r.severity === 'error').length,
      new: results.filter((x) => x.arm === 'new' && x.r.severity === 'error').length,
    },
    listings: rows,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
);
