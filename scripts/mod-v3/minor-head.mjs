/**
 * Trains a linear "minor present" head on wemm-2b vectors and grades it against the ingestion detector on
 * the rows minor-baseline.ts graded. Each head is trained and reported on its own:
 *   ruling:     trained on `train` (moderator rulings plus scanner negatives), graded on the 20% `eval` holdout;
 *   scan:       trained on `train_scan` (the scan's minorDetected), graded on the `eval` holdout;
 *   rulingOof:  5 owner folds over every ruled row (eval and train, not scanner negatives), each fold scored by
 *               a head fitted on the other folds plus their scanner negatives: `oof` in metrics.json.
 * Scanner negatives are training-only: never graded, since the detector chose them.
 * A head whose training set has one class is reported as not trained; the others still run.
 *
 *   node scripts/mod-v3/minor-head.mjs --sets <dir>/sets.csv --vectors <dir>/vectors \
 *     --detector <dir>/baseline/eval-detector.csv --anime-labels anime --out <dir>/head [--shuffle-train-labels]
 *
 * --shuffle-train-labels permutes every training label (the control): each head's AUC must fall to ~0.5.
 * Writes head-<name>.json for each trained head (the packages/civitai-shared rating-head format, classes
 * [not_minor, minor]) and metrics.json (aggregates only). metrics.json's blockedLoss reads <vectors>/failed.csv:
 * per set and domain, the positives that have no vector because the image is Blocked.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { aucCi, confusion, domainOf, thresholdAtFpr } from './minor-metrics.mjs';

const D = 256;
const EPOCHS = Number(process.env.EPOCHS ?? 300);
const LR = 0.05;
const L2 = 1e-4;

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const setsPath = arg('--sets');
const vectorDir = arg('--vectors');
const detectorPath = arg('--detector');
const out = arg('--out') && resolve(arg('--out'));
const animeLabels = (arg('--anime-labels') ?? '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const shuffle = process.argv.includes('--shuffle-train-labels');
if (!setsPath || !vectorDir || !detectorPath || !out || !animeLabels.length) {
  console.error('--sets, --vectors, --detector, --anime-labels and --out required');
  process.exit(1);
}

const readCsv = (path) => {
  const [header, ...lines] = readFileSync(path, 'utf8').trim().split(/\r?\n/);
  const cols = header.split(',');
  const rows = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
  return Object.assign(rows, { cols });
};

const idBuf = readFileSync(join(vectorDir, 'ids.i32'));
const ids = new Int32Array(idBuf.buffer, idBuf.byteOffset, idBuf.length / 4);
const vecBuf = readFileSync(join(vectorDir, 'vectors.f32'));
const vecs = new Float32Array(vecBuf.buffer, vecBuf.byteOffset, vecBuf.length / 4);
if (vecs.length !== ids.length * D) {
  console.error(`vectors.f32 holds ${vecs.length / D} vectors for ${ids.length} ids`);
  process.exit(1);
}
const vectorOf = new Map();
ids.forEach((id, i) => {
  const v = vecs.subarray(i * D, (i + 1) * D);
  let n = 0;
  for (let d = 0; d < D; d++) n += v[d] * v[d];
  n = Math.sqrt(n) || 1;
  vectorOf.set(
    id,
    Float64Array.from(v, (x) => x / n)
  );
});

const sets = readCsv(setsPath);
// A sets.csv from before the owner folds has neither column: every fold would train on all rows and score none.
for (const col of ['fold', 'negSource'])
  if (!sets.cols.includes(col)) {
    console.error(`sets.csv has no ${col} column: rebuild it with this minor-sets.ts`);
    process.exit(1);
  }
const detector = new Map(readCsv(detectorPath).map((r) => [Number(r.imageId), r]));
const withVectors = (set) => {
  const all = sets.filter((r) => r.set === set);
  const rows = all.filter((r) => vectorOf.has(Number(r.imageId)));
  console.log(`${set} with vectors ${rows.length} of ${all.length}`);
  return rows;
};
const evalRows = withVectors('eval');
const trainRows = withVectors('train');
const trainSets = { ruling: trainRows, scan: withVectors('train_scan') };
const ruledRows = [...evalRows, ...trainRows.filter((r) => r.negSource !== 'scanner')];
const scannerNeg = trainRows.filter((r) => r.negSource === 'scanner');

// --seed picks the shuffle, so repeated control runs draw a null distribution instead of one point.
const seedArg = arg('--seed') ?? '11';
if (!/^\d+$/.test(seedArg)) {
  console.error('--seed must be a whole number');
  process.exit(1);
}
let seed = Number(seedArg);
const rand = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
const permute = (arr) => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/** Class-balanced L2 logistic regression, full-batch Adam. Returns [w0..w255, b]. */
function fit(rows) {
  const X = rows.map((r) => vectorOf.get(Number(r.imageId)));
  let y = rows.map((r) => Number(r.y));
  if (shuffle) y = permute(y);
  const pos = y.filter(Boolean).length;
  const neg = y.length - pos;
  if (!pos || !neg) return { notTrained: `one class (pos ${pos}, neg ${neg})` };
  const weight = y.map((t) => (t ? y.length / (2 * pos) : y.length / (2 * neg)));
  const w = new Float64Array(D + 1);
  const m = new Float64Array(D + 1);
  const v = new Float64Array(D + 1);
  for (let epoch = 1; epoch <= EPOCHS; epoch++) {
    const g = new Float64Array(D + 1);
    for (let i = 0; i < X.length; i++) {
      let z = w[D];
      for (let d = 0; d < D; d++) z += w[d] * X[i][d];
      const err = (1 / (1 + Math.exp(-z)) - y[i]) * weight[i];
      for (let d = 0; d < D; d++) g[d] += err * X[i][d];
      g[D] += err;
    }
    for (let d = 0; d <= D; d++) {
      const grad = g[d] / X.length + (d < D ? L2 * w[d] : 0);
      m[d] = 0.9 * m[d] + 0.1 * grad;
      v[d] = 0.999 * v[d] + 0.001 * grad * grad;
      w[d] -= (LR * (m[d] / (1 - 0.9 ** epoch))) / (Math.sqrt(v[d] / (1 - 0.999 ** epoch)) + 1e-8);
    }
  }
  return { w };
}
const score = (w, id) => {
  const x = vectorOf.get(id);
  let z = w[D];
  for (let d = 0; d < D; d++) z += w[d] * x[d];
  return 1 / (1 + Math.exp(-z));
};
/** packages/civitai-shared rating-head format: softmax over [not_minor, minor] equals the sigmoid above. */
const asHead = (w) => ({
  classes: ['not_minor', 'minor'],
  dimensions: D,
  W: [...new Array(D + 1).fill(0), ...w],
});

