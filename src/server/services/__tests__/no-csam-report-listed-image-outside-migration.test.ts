import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * "CsamReportListedImage" is kept by triggers on "CsamReport"; a copy built by hand has none, so a harness testing
 * against one would pass while the real table drifts. Only migrations create it, and harnesses load it through
 * `applyCsamReportListing` (@civitai/shared/csam-report-listing-harness), which runs the migration itself.
 */

const ROOT = path.resolve(__dirname, '../../../..');
const CREATES =
  /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+\.)?"CsamReportListedImage"/i;
const MIGRATIONS = /^packages\/civitai-db-schema\/prisma\/migrations\//;
const SELF = 'src/server/services/__tests__/no-csam-report-listed-image-outside-migration.test.ts';

function filesCreatingTheTable(): string[] {
  const tracked = execFileSync(
    'git',
    [
      'grep',
      '--untracked',
      '-lIE',
      'TABLE.*CsamReportListedImage',
      '--',
      '.',
      ':!**/node_modules/**',
    ],
    { cwd: ROOT, encoding: 'utf8' }
  )
    .split('\n')
    .filter(Boolean);
  return tracked.filter((file) => CREATES.test(readFileSync(path.join(ROOT, file), 'utf8')));
}

describe('no-csam-report-listed-image-outside-migration', () => {
  it('creates "CsamReportListedImage" only in a migration', () => {
    const outside = filesCreatingTheTable().filter((f) => !MIGRATIONS.test(f) && f !== SELF);
    expect(outside).toEqual([]);
  });

  it('sees the migration that creates it (the scan can find a creation)', () => {
    expect(filesCreatingTheTable()).toContain(
      'packages/civitai-db-schema/prisma/migrations/20280108130000_csam_report_listed_image/migration.sql'
    );
  });
});
