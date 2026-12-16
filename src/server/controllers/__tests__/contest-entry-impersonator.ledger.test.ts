import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * `validateContestCollectionEntry` refuses a fee-charging contest entry while impersonating, using
 * the `impersonatedBy` its caller passes. The argument is required, so a caller cannot omit it, but
 * it could pass a literal such as `null` and the refusal would never fire. These files have exactly
 * these call sites, and each must pass the session's impersonator.
 */
const sites = (file: string) =>
  readFileSync(path.join(__dirname, '..', file), 'utf8').match(/impersonatedBy: [^\n,]+/g) ?? [];

describe('contest entry paths pass the real impersonator', () => {
  it.each([
    ['collection.controller.ts', 5],
    ['post.controller.ts', 3],
  ])('%s', (file, count) => {
    expect(sites(file)).toEqual(Array(count).fill('impersonatedBy: ctx.impersonatedBy'));
  });
});