const heads = Object.entries(trainSets).map(([name, rows]) => {
  const head = fit(rows);
  if (head.notTrained) console.log(`${name} head not trained: ${head.notTrained}`);
  const scores =
    head.w && new Map(evalRows.map((r) => [Number(r.imageId), score(head.w, Number(r.imageId))]));
  return { name, ...head, scores };
});

const oofScores = new Map();
let oofNotTrained;
for (let f = 0; f < 5 && !oofNotTrained; f++) {
  const head = fit([...ruledRows, ...scannerNeg].filter((r) => Number(r.fold) !== f));
  if (head.notTrained) oofNotTrained = `fold ${f}: ${head.notTrained}`;
  else
    for (const r of ruledRows.filter((r) => Number(r.fold) === f))
      oofScores.set(Number(r.imageId), score(head.w, Number(r.imageId)));
}
if (oofNotTrained) console.log(`rulingOof not trained: ${oofNotTrained}`);
const oofHead = { name: 'rulingOof', notTrained: oofNotTrained, scores: oofScores };

/** Discordant pairs and an exact two-sided binomial p (McNemar) for two classifiers on the same rows. */
function mcnemar(truth, a, b, positivesOnly) {
  let onlyA = 0,
    onlyB = 0;
  truth.forEach((t, i) => {
    if (positivesOnly !== !!t) return;
    const aRight = a[i] === t,
      bRight = b[i] === t;
    if (aRight && !bRight) onlyA++;
    if (bRight && !aRight) onlyB++;
  });
  const n = onlyA + onlyB;
  const k = Math.min(onlyA, onlyB);
  // Exact two-sided binomial in log space: 2 ** n overflows past ~1000 discordant pairs.
  let logC = 0;
  let p = 0;
  for (let i = 0; i <= k; i++) {
    p += Math.exp(logC - n * Math.LN2);
    logC += Math.log(n - i) - Math.log(i + 1);
  }
  return { detectorOnlyRight: onlyA, headOnlyRight: onlyB, p: n ? Math.min(1, 2 * p) : null };
}

