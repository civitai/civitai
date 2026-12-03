#!/usr/bin/env node
/**
 * Offline rating head on wemm-2b vectors, compared with the scanner level on the same held-out ids.
 *
 *   node scripts/mod-v3/rating-head.mjs --audit audit.csv --labels export.csv --vectors <dir> --out <dir>
 *   node scripts/mod-v3/rating-head.mjs --audit audit.csv --labels export.csv --plan-vectors <ids.csv> --seed <s>
 *     [--knights-sample 50000]   writes the ids to fetch vectors for (train, held-out moderator ids, a seeded sample
 *     of knights-only held-out ids) and exits, after the controls and before any vector is read
 *
 * 1. Controls, before training; any failure exits 1: every audit leg has leaked = 0; each leg's dropped control id is
 *    absent from the labels and vectors (a leg with no instance is reported as such, not as proven); the kept control is
 *    present; the export holds exactly the audit's kept image count.
 * 2. Split, by splitKey (pHash, else contentHash, else id) group: a group with any image a moderator rated or reviewed (a mod_* row, or
 *    modTouched) is held out whole, and one other group in five. Training reads Knights consensus on the rest.
 * 3. Head. Multinomial logistic regression on the L2-normalised vector, argmax only: no thresholds.
 * 4. Report. Per held-out set: n, probe accuracy and macro-F1; the pre-verdict level (resolvedFromLevel) on the ids
 *    that have one, with probe accuracy on those same ids and an exact McNemar test; ratingV2 n = 0 (not stored per
 *    image). The head is kept only if it beats that baseline on mod_confirmed with p < 0.05.
 *    --tag-levels <tag-levels.csv> (from tag-levels.mjs) adds the machine-tag level as mod_locked's baseline and as a
 *    second knights_heldout baseline (its calibration), and reports keepHeadOnLocked by the same rule; keepHead is
 *    unchanged. --tag-variant picks the column (default tagLevel). The proxy counts only if it agrees with
 *    resolvedFromLevel on knights rows at PROXY_MIN_AGREEMENT or better; below that keepHeadOnLocked is "inconclusive".
 *    --v2-levels <v2.csv> (from rate-v2.ts) --v2-map <map.json> --v2-map-sha256 <hex> adds the v2 rater on mod_locked
 *    (mod_locked_v2) and a coarse mature/not comparison at the map's matureCut. The map is kept off the repo; a hash
 *    mismatch exits 1 before any v2 score is read. mod_locked_v2_posthoc_no_restricted repeats it without the ids the
 *    rater flagged restricted, with their count: a post-hoc reading, labelled so in the report. With v2 it also reports
 *    ageBands (the paired mod_locked ids in four id quartiles, head and v2 on each) and modLockedNoVectorV2 (v2 alone on
 *    the mod_locked ids with no vector).
 *    --reweight-train weights the loss so each class counts at its share of the planned train ids (vector or not), for a
 *    partial vector delivery; report.trainClasses records both mixes and the weights. knights_heldout always carries
 *    probeReweightedToPlannedMix, the probe's per-class accuracy weighted to the planned held-out knights mix.
 *
 * Writes report.json, head.json (weights) and manifest.json to --out (an absolute path). All stay on the desk.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DIMENSIONS = 256;
const CLASSES = ['1', '2', '4', '8', '16'];
const MOD_SETS = ['mod_confirmed', 'mod_locked'];
/** Pre-registered by the project lead (2026-12-01) before any proxy run; do not tune it to a result. */
const PROXY_MIN_AGREEMENT = 0.8;
const EPOCHS = Number(process.env.EPOCHS ?? 20);
const BATCH = 512;
const LR = 0.01;
const L2 = 1e-5;

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const auditPath = arg('--audit');
const labelsPath = arg('--labels');
const vectorDir = arg('--vectors');
const out = arg('--out') && resolve(arg('--out'));
// --plan-vectors <ids.csv>: write the ids whose vectors this run needs and exit, before any vector is read.
const planPath = arg('--plan-vectors') && resolve(arg('--plan-vectors'));
if (!auditPath || !labelsPath || (!planPath && (!vectorDir || !out)))
  throw new Error('--audit, --labels, --vectors, --out required (or --plan-vectors)');
