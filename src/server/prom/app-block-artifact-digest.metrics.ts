// App Blocks artifact-digest SHADOW comparison (`~/shared/utils/app-artifact-digest`): one
// increment per live build callback that reported the digest of its output, while the
// `app-blocks-artifact-digest` flag is on, labelled by how it compares with the digest recorded at
// approve (the non-binding approved-digest shadow): match | mismatch | no_reviewed_digest. Measured
// only; nothing is enforced on it. The name has no `civitai_` prefix on purpose: it is the name the
// design and its dashboards use.
//
// 🔴 CARDINALITY: one label, a closed set of three, seeded at 0. No slug or sha: per-app detail is
// on the publish request rows (approved-digest shadow vs shipped digest).
//
// HOW TO READ IT: a per-pod counter that resets on restart; read it with a range function across
// pods, e.g. `sum(max_over_time(app_blocks_artifact_digest_compare_total[1d])) by (result)`.
//
// Same registry rules as `app-block-build.metrics.ts`: get-or-create against the DEFAULT registry.
import client, { type Counter, type Registry } from 'prom-client';

import type { ArtifactDigestComparison } from '~/shared/utils/app-artifact-digest';

export const APP_BLOCK_ARTIFACT_DIGEST_COMPARE_METRIC = 'app_blocks_artifact_digest_compare_total';

const RESULTS: readonly ArtifactDigestComparison[] = ['match', 'mismatch', 'no_reviewed_digest'];

const HELP =
  'App Block live builds that reported an output digest, by how it compares with the digest ' +
  'recorded at approve (the reviewed build; non-binding): match | mismatch | no_reviewed_digest. Shadow ' +
  'measurement only. Per-pod counter; read with range functions.';

function getOrCreateCounter(reg: Registry): Counter<string> {
  const existing = reg.getSingleMetric(APP_BLOCK_ARTIFACT_DIGEST_COMPARE_METRIC) as
    | Counter<string>
    | undefined;
  if (existing) return existing;
  return new client.Counter({
    name: APP_BLOCK_ARTIFACT_DIGEST_COMPARE_METRIC,
    help: HELP,
    labelNames: ['result'],
    registers: [reg],
  });
}

/** Get-or-create the counter and seed every result at 0. Idempotent. */
export function ensureRegisterAppBlockArtifactDigestMetrics(
  reg: Registry = client.register
): Counter<string> {
  const counter = getOrCreateCounter(reg);
  for (const result of RESULTS) counter.inc({ result }, 0);
  return counter;
}

/** Count one comparison. Never throws: telemetry must not break a build callback. */
export function recordArtifactDigestComparison(result: ArtifactDigestComparison): void {
  try {
    if (!RESULTS.includes(result)) return;
    getOrCreateCounter(client.register).inc({ result });
  } catch {
    // never throw from telemetry
  }
}
