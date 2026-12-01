import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

/**
 * 🔴 Fails when "KnightsImageGate" or `label_store.training_examples` carries its own copy of an image-eligibility leg
 * instead of the shared one. The gate reads `imageNotPersonFlagged` and `imageNotCsamHeld` (packages/civitai-db
 * knights.ts); the view reads the SQL `labelStoreImageFlagsSql` and `labelStoreHeldSql` (apps/knights image-gate.ts)
 * generate from those and from the skill-check exclusions, written into its migration between generated markers. A
 * copy drifts: a leg added to the gate would never reach training. Change the shared leg, then regenerate the view.
 */

const REPO = path.resolve(__dirname, '../../../..');
const read = (file: string) => readFileSync(path.join(REPO, file), 'utf8');

/** The text from `start` up to `end`, both found after it. */
const slice = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  expect(from, `missing ${start}`).toBeGreaterThan(-1);
  const to = source.indexOf(end, from);
  expect(to, `no end for ${start}`).toBeGreaterThan(from);
  return source.slice(from, to);
};

const MIGRATIONS = 'packages/civitai-db-schema/prisma/migrations';
const VIEW = 'CREATE OR REPLACE VIEW label_store.training_examples';

/** The newest migration that defines the view: the one the database runs. */
function newestViewMigration() {
  const name = readdirSync(path.join(REPO, MIGRATIONS))
    .filter((dir) => !dir.endsWith('.toml'))
    .sort()
    .reverse()
    .find((dir) => read(`${MIGRATIONS}/${dir}/migration.sql`).includes(VIEW));
  expect(name).toBeDefined();
  return { name, sql: read(`${MIGRATIONS}/${name}/migration.sql`) };
}

/** `sql` with every generated block and every comment removed. */
const handWritten = (sql: string) =>
  sql.replace(/-- generated: \w+\n[\s\S]*?\n-- end generated/g, '').replace(/--[^\n]*/g, '');

/** A leg written out by hand in SQL: a table only a leg reads, a flag column, or a comparison with a review or block
 *  value, quoted or not. */
const SQL_LEG = new RegExp(
  [
    String.raw`"?\b(?:CsamReport|BlockedImage|ScanLabel\w*|ImageResourceNew|ImageCdnModeratorDelete|ModelVersion|Model|TagsOnImageDetails)\b"?\s+(?:AS\s+)?\w+`,
    String.raw`\b\w+\."?(?:acceptableMinor|minor|poi)\b`,
    String.raw`"?\b(?:needsReview|blockedFor)\b"?\s*(?:=|<>|!=|IS\b|IN\b|NOT\b|~)`,
    String.raw`'(?:csam|CSAM|minor|poi)'`,
  ].join('|'),
  'i'
);

/** The same in Kysely: a table or a flag or review column named in a builder call. */
const KYSELY_LEG =
  /'(?:CsamReport|BlockedImage|ScanLabel\w*|ImageResourceNew|ImageCdnModeratorDelete|ModelVersion|Model|TagsOnImageDetails)(?: as \w+)?'|'\w+\.(?:acceptableMinor|minor|poi|needsReview|blockedFor)'|'(?:csam|CSAM|minor|poi)'/;

/** The array `name` passes to `imagePredicateSql`, its comments dropped and its whitespace collapsed. */
const legs = (source: string, name: string) =>
  slice(slice(source, `export function ${name}`, '\n}\n'), 'imagePredicateSql((eb) => [', '\n  ]);')
    .slice('imagePredicateSql((eb) => ['.length)
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('the gate and the label store take their legs from one definition', () => {
  it('servableImageContent spreads the shared person and CSAM legs, and copies neither', () => {
    const body = slice(
      read('packages/civitai-db/src/knights.ts'),
      'export const servableImageContent',
      '\n  ]);\n'
    );
    expect(body).toContain('...imageNotPersonFlagged(eb)');
    expect(body).toContain('...imageNotCsamHeld()');
    const held = slice(
      read('packages/civitai-db/src/knights.ts'),
      'export const imageNotCsamHeld',
      '\n];\n'
    );
    for (const leg of [
      "heldImageKnownSql('img')",
      'NOT IN (${sql.raw(CSAM_REPORT_LISTED_IMAGE_IDS_SQL)})',
      "sharedFileHeldImageSql('img')",
    ])
      expect(held).toContain(leg);
    expect(body).not.toMatch(/'img\.(minor|acceptableMinor|poi)'/);
    expect(body).not.toMatch(
      /heldImageKnownSql|heldImageSql|sharedFileHeldImageSql|CSAM_REPORT_LISTED_IMAGE_IDS_SQL/
    );
  });

  // Exactly these legs: a new one belongs in the gate's own definitions, which both read.
  it("the view's generators build from the shared legs, and nothing else", () => {
    const source = read('apps/knights/src/lib/server/image-gate.ts');
    expect(legs(source, 'labelStoreImageFlagsSql')).toBe(
      "...imageNotPersonFlagged(eb), eb.or([ eb('img.needsReview', 'is', null), eb('img.needsReview', 'not in', PERSON_REVIEW_FLAGS), ]), eb.or([eb(priorReview, 'is', null), eb(priorReview, 'not in', PERSON_REVIEW_FLAGS)]),"
    );
    expect(source.replace(/\s+/g, ' ')).toContain(
      "export const LABEL_STORE_EXCLUSIONS = [ 'csam-signal', 'reported-image', 'minor-or-poi-model', 'text-scan-hold', ];"
    );
    for (const name of ['labelStoreHeldSql', 'imagePredicateSql'])
      expect(slice(source, `function ${name}`, '\n}\n')).not.toMatch(KYSELY_LEG);
    expect(legs(source, 'labelStoreHeldSql')).toBe(
      "...imageNotCsamHeld(), sql<SqlBool>`NOT ${sql.raw(ownerHeldImageSql('img'))}`, ...LABEL_STORE_EXCLUSIONS.map((name) => skillCheckExclusion(name)(eb)), minorSignalScan(eb), minorSignalLevel(eb), sql<SqlBool>`NOT ${sql.raw(heldPHashTwinSql('img'))}`, sql<SqlBool>`NOT ${sql.raw(postHeldImageSql('img'))}`, sql<SqlBool>`NOT ${sql.raw(minorSafetyBannedOwnerSql('img'))}`,"
    );
  });

  it('the newest training_examples migration writes no leg by hand', () => {
    const { name, sql } = newestViewMigration();
    expect(sql, name).toContain('-- generated: labelStoreImageFlagsSql\n');
    expect(sql, name).toContain('-- generated: labelStoreHeldSql\n');
    expect(handWritten(sql).match(SQL_LEG)?.[0] ?? null, name).toBeNull();
  });
});