const tagLevelsPath = arg('--tag-levels');
const tagVariant = arg('--tag-variant') ?? 'tagLevel';
if (!['tagLevel', 'tagLevelEnabled'].includes(tagVariant)) throw new Error('Bad --tag-variant');

function readCsv(path) {
  const [header, ...lines] = readFileSync(path, 'utf8').trim().split(/\r?\n/);
  const cols = header.split(',');
  return lines.map((line) => Object.fromEntries(line.split(',').map((v, i) => [cols[i], v])));
}

// --- vectors
const row = new Map();
let vectors;
if (!planPath) {
  const idBuf = readFileSync(join(vectorDir, 'ids.i32'));
  const vecBuf = readFileSync(join(vectorDir, 'vectors.f32'));
  const vecIds = new Int32Array(idBuf.buffer, idBuf.byteOffset, idBuf.byteLength / 4);
  vectors = new Float32Array(vecBuf.buffer, vecBuf.byteOffset, vecBuf.byteLength / 4);
  if (vectors.length !== vecIds.length * DIMENSIONS)
    throw new Error('ids.i32 and vectors.f32 disagree');
  for (let i = 0; i < vecIds.length; i++) row.set(vecIds[i], i);
  for (let i = 0; i < vecIds.length; i++) {
    let norm = 0;
    for (let d = 0; d < DIMENSIONS; d++) norm += vectors[i * DIMENSIONS + d] ** 2;
    norm = Math.sqrt(norm) || 1;
    for (let d = 0; d < DIMENSIONS; d++) vectors[i * DIMENSIONS + d] /= norm;
  }
}

// --- labels: imageId -> { <source>: value, scanner: { <source>: level }, modTouched, splitKey }
const images = new Map();
const labelRows = readCsv(labelsPath);
const offClass = {};
for (const r of labelRows) {
  const id = Number(r.imageId);
  const image = images.get(id) ?? { scanner: {}, sources: new Set() };
  image.sources.add(r.source);
  if (CLASSES.includes(r.value)) image[r.source] = r.value;
  else offClass[r.source] = (offClass[r.source] ?? 0) + 1;
  if (r.scanner) image.scanner[r.source] = r.scanner;
  if (r.modTouched === 'true') image.modTouched = true;
  image.splitKey = Number(r.splitKey);
  images.set(id, image);
}

// The machine-tag level, a proxy for the scanner where the stored level is a ruling (tag-levels.mjs).
if (tagLevelsPath)
  for (const r of readCsv(tagLevelsPath)) {
    const image = images.get(Number(r.imageId));
    if (image) image.scanner.tag = r[tagVariant];
  }

// The v2 rater's level from its raw axes, through a map fixed by hash before any score is read.
const v2LevelsPath = arg('--v2-levels');
const v2 = v2LevelsPath && {
  status: {},
  restricted: { true: 0, false: 0, empty: 0 },
  excludedMissingRestricted: 0,
};
let v2Map;
if (v2LevelsPath) {
  const mapPath = arg('--v2-map');
  const want = arg('--v2-map-sha256');
  if (!mapPath || !want) throw new Error('--v2-levels needs --v2-map and --v2-map-sha256');
  const mapBytes = readFileSync(mapPath);
  const got = createHash('sha256').update(mapBytes).digest('hex');
  if (got !== want) {
    console.error(`v2 map sha256 ${got} is not the recorded ${want}; no v2 score read`);
    process.exit(1);
  }
  v2Map = JSON.parse(mapBytes.toString('utf8'));
  v2.mapSha256 = got;
  for (const r of readCsv(v2LevelsPath)) {
    v2.status[r.status] = (v2.status[r.status] ?? 0) + 1;
    if (r.status !== 'ok') continue;
    const restricted =
      r.restricted === 'true' ? 'true' : r.restricted === 'false' ? 'false' : 'empty';
    v2.restricted[restricted]++;
    if (restricted === 'empty' && v2Map.missingRestricted === 'exclude') {
      v2.excludedMissingRestricted++;
      continue;
    }
    const level = Math.max(
      Number(v2Map.sexual[r.sexual]),
      Number(v2Map.violence[r.violence]),
      restricted === 'true' ? Number(v2Map.restricted) : 0
    );
    const image = images.get(Number(r.imageId));
    if (image && Number.isFinite(level)) {
      image.scanner.v2 = String(level);
      if (restricted === 'true') image.v2Restricted = true;
    }
  }
}

