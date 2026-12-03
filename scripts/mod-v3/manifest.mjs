#!/usr/bin/env node
/**
 * Proves an export was deleted: every path in a manifest written by export.ts (or fetch-vectors.mjs) is gone.
 *
 *   node scripts/mod-v3/manifest.mjs absent <manifest.json> [...more manifests]
 *
 * Prints each path with `absent` or `PRESENT` and exits 1 if any is still there. Copy the manifests somewhere outside the
 * export directory before deleting it, or the manifest goes with it.
 */
import { existsSync, readFileSync } from 'node:fs';

const [command, ...manifests] = process.argv.slice(2);
if (command !== 'absent' || !manifests.length) {
  console.error('usage: manifest.mjs absent <manifest.json> [...]');
  process.exit(2);
}
let present = 0;
for (const manifest of manifests) {
  for (const { path, sha256, rows } of JSON.parse(readFileSync(manifest, 'utf8'))) {
    const exists = existsSync(path);
    if (exists) present++;
    console.log(`${exists ? 'PRESENT' : 'absent'}\t${path}\t${sha256}\t${rows}`);
  }
}
process.exit(present ? 1 : 0);
