import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * 🔴 THE READ LEDGER for App Storage read hooks.
 *
 * A read hook only shapes what a viewer is served if every viewer read of the VIEWER store goes
 * through it. The viewer store's document reads are `get`, `getMany` and `list`; every call of one
 * in production code is listed here, with what it is:
 *
 *   - `viewerRead`: the three reads of the storage route (`doc-store-api.ts`), each of which hands
 *     its result to `viewerRead` (→ `applyReadHook`) before presenting it;
 *   - `writeBefore`: the permission hook's `readBefore` (`doc-store-hook.ts`), twice: a write hook
 *     decides on the STORED body, never what a read hook would serve.
 *
 * A new call (a second route reading documents, a refactor that inlines one) fails here until it is
 * classified, and so does a call that disappears. The other store facets (moderation, maintenance,
 * the rater, lookup, feed, viewer data) never serve a viewer read through this route; the
 * `doc-store-hook.ledger.test.ts` pins which files hold the viewer store at all.
 */

const SRC = path.resolve(__dirname, '../../../..');
function productionFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue;
      productionFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}
const rel = (f: string) => path.relative(path.resolve(SRC, '..'), f).split(path.sep).join('/');

/** A document read on a viewer-store handle (`store` is its name wherever it is held). */
const READ_CALL = /\bstore\.(get|getMany|list)\(/g;

/** Every viewer-store document read in a file that holds the viewer store's type or getter. */
function readCalls(): { file: string; method: string; at: number }[] {
  const out: { file: string; method: string; at: number }[] = [];
  for (const f of productionFiles(SRC)) {
    const text = readFileSync(f, 'utf8');
    if (!/\bDocStore\b|\bgetDocStore\b/.test(text)) continue;
    for (const m of text.matchAll(READ_CALL)) {
      out.push({ file: rel(f), method: m[1], at: m.index ?? 0 });
    }
  }
  return out;
}

const API = 'src/server/services/apps/doc-store-api.ts';
const HOOK = 'src/server/services/apps/doc-store-hook.ts';

describe('every viewer-store document read is classified', () => {
  it('the scan finds a read call (positive control)', () => {
    expect('await store.getMany(ctx, coll, keys)'.match(READ_CALL)).toHaveLength(1);
    expect('await redisStore.get(key)'.match(READ_CALL)).toBeNull();
  });

  it('🔴 the set is exactly: the route’s three reads and the write gate’s `before`', () => {
    const calls = readCalls().map(({ file, method }) => `${file} ${method}`);
    expect(calls.sort()).toEqual(
      [`${API} list`, `${API} get`, `${API} getMany`, `${HOOK} get`, `${HOOK} get`].sort()
    );
  });

  it('🔴 each of the route’s three reads goes through the read hook before it is presented', () => {
    const text = readFileSync(path.resolve(SRC, '..', API), 'utf8');
    const calls = readCalls().filter((c) => c.file === API);
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      // The case the read sits in, up to the next `case`.
      const rest = text.slice(c.at);
      const end = rest.search(/\n {4}case '/);
      const block = end === -1 ? rest : rest.slice(0, end);
      expect(block, c.method).toMatch(/\bviewerRead\(/);
      expect(block.indexOf('viewerRead('), c.method).toBeLessThan(block.indexOf('presentDoc'));
    }
    expect(text).toMatch(/const viewerRead = [\s\S]{0,120}\bapplyReadHook\(/);
  });

  it('the write gate never runs a read hook, and only the route imports it', () => {
    const importers = productionFiles(SRC)
      .filter((f) => /\bapplyReadHook\b/.test(readFileSync(f, 'utf8')))
      .map(rel)
      .sort();
    expect(importers).toEqual([API, 'src/server/services/apps/doc-store-read-hook.ts']);
  });
});
