import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * SEAM LEDGER: every production derivation of an app's collection majors replays the approved
 * history AS OF the enforced manifest's revision (`manifestHistoryAsOf` in
 * `storage-schema-majors.ts`), never the uncut history (`manifestHistory`). A derivation from the
 * uncut history can mint a major that does not exist (an approval newer than the manifest read
 * reads as a revert), and the stamp, the served chain, the erase target, the record export's
 * claims and the registry's schemas would then disagree on what "major 3" is.
 *
 * Static: it reads the source. It pins the RELATIONSHIP, both ways: the set of files that derive
 * majors is exactly the ledger below (a new caller fails until it is added here), and each listed
 * caller's every `deriveCollectionMajors(` call takes `manifestHistoryAsOf(` directly, unless the
 * ledger exempts it with a reason. The behaviour of the cut is pinned by
 * `doc-store-schema-major.test.ts` and `registry-adapter/__tests__/collection-family-as-of.test.ts`.
 */

const SRC = path.resolve(__dirname, '../../../..');
const MAJORS_MODULE = 'server/services/apps/storage-schema-majors.ts';

/** Every production file that derives majors: `as-of`, or an exemption's reason. */
const LEDGER: Record<string, 'as-of' | { exempt: string }> = {
  'server/services/apps/doc-store-schema-major.ts': 'as-of',
  'server/services/apps/doc-store-viewer-usage.service.ts': 'as-of',
  'server/registry-adapter/entities.ts': 'as-of',
  'server/registry-adapter/doc-streams.ts': 'as-of',
  'server/services/apps/storage-erase-run.service.ts': {
    exempt:
      'eraseTargetOf derives over a history its one caller (loadEraseTarget) already cut with approvedAsOf, read from the primary',
  },
};

function productionFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) productionFiles(full, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

/** Source without comments, so a `{@link …}` or a prose mention is never a call. */
const code = (file: string) =>
  readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const rel = (file: string) => path.relative(SRC, file).split(path.sep).join('/');

const files = productionFiles(SRC)
  .map((f) => ({ file: rel(f), text: code(f) }))
  .filter(({ file }) => file !== MAJORS_MODULE);

describe('the approved history as of the revision: one function for every derivation', () => {
  it('positive control: the scan walks the real tree and finds the majors module and its callers', () => {
    expect(files.length).toBeGreaterThan(5000);
    expect(code(path.join(SRC, MAJORS_MODULE))).toMatch(/export function manifestHistoryAsOf\(/);
    expect(files.some(({ text }) => /\bderiveCollectionMajors\(/.test(text))).toBe(true);
  });

  it('🔴 the files that derive majors are exactly the ledger', () => {
    const deriving = files
      .filter(({ text }) => /\bderiveCollectionMajors\(/.test(text))
      .map(({ file }) => file)
      .sort();
    expect(deriving).toEqual(Object.keys(LEDGER).sort());
  });

  it.each(Object.entries(LEDGER).filter(([, v]) => v === 'as-of'))(
    '🔴 %s derives only from manifestHistoryAsOf, never the uncut history',
    (file) => {
      const text = files.find((f) => f.file === file)?.text ?? '';
      const args = [...text.matchAll(/\bderiveCollectionMajors\(\s*([A-Za-z_$][\w$]*)\(/g)].map(
        (m) => m[1]
      );
      const calls = text.match(/\bderiveCollectionMajors\(/g)?.length ?? 0;
      expect(calls).toBeGreaterThan(0);
      expect(args).toEqual(Array(calls).fill('manifestHistoryAsOf'));
      expect(text).not.toMatch(/\bmanifestHistory\(/);
    }
  );

  it('the uncut history is called only where the ledger exempts it', () => {
    const uncut = files
      .filter(({ text }) => /\bmanifestHistory\(/.test(text))
      .map(({ file }) => file)
      .sort();
    expect(uncut).toEqual(
      Object.entries(LEDGER)
        .filter(([, v]) => v !== 'as-of')
        .map(([f]) => f)
        .sort()
    );
  });
});
