#!/usr/bin/env node
/**
 * Blocking guard: the shipped server and the shipped client assets come from the SAME `next build`.
 *
 * WHY THIS EXISTS. The runner stage assembles the image from two separate copies out of the
 * builder: `.next/standalone` (the server, which carries `.next/BUILD_ID` and
 * `.next/build-manifest.json`) and `.next/static` (the client assets). Each copy is its own layer
 * and is cached on its own. `next build` is not reproducible by default: every run mints a fresh
 * random build id, and `static/<build id>/_buildManifest.js` (plus `_ssgManifest.js` and
 * `_clientMiddlewareManifest.js`) live under that id. If one copy is served from a cached layer of
 * an EARLIER build of the same commit while the other is copied from the current build, the image
 * is internally inconsistent: the server tells browsers to load `/_next/static/<id A>/...` while
 * the image holds only `static/<id B>/`. Those requests 404, the client app fails to start, and the
 * server itself answers every page with 200 — nothing on the server side looks wrong.
 *
 * WHAT IT ASSERTS. Read from the image, never from the builder:
 *   1. `.next/static/<BUILD_ID>/_buildManifest.js` exists for the shipped `.next/BUILD_ID`;
 *   2. every `static/...` file the shipped `.next/build-manifest.json` names exists under
 *      `.next/static`. This is what still catches a mixed image when two builds agree on the id
 *      (a deterministic build id) but disagree on a chunk name.
 *
 * Usage: `assert-next-static-matches-build.mjs <root>` where `<root>` holds `.next/` (`/app` in the
 * runner stage).
 *
 * Exit codes: 0 pass, 1 the server and the client assets disagree, 2 the check could not observe
 * its input (no BUILD_ID, no build manifest, a manifest naming no static files) — a check that sees
 * nothing must not report health.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const dotNext = join(root, '.next');

function fail2(message) {
  console.error(`FAIL (cannot observe input): ${message}`);
  process.exit(2);
}

const buildIdFile = join(dotNext, 'BUILD_ID');
if (!existsSync(buildIdFile)) fail2(`no ${buildIdFile}`);
const buildId = readFileSync(buildIdFile, 'utf8').trim();
if (!buildId) fail2(`${buildIdFile} is empty`);

const manifestFile = join(dotNext, 'build-manifest.json');
if (!existsSync(manifestFile)) fail2(`no ${manifestFile}`);
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
} catch (err) {
  fail2(`${manifestFile} is not JSON: ${err.message}`);
}

/** Every string value in the manifest that names a file under `static/`. */
const referenced = new Set();
(function walk(value) {
  if (typeof value === 'string') {
    if (value.startsWith('static/')) referenced.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) walk(v);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) walk(v);
  }
})(manifest);
if (referenced.size === 0) fail2(`${manifestFile} names no static/ file`);

// Checked explicitly as well as through the manifest: it is the file the incident class breaks
// first, and naming it keeps this check meaningful if a future Next stops listing it.
const buildManifestJs = `static/${buildId}/_buildManifest.js`;
referenced.add(buildManifestJs);

const missing = [...referenced].filter((rel) => !existsSync(join(dotNext, rel))).sort();

console.log(`build id        : ${buildId}`);
console.log(`static files    : ${referenced.size} referenced by the server build`);

if (missing.length > 0) {
  console.error(
    `FAIL: ${missing.length} static file(s) the server references are missing from ${join(
      dotNext,
      'static'
    )}:`
  );
  for (const rel of missing.slice(0, 20)) console.error(`  missing  ${rel}`);
  if (missing.length > 20) console.error(`  ... and ${missing.length - 20} more`);
  console.error(
    'The server build and the static assets come from different `next build` runs (for example one ' +
      'copy was served from a cached layer of an earlier build). Rebuild without that cache.'
  );
  process.exit(1);
}

console.log(
  `OK: ${buildManifestJs} and all ${referenced.size} referenced static file(s) are present.`
);
