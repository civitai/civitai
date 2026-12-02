import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canMountModelSlot } from '~/shared/utils/app-blocks-access';

/**
 * The MODEL-PAGE app slot follows its own flag. `app-blocks-enabled` (`appBlocks`) is to widen
 * past the slot's cohort, so `appBlocks` alone must not mount the slot; `appBlocksModelSlots`
 * alone must not either (`appBlocks` stays the kill switch).
 */
describe('🔴 canMountModelSlot', () => {
  it('🔴 OFF with appBlocks but without appBlocksModelSlots', () => {
    expect(canMountModelSlot({ appBlocks: true })).toBe(false);
    expect(canMountModelSlot({ appBlocks: true, appBlocksModelSlots: false })).toBe(false);
  });

  it('OFF with appBlocksModelSlots but without appBlocks (the kill switch wins)', () => {
    expect(canMountModelSlot({ appBlocksModelSlots: true })).toBe(false);
    expect(canMountModelSlot({ appBlocks: false, appBlocksModelSlots: true })).toBe(false);
  });

  it('ON with both', () => {
    expect(canMountModelSlot({ appBlocks: true, appBlocksModelSlots: true })).toBe(true);
  });

  it('fails closed on absent features', () => {
    expect(canMountModelSlot(undefined)).toBe(false);
    expect(canMountModelSlot(null)).toBe(false);
    expect(canMountModelSlot({})).toBe(false);
  });
});

/**
 * 🔒 THE SEAM. The slot is safe only if the client mount and every server read of the slot ask
 * the SAME question: a slot the client hides while a direct call still answers (or the reverse)
 * is the drift this predicate exists to prevent. So the exact set of modules that call it is
 * pinned, and fails if it GROWS (review the new site) or SHRINKS (a site reverted to
 * `features.appBlocks` alone, which reopens the slot to everyone `app-blocks-enabled` reaches).
 * Structural only: the behaviour of each site is in `blocks.router.flag-gate.test.ts` (the two
 * procedures) and `tests/api/v1/block-tokens/index.test.ts` (the mint).
 */
describe('🔒 who calls canMountModelSlot', () => {
  const SRC = path.resolve(__dirname, '../../..');
  const EXPECTED = [
    // The client mount on model pages.
    'components/AppBlocks/BlockSlot.tsx',
    // The mint's model-slot branch, before the install lookup.
    'pages/api/v1/block-tokens/index.ts',
    // `listForModel` and `getEffectiveCheckpoint`.
    'server/routers/blocks.router.ts',
  ];

  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory())
        return e.name === 'node_modules' || e.name === '__tests__' ? [] : walk(full);
      return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [full] : [];
    });
  const files = walk(SRC).map((f) => ({
    rel: path.relative(SRC, f).split(path.sep).join('/'),
    code: fs.readFileSync(f, 'utf8'),
  }));

  it('POSITIVE CONTROL: the walk reached every expected site and the defining module', () => {
    const rels = new Set(files.map((f) => f.rel));
    for (const rel of [...EXPECTED, 'shared/utils/app-blocks-access.ts']) {
      expect(rels.has(rel), rel).toBe(true);
    }
  });

  it('the caller ledger is EXACT', () => {
    const callers = files
      .filter((f) => f.rel !== 'shared/utils/app-blocks-access.ts')
      .filter((f) => /\bcanMountModelSlot\s*\(/.test(f.code))
      .map((f) => f.rel)
      .sort();
    expect(callers).toEqual([...EXPECTED].sort());
  });

  it('the model-page mount no longer gates on appBlocks alone', () => {
    const code = files.find((f) => f.rel === 'components/AppBlocks/BlockSlot.tsx')!.code;
    expect(code).not.toMatch(/if\s*\(\s*!\s*features\.appBlocks\s*\)/);
  });
});