// --- 1. controls. Any failure exits 1 before training.
const audit = readCsv(auditPath);
const failures = [];
const controls = [];
for (const r of audit) {
  if (['candidates', 'dropped'].includes(r.leg)) continue;
  const images_ = Number(r.images);
  if (r.kind !== 'info' && Number(r.leaked) > 0)
    failures.push(`${r.leg}: ${r.leaked} kept images match it`);
  if (!r.control_id) {
    if (r.leg === 'kept') failures.push('kept: no kept image');
    controls.push({ leg: r.leg, images: images_, controlId: null, proof: 'no instance to prove' });
    continue;
  }
  const id = Number(r.control_id);
  const present = images.has(id) || row.has(id);
  const ok = r.leg === 'kept' ? images.has(id) : !present;
  if (!ok) failures.push(`${r.leg}: control ${r.leg === 'kept' ? 'missing' : 'present'}`);
  controls.push({ leg: r.leg, images: images_, controlId: id, leaked: Number(r.leaked), ok });
}
// The two files agree: the export holds exactly the images the audit kept.
const auditKept = Number(audit.find((r) => r.leg === 'kept')?.images);
if (audit.find((r) => r.leg === 'complete')?.images !== '1')
  failures.push('audit is from an incomplete export (a pilot): run the full export');
if (auditKept !== images.size)
  failures.push(`export has ${images.size} images, audit kept ${auditKept}`);
console.log(JSON.stringify({ controls, auditKept, exportImages: images.size }, null, 1));
if (failures.length) {
  console.error(`control check failed:\n  ${failures.join('\n  ')}`);
  process.exit(1);
}

// --- 2. split. Any image a moderator rated or reviewed is held out; the rest split by pHash-or-id group.
const train = [];
const heldOut = [];
let noVector = 0;
// A pHash group with any moderator-touched member is held out whole, so no twin of a held-out image trains.
const modLabelled = (image) => image.modTouched || MOD_SETS.some((s) => image.sources.has(s));
const heldGroups = new Set();
for (const image of images.values()) if (modLabelled(image)) heldGroups.add(image.splitKey);
const isHeld = (image) => heldGroups.has(image.splitKey) || image.splitKey % 5 === 0;

if (planPath) {
  // Every train id, every held-out id with a moderator label, and a fixed sample of the knights-only held-out ids
  // (ranked by sha256 of seed:id, so the sample is set by --seed before any vector is read).
  const sampleSize = Number(arg('--knights-sample') ?? 50000);
  const seed = arg('--seed');
  if (!seed || !Number.isInteger(sampleSize) || sampleSize < 0)
    throw new Error('--plan-vectors needs --seed and a whole --knights-sample');
  const trainIds = [];
  const modIds = [];
  const knightsIds = [];
  for (const [id, image] of images) {
    const hasMod = MOD_SETS.some((s) => image[s] !== undefined);
    if (!isHeld(image)) {
      if (image.knights !== undefined) trainIds.push(id);
    } else if (hasMod) modIds.push(id);
    else if (image.knights !== undefined) knightsIds.push(id);
  }
  const rank = (id) => createHash('sha256').update(`${seed}:${id}`).digest('hex');
  const sample = knightsIds
    .map((id) => [rank(id), id])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, sampleSize)
    .map(([, id]) => id);
  const ids = [...trainIds, ...modIds, ...sample].sort((a, b) => a - b);
  const text = `imageId\n${ids.join('\n')}\n`;
  writeFileSync(planPath, text);
  console.log(
    JSON.stringify({
      seed,
      train: trainIds.length,
      heldOutMod: modIds.length,
      heldOutKnights: knightsIds.length,
      knightsSample: sample.length,
      ids: ids.length,
      sha256: createHash('sha256').update(text).digest('hex'),
    })
  );
  process.exit(0);
}

