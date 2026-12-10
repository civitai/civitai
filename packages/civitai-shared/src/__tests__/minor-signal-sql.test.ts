import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (path: string) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8');

// The Knights gate and the Scan Labels void must not disagree on what points at a minor: both read the shared
// helpers, and neither keeps a copy of their literals.
const READERS = [
  'apps/knights/src/lib/server/skill-check/exclusions.ts',
  'apps/moderator/src/lib/server/scan-label-void.ts',
];

describe('minor-signal SQL readers', () => {
  it.each(READERS)('%s reads both shared helpers and inlines neither', (path) => {
    const text = source(path);
    expect(text).toMatch(/minorVoteReasonSql\(/);
    expect(text).toMatch(/minorScanFlagSql\(/);
    expect(text).not.toMatch(/'school-nsfw'|'minor-%'|'minorDetected'/);
  });
});