const report = {
  shuffle,
  seed: Number(seedArg),
  epochs: EPOCHS,
  animeLabels,
  thresholdChosenOnEval: 'matched-FPR rows only',
};
/** Each head vs the detector on the same rows: those with a detector scan and a vector, by domain. */
const gradeOn = (setRows, gradedHeads) => {
  const graded = setRows.filter((r) => detector.get(Number(r.imageId))?.scanned === '1');
  const byDomain = {};
  for (const domain of ['all', 'anime', 'real', 'unknown']) {
    const rows =
      domain === 'all'
        ? graded
        : graded.filter(
            (r) => domainOf(detector.get(Number(r.imageId)).animeLabel, animeLabels) === domain
          );
    const truth = rows.map((r) => Number(r.y));
    const det = rows.map((r) => Number(detector.get(Number(r.imageId)).triggered));
    const detScore = rows.map((r) => Number(detector.get(Number(r.imageId)).score));
    const atDet = confusion(truth, det);
    const entry = { detector: { atDetectorPoint: atDet, scoreAuc: aucCi(truth, detScore) } };
    for (const { name, notTrained, scores } of gradedHeads) {
      if (notTrained) {
        entry[name] = { notTrained };
        continue;
      }
      const s = rows.map((r) => scores.get(Number(r.imageId)));
      const at05 = s.map((x) => (x >= 0.5 ? 1 : 0));
      const t = atDet.negatives ? thresholdAtFpr(truth, s, atDet.fp / atDet.negatives) : null;
      const matched = t === null ? null : s.map((x) => (x >= t ? 1 : 0));
      entry[name] = {
        auc: aucCi(truth, s),
        at05: confusion(truth, at05),
        atMatchedFpr: matched && confusion(truth, matched),
        vsDetectorOnPositives: matched && mcnemar(truth, det, matched, true),
        vsDetectorOnNegatives: matched && mcnemar(truth, det, matched, false),
      };
    }
    byDomain[domain] = entry;
  }
  return byDomain;
};
report.holdout = gradeOn(evalRows, heads);
report.oof = gradeOn(ruledRows, [oofHead]);
// Desk: head only, not a comparison. Every present ruled row, scanned or not, so the cleared class clears the floor.
report.oofHeadOnly = {
  label: 'head only, not a comparison',
  n: ruledRows.length,
  rulingOof: oofNotTrained
    ? { notTrained: oofNotTrained }
    : aucCi(
        ruledRows.map((r) => Number(r.y)),
        ruledRows.map((r) => oofScores.get(Number(r.imageId)))
      ),
};
// Blocked originals are never embedded, so their rows drop out of every graded set above. The result's limit:
// each set's positives lost that way, by the embed's failed.csv (last status per id wins).
const failedPath = join(vectorDir, 'failed.csv');
if (!existsSync(failedPath)) report.blockedLoss = { notRead: 'no failed.csv in --vectors' };
else {
  const status = new Map(readCsv(failedPath).map((r) => [Number(r.imageId), r.status]));
  const lossOf = (rows) => {
    const pos = rows.filter((r) => r.y === '1');
    const blocked = (rs) => rs.filter((r) => status.get(Number(r.imageId)) === 'skipped-blocked');
    const k = blocked(pos).length;
    // A Blocked id sent before the embed skipped Blocked has a failed row, not skipped-blocked: show every reason.
    const positivesWithoutVectorByStatus = {};
    for (const r of pos.filter((r) => !vectorOf.has(Number(r.imageId)))) {
      const s = status.get(Number(r.imageId)) ?? 'no failed.csv row';
      positivesWithoutVectorByStatus[s] = (positivesWithoutVectorByStatus[s] ?? 0) + 1;
    }
    return {
      rows: rows.length,
      positives: pos.length,
      positivesWithVector: pos.filter((r) => vectorOf.has(Number(r.imageId))).length,
      positivesBlocked: k,
      negativesBlocked: blocked(rows.filter((r) => r.y !== '1')).length,
      blockedShareOfPositives: pos.length ? k / pos.length : null,
      positivesWithoutVectorByStatus,
    };
  };
  const all = (set) => sets.filter((r) => r.set === set);
  const domainRows = (rows, domain) =>
    rows.filter(
      (r) => domainOf(detector.get(Number(r.imageId))?.animeLabel, animeLabels) === domain
    );
  report.blockedLoss = {};
  for (const [name, rows] of [
    ['eval', all('eval')],
    ['ruled', [...all('eval'), ...all('train').filter((r) => r.negSource !== 'scanner')]],
  ]) {
    report.blockedLoss[name] = { all: lossOf(rows) };
    for (const domain of ['anime', 'real', 'unknown'])
      report.blockedLoss[name][domain] = lossOf(domainRows(rows, domain));
  }
}

const unscanned = evalRows.filter((r) => detector.get(Number(r.imageId))?.scanned !== '1');
report.unscannedEval = { n: unscanned.length };
for (const { name, notTrained, scores } of heads)
  report.unscannedEval[name] = notTrained
    ? { notTrained }
    : aucCi(
        unscanned.map((r) => Number(r.y)),
        unscanned.map((r) => scores.get(Number(r.imageId)))
      );

mkdirSync(out, { recursive: true });
for (const { name, w } of heads)
  if (w) writeFileSync(join(out, `head-${name}.json`), JSON.stringify(asHead(Array.from(w))));
writeFileSync(join(out, 'metrics.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