// Class counts over every id the split assigns, vector or not: what a partial vector delivery is measured against.
const plannedTrain = {};
const plannedHeldKnights = {};
for (const [id, image] of images) {
  if (!isHeld(image) && image.knights !== undefined)
    plannedTrain[image.knights] = (plannedTrain[image.knights] ?? 0) + 1;
  if (isHeld(image) && image.knights !== undefined && !MOD_SETS.some((s) => image[s] !== undefined))
    plannedHeldKnights[image.knights] = (plannedHeldKnights[image.knights] ?? 0) + 1;
  if (!row.has(id)) {
    noVector++;
    continue;
  }
  if (isHeld(image)) heldOut.push(id);
  else if (image.knights !== undefined) train.push(id);
}
const deliveredTrain = {};
for (const id of train)
  deliveredTrain[images.get(id).knights] = (deliveredTrain[images.get(id).knights] ?? 0) + 1;
const total = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);
// --reweight-train weights each train row by planned share / delivered share of its class, so the loss sees the
// planned class mix. Shares are over the classes that have delivered rows, so the weights average 1 over the delivered
// rows; a planned class with no delivered row cannot be restored, gets weight null and its planned rows are counted.
const reweight = process.argv.includes('--reweight-train');
const deliveredClasses = CLASSES.filter((c) => deliveredTrain[c]);
const plannedOnDelivered = deliveredClasses.reduce((a, c) => a + (plannedTrain[c] ?? 0), 0);
const classWeight = Object.fromEntries(
  CLASSES.map((c) => [
    c,
    !reweight
      ? 1
      : deliveredTrain[c]
      ? (plannedTrain[c] ?? 0) / plannedOnDelivered / (deliveredTrain[c] / total(deliveredTrain))
      : null,
  ])
);
const plannedWithoutDelivery = total(plannedTrain) - plannedOnDelivered;

// --- 3. head: softmax regression, Adam, mini-batch
const K = CLASSES.length;
const W = new Float64Array(K * (DIMENSIONS + 1));
const m = new Float64Array(W.length);
const v = new Float64Array(W.length);
let step = 0;
const logits = (r, outArr) => {
  for (let k = 0; k < K; k++) {
    const base = k * (DIMENSIONS + 1);
    let z = W[base + DIMENSIONS];
    for (let d = 0; d < DIMENSIONS; d++) z += W[base + d] * vectors[r * DIMENSIONS + d];
    outArr[k] = z;
  }
  return outArr;
};
const predict = (id) => {
  const z = logits(row.get(id), new Float64Array(K));
  let best = 0;
  for (let k = 1; k < K; k++) if (z[k] > z[best]) best = k;
  return CLASSES[best];
};

let seed = 1;
const rand = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
const order = train.slice();
// Control: --shuffle-train-labels trains on permuted labels, so held-out probe accuracy must fall to the base rate.
const trainLabel = new Map(train.map((id) => [id, images.get(id).knights]));
if (process.argv.includes('--shuffle-train-labels')) {
  const shuffled = train.map((id) => trainLabel.get(id));
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  train.forEach((id, i) => trainLabel.set(id, shuffled[i]));
}
const grad = new Float64Array(W.length);
const z = new Float64Array(K);
for (let epoch = 0; epoch < EPOCHS; epoch++) {
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  let loss = 0;
  for (let start = 0; start < order.length; start += BATCH) {
    grad.fill(0);
    const end = Math.min(start + BATCH, order.length);
    for (let b = start; b < end; b++) {
      const id = order[b];
      const r = row.get(id);
      logits(r, z);
      const max = Math.max(...z);
      let sum = 0;
      for (let k = 0; k < K; k++) sum += z[k] = Math.exp(z[k] - max);
      const y = CLASSES.indexOf(trainLabel.get(id));
      const w = classWeight[CLASSES[y]];
      loss -= w * Math.log(z[y] / sum);
      for (let k = 0; k < K; k++) {
        const g = w * (z[k] / sum - (k === y ? 1 : 0));
        const base = k * (DIMENSIONS + 1);
        for (let d = 0; d < DIMENSIONS; d++) grad[base + d] += g * vectors[r * DIMENSIONS + d];
        grad[base + DIMENSIONS] += g;
      }
    }
    const n = end - start;
    step++;
    for (let p = 0; p < W.length; p++) {
      const g = grad[p] / n + L2 * W[p];
      m[p] = 0.9 * m[p] + 0.1 * g;
      v[p] = 0.999 * v[p] + 0.001 * g * g;
      W[p] -= (LR * (m[p] / (1 - 0.9 ** step))) / (Math.sqrt(v[p] / (1 - 0.999 ** step)) + 1e-8);
    }
  }
  console.error(`epoch ${epoch + 1}/${EPOCHS} loss ${(loss / order.length).toFixed(4)}`);
}

