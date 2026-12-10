import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * No database write sets `Image.url` on an existing row. A moderator's standing not-a-minor ruling
 * (`standingMinorClearSql`) is keyed by image id alone, so a writer that swapped the media would
 * carry the ruling over to content nobody reviewed. A new writer must end that ruling (log a
 * ModActivity `minorKeptSql` counts) and be allowlisted here. Finds a raw `UPDATE "Image" SET ...
 * url =`, a Kysely `updateTable('Image')` setting `url`, and a Prisma `image.update…` / `upsert`
 * passing `url` literally; a spread of input or a dynamic SET is not read.
 */
const REPO = path.resolve(__dirname, '../../../..');
const SCANNED = [
  'src/server',
  'src/pages/api',
  'packages/civitai-db-queries/src',
  'apps/moderator/src',
  'apps/auth/src',
];
const ALLOWED = new Set<string>();

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory())
      return entry === '__tests__' || entry === 'node_modules' ? [] : sourceFiles(full);
    return /\.(ts|svelte)$/.test(full) && !/\.test\.ts$/.test(full) ? [full] : [];
  });
}

const RAW_UPDATE =
  /UPDATE\s+(?:public\.)?"Image"(?:\s+(?:AS\s+)?\w+)?\s+SET\b([\s\S]{0,800}?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|`)/gi;
const RAW_SET_URL = /(?:^|,|\bSET\b|\s)(?:\w+\.)?"?url"?\s*=/i;
const KYSELY =
  /\.updateTable\(\s*['"]Image(?:\s+as\s+\w+)?['"]\s*\)([\s\S]{0,600}?)\.(?:where|returning|execute\w*)\(/g;
const PRISMA = /\.image\.(?:update|updateMany|upsert)\(\s*\{([\s\S]{0,800}?)\}\s*\)/g;
const URL_KEY = /(?<![\w.])url\s*(?::|,|\}|$)/;

export function mediaWrites(source: string): string[] {
  const found: string[] = [];
  const add = (match: string) => found.push(match.replace(/\s+/g, ' ').slice(0, 80));
  for (const [match, set] of source.matchAll(RAW_UPDATE))
    if (RAW_SET_URL.test(` ${set}`)) add(match);
  for (const [match, body] of source.matchAll(KYSELY))
    if (/\.set\(/.test(body) && URL_KEY.test(body)) add(match);
  // What a call reads back (`select: { url: true }`) is not a write.
  for (const [match, body] of source.matchAll(PRISMA))
    if (URL_KEY.test(body.replace(/\b(?:select|include)\s*:\s*\{[^}]*\}/g, ''))) add(match);
  return found;
}

describe('writes of Image.url on an existing row', () => {
  it('finds a write that swaps the media', () => {
    expect(
      mediaWrites('UPDATE "Image" i SET url = $1, "updatedAt" = now() WHERE i.id = 1')
    ).toHaveLength(1);
    expect(
      mediaWrites('UPDATE "Image"\n  SET "nsfwLevel" = 1,\n  "url" = x.url\n  FROM x WHERE')
    ).toHaveLength(1);
    expect(
      mediaWrites(`db.updateTable('Image').set({ url: key }).where('id', '=', 1)`)
    ).toHaveLength(1);
    expect(
      mediaWrites(`db.updateTable('Image as i').set({ url }).where('i.id', '=', 1)`)
    ).toHaveLength(1);
    expect(
      mediaWrites('dbWrite.image.update({ where: { id }, data: { url: input.url } })')
    ).toHaveLength(1);
    expect(
      mediaWrites('dbWrite.image.upsert({ where: { id }, create: { url }, update: { url } })')
    ).toHaveLength(1);
  });

  it('passes writes of other columns (control)', () => {
    expect(
      mediaWrites('UPDATE "Image" SET "nsfwLevel" = 1, "needsReview" = NULL WHERE id = 1')
    ).toEqual([]);
    expect(mediaWrites('UPDATE "ImageResource" SET url = $1 WHERE id = 1')).toEqual([]);
    expect(
      mediaWrites(`db.updateTable('Image').set({ minor: false }).where('id', '=', 1)`)
    ).toEqual([]);
    expect(
      mediaWrites('dbWrite.image.update({ where: { id }, data: { hideMeta: true } })')
    ).toEqual([]);
    expect(
      mediaWrites(
        'dbWrite.image.update({ where: { id }, data: { hideMeta: true }, select: { id: true, url: true } })'
      )
    ).toEqual([]);
  });

  it('known gap: a write whose data object is built elsewhere', () => {
    expect(
      mediaWrites('const data = { url }; dbWrite.image.update({ where: { id }, data })')
    ).toEqual([]);
  });

  it('scans every tree that writes "Image"', () => {
    const files = SCANNED.flatMap((dir) => sourceFiles(path.join(REPO, dir)));
    expect(files.length).toBeGreaterThan(1000);
    expect(files.map((file) => path.relative(REPO, file).split(path.sep).join('/'))).toContain(
      'src/server/services/image-scan-pipeline.ts'
    );
  });

  it('has none', () => {
    const found = SCANNED.flatMap((dir) => sourceFiles(path.join(REPO, dir)))
      .map((file) => path.relative(REPO, file).split(path.sep).join('/'))
      .filter((file) => !ALLOWED.has(file))
      .flatMap((file) =>
        mediaWrites(readFileSync(path.join(REPO, file), 'utf8')).map((write) => `${file}: ${write}`)
      );
    expect(found).toEqual([]);
  });
});