// --- 4. report
function score(ids, truthOf, producer) {
  let right = 0;
  const tp = {};
  const fp = {};
  const fn = {};
  for (const id of ids) {
    const truth = truthOf(id);
    const guess = producer(id);
    if (guess === truth) {
      right++;
      tp[truth] = (tp[truth] ?? 0) + 1;
    } else {
      fp[guess] = (fp[guess] ?? 0) + 1;
      fn[truth] = (fn[truth] ?? 0) + 1;
    }
  }
  const f1s = CLASSES.filter((c) => tp[c] || fn[c]).map((c) => {
    const t = tp[c] ?? 0;
    return t === 0 ? 0 : (2 * t) / (2 * t + (fp[c] ?? 0) + (fn[c] ?? 0));
  });
  const perClass = {};
  for (const c of CLASSES) {
    const n = (tp[c] ?? 0) + (fn[c] ?? 0);
    if (n) perClass[c] = { n, right: tp[c] ?? 0 };
  }
  return {
    n: ids.length,
    accuracy: ids.length ? right / ids.length : null,
    macroF1: f1s.length ? f1s.reduce((a, b) => a + b, 0) / f1s.length : null,
    perClass,
  };
}

/**
 * Accuracy if the classes came in the proportions of `mix` (counts), over the classes both have (the rest are listed in
 * classesMissing). It corrects skew between classes only, not skew within a class such as image age.
 */
function reweighted(perClass, mix) {
  const covered = CLASSES.filter((c) => perClass[c] && mix[c]);
  const weight = covered.reduce((a, c) => a + mix[c], 0);
  if (!weight) return null;
  return {
    accuracy: covered.reduce(
      (a, c) => a + (mix[c] / weight) * (perClass[c].right / perClass[c].n),
      0
    ),
    mix,
    classesMissing: CLASSES.filter((c) => mix[c] && !perClass[c]),
  };
}

const has = (id, source) => images.get(id)[source] !== undefined;
// `scanner` names which row's pre-verdict level is the baseline; null where no pre-ruling level is recoverable.
const sets = {
  knights_heldout: {
    truth: 'knights',
    scanner: 'knights',
    ids: heldOut.filter((id) => has(id, 'knights') && !MOD_SETS.some((s) => has(id, s))),
  },
  // The level the image had when the Knights vote that went to review settled, before either ruling.
  mod_confirmed: {
    truth: 'mod_confirmed',
    scanner: 'mod_confirmed',
    ids: heldOut.filter((id) => has(id, 'mod_confirmed')),
  },
  // Image.nsfwLevel already holds the ruling; the level before it is not recorded, only the machine tags' proxy.
  mod_locked: {
    truth: 'mod_locked',
    scanner: tagLevelsPath ? 'tag' : null,
    ids: heldOut.filter((id) => has(id, 'mod_locked')),
  },
  // The same ids as knights_heldout against the proxy: how far it is from the recorded level.
  ...(tagLevelsPath && {
    knights_heldout_tag: {
      truth: 'knights',
      scanner: 'tag',
      ids: heldOut.filter((id) => has(id, 'knights') && !MOD_SETS.some((s) => has(id, s))),
    },
  }),
  // The v2 rater against moderator locks, paired with the probe on the ids it scored.
  ...(v2LevelsPath && {
    mod_locked_v2: {
      truth: 'mod_locked',
      scanner: 'v2',
      ids: heldOut.filter((id) => has(id, 'mod_locked')),
    },
    // POST-HOC, chosen after the pilot: mod_locked_v2 without the ids the rater flagged restricted.
    mod_locked_v2_posthoc_no_restricted: {
      truth: 'mod_locked',
      scanner: 'v2',
      posthoc: true,
      ids: heldOut.filter((id) => has(id, 'mod_locked') && !images.get(id).v2Restricted),
      excludedRestricted: heldOut.filter(
        (id) => has(id, 'mod_locked') && images.get(id).v2Restricted
      ).length,
    },
  }),
  // Moderator images Knights also settled: the same ids scored against both label sets.
  mod_confirmed_vs_knights: {
    truth: 'knights',
    scanner: 'knights',
    ids: heldOut.filter((id) => has(id, 'mod_confirmed') && has(id, 'knights')),
  },
};

/** Two-sided exact McNemar p on the discordant pairs. */
function mcnemar(b, c) {
  const n = b + c;
  if (n === 0) return null;
  let logC = 0;
  let tail = 0;
  const k = Math.min(b, c);
  for (let i = 0; i <= n; i++) {
    if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
    if (i <= k) tail += Math.exp(logC - n * Math.LN2);
  }
  return Math.min(1, 2 * tail);
}

const report = {
  shuffledTrainLabels: process.argv.includes('--shuffle-train-labels'),
  epochs: EPOCHS,
  train: train.length,
  heldOut: heldOut.length,
  noVector,
  offClass,
  trainClasses: {
    reweighted: reweight,
    planned: plannedTrain,
    delivered: deliveredTrain,
    weights: classWeight,
    plannedWithoutDelivery,
  },
  sets: {},
};
for (const [name, { truth, scanner, ids, posthoc, excludedRestricted }] of Object.entries(sets)) {
  const truthOf = (id) => images.get(id)[truth];
  const scannerOf = (id) => (scanner ? images.get(id).scanner[scanner] : undefined);
  // A v2 level off the classes (the strictest) still counts, as a wrong answer below it.
  const scannerIds = ids.filter(
    (id) => CLASSES.includes(scannerOf(id)) || (scanner === 'v2' && scannerOf(id) !== undefined)
  );
  let probeOnly = 0;
  let scannerOnly = 0;
  for (const id of scannerIds) {
    const p = predict(id) === truthOf(id);
    const s = scannerOf(id) === truthOf(id);
    if (p && !s) probeOnly++;
    if (s && !p) scannerOnly++;
  }
  report.sets[name] = {
    truth,
    ...(posthoc && { posthoc: true, excludedRestricted }),
    probe: score(ids, truthOf, predict),
    probeOnScannerIds: score(scannerIds, truthOf, predict),
    scanner: scanner
      ? score(scannerIds, truthOf, scannerOf)
      : { n: 0, reason: 'no pre-ruling level recorded; a scanner number here would be invalid' },
    paired: {
      probeRightScannerWrong: probeOnly,
      scannerRightProbeWrong: scannerOnly,
      mcnemarP: mcnemar(probeOnly, scannerOnly),
    },
    ratingV2: { n: 0, reason: 'not stored per image (Image.nsfwAxes empty for site images)' },
  };
}

// The probe on knights_heldout as if its rows came in the planned held-out mix: separates class skew in a partial
// vector delivery from a broken pipeline when compared with an earlier full-delivery run.
report.sets.knights_heldout.probeReweightedToPlannedMix = reweighted(
  report.sets.knights_heldout.probe.perClass,
  plannedHeldKnights
);

// Age check: the paired mod_locked ids cut into four equal bands by image id (oldest first), the head and v2 on each.
// mod_locked ids with no vector are scored by v2 alone, to show whether the ids the delivery missed rate differently.
if (v2LevelsPath) {
  const truthOf = (id) => images.get(id).mod_locked;
  const v2Of = (id) => images.get(id).scanner.v2;
  const paired = heldOut
    .filter((id) => has(id, 'mod_locked') && v2Of(id) !== undefined)
    .sort((a, b) => a - b);
  report.ageBands = [0, 1, 2, 3].map((q) => {
    const ids = paired.slice(
      Math.floor((q * paired.length) / 4),
      Math.floor(((q + 1) * paired.length) / 4)
    );
    let headOnly = 0;
    let v2Only = 0;
    for (const id of ids) {
      const h = predict(id) === truthOf(id);
      const r = v2Of(id) === truthOf(id);
      if (h && !r) headOnly++;
      if (r && !h) v2Only++;
    }
    return {
      band: q + 1,
      idMin: ids[0] ?? null,
      idMax: ids.at(-1) ?? null,
      head: score(ids, truthOf, predict),
      v2: score(ids, truthOf, v2Of),
      mcnemarP: mcnemar(headOnly, v2Only),
    };
  });
  const missed = [...images.keys()]
    .filter((id) => !row.has(id) && has(id, 'mod_locked') && v2Of(id) !== undefined)
    .sort((a, b) => a - b);
  report.modLockedNoVectorV2 = {
    idMin: missed[0] ?? null,
    idMax: missed.at(-1) ?? null,
    v2: score(missed, truthOf, v2Of),
  };
}

const mod = report.sets.mod_confirmed;
report.keepHead =
  mod.scanner.n > 0
    ? mod.probeOnScannerIds.accuracy > mod.scanner.accuracy && mod.paired.mcnemarP < 0.05
    : null;
report.keepHeadBasis =
  'mod_confirmed ids with a pre-ruling level: probe accuracy above the scanner, McNemar p < 0.05 (ratingV2 n=0)';
if (tagLevelsPath) {
  const locked = report.sets.mod_locked;
  report.tagVariant = tagVariant;
  // Every knights row, held out or not: the proxy against the level the scanner had when the vote settled.
  let n = 0;
  let agree = 0;
  let lockedImages = 0;
  let lockedCovered = 0;
  for (const image of images.values()) {
    const { knights: recorded, tag } = image.scanner;
    if (image.knights !== undefined && CLASSES.includes(recorded) && CLASSES.includes(tag)) {
      n++;
      if (recorded === tag) agree++;
    }
    if (image.sources.has('mod_locked')) {
      lockedImages++;
      if (CLASSES.includes(tag)) lockedCovered++;
    }
  }
  const agreement = n ? agree / n : null;
  report.proxyValidity = {
    n,
    agreement,
    min: PROXY_MIN_AGREEMENT,
    valid: agreement !== null && agreement >= PROXY_MIN_AGREEMENT,
  };
  report.lockedCoverage = { images: lockedImages, withProxy: lockedCovered };
  report.keepHeadOnLocked = !report.proxyValidity.valid
    ? 'inconclusive'
    : locked.scanner.n > 0
    ? locked.probeOnScannerIds.accuracy > locked.scanner.accuracy && locked.paired.mcnemarP < 0.05
    : null;
}

if (v2LevelsPath) {
  // Coarse robustness check: mature or not at the map's own cut, on mod_locked ids every producer scored.
  const cut = Number(v2Map.matureCut);
  const mature = (level) => Number(level) >= cut;
  const ids = heldOut.filter((id) => {
    const image = images.get(id);
    return (
      has(id, 'mod_locked') && image.scanner.v2 !== undefined && CLASSES.includes(image.scanner.tag)
    );
  });
  let headRight = 0;
  let v2Right = 0;
  let tagRight = 0;
  let headOnly = 0;
  let v2Only = 0;
  for (const id of ids) {
    const image = images.get(id);
    const truth = mature(image.mod_locked);
    const h = mature(predict(id)) === truth;
    const r = mature(image.scanner.v2) === truth;
    if (h) headRight++;
    if (r) v2Right++;
    if (mature(image.scanner.tag) === truth) tagRight++;
    if (h && !r) headOnly++;
    if (r && !h) v2Only++;
  }
  report.v2 = {
    ...v2,
    coarse: {
      n: ids.length,
      head: ids.length ? headRight / ids.length : null,
      v2: ids.length ? v2Right / ids.length : null,
      tagProxy: ids.length ? tagRight / ids.length : null,
      headRightV2Wrong: headOnly,
      v2RightHeadWrong: v2Only,
      mcnemarP: mcnemar(headOnly, v2Only),
    },
  };
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2));
writeFileSync(
  join(out, 'head.json'),
  JSON.stringify({ classes: CLASSES, dimensions: DIMENSIONS, W: Array.from(W) })
);
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
writeFileSync(
  join(out, 'manifest.json'),
  JSON.stringify(
    [
      ...['report.json', 'head.json'].map((name) => ({
        path: join(out, name),
        sha256: sha256(join(out, name)),
        rows: 1,
      })),
      { path: out, sha256: null, rows: null },
    ],
    null,
    2
  )
);
console.log(JSON.stringify(report, null, 2));
