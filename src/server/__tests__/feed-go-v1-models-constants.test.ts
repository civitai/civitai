/**
 * The Node constants the Go feed service's `/api/v1/models` port mirrors, held equal to the Go copies
 * (apps/feed-go/internal/v1models/constants.go, apps/feed-go/internal/browsing/levels.go). The Go
 * service computes both public model routes, and the Node values below still change independently of
 * it, so a drift here is a Go answer that no longer follows the site's rules.
 *
 * These cases ran inside the Node golden test of the v1-models fixtures until the Node implementations
 * of the list (apps/feed-go DESIGN.md §20.6) and `[id]` (§20.7) were deleted: with neither route left
 * to run, that test is gone, and its fixtures are a frozen record of Node's answers that feed-go's
 * golden harness (apps/feed-go/internal/v1models/golden_test.go) still requires from Go.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matureRestrictedBaseModels } from '@civitai/shared/basemodel2';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

const GO_CONSTANTS = join(process.cwd(), 'apps/feed-go/internal/v1models/constants.go');
const GO_LEVELS = join(process.cwd(), 'apps/feed-go/internal/browsing/levels.go');

describe('feed-go v1models constants', () => {
  it("feed-go's SFW mask (browsing.SFWLevels) is sfwBrowsingLevelsFlag", () => {
    // The Training Data servability test masks the rating with it (trainingDataServableOnHost).
    const src = readFileSync(GO_LEVELS, 'utf8');
    const bits = Object.fromEntries(
      [...src.matchAll(/^\t(PG|PG13|R|X|XXX|Blocked)\s*=\s*(\d+)$/gm)].map((m) => [
        m[1],
        Number(m[2]),
      ])
    );
    expect(Object.keys(bits).sort()).toEqual(['Blocked', 'PG', 'PG13', 'R', 'X', 'XXX']);
    const expr = /^\tSFWLevels\s*=\s*([A-Za-z0-9 |]+)$/m.exec(src)?.[1];
    expect(expr, 'SFWLevels in levels.go').toBeTruthy();
    const goSfw = expr!
      .split('|')
      .map((name) => bits[name.trim()])
      .reduce((a, b) => a | b, 0);
    expect(goSfw).toBe(sfwBrowsingLevelsFlag);
  });

  it("lists exactly matureRestrictedBaseModels('models'), lowercased", () => {
    const src = readFileSync(GO_CONSTANTS, 'utf8');
    const block = src.slice(
      src.indexOf('var matureRestrictedModels'),
      src.indexOf('\n}\n', src.indexOf('var matureRestrictedModels'))
    );
    const goNames = [...block.matchAll(/"([^"]+)":\s*true/g)].map((m) => m[1]).sort();
    expect(goNames.length).toBeGreaterThan(0);
    expect(goNames).toEqual(
      matureRestrictedBaseModels('models')
        .map((n) => n.toLowerCase())
        .sort()
    );
  });

  // The Go order is the bind order its golden fixtures froze; `= ANY` gives it no meaning.
  it('lists exactly nonCommercialBaseModels', async () => {
    const { nonCommercialBaseModels } = await import('~/server/common/constants');
    const src = readFileSync(GO_CONSTANTS, 'utf8');
    const start = src.indexOf('var nonCommercialBaseModels');
    const block = src.slice(start, src.indexOf('\n}\n', start));
    const goNames = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(goNames.length).toBeGreaterThan(0);
    expect([...goNames].sort()).toEqual([...nonCommercialBaseModels].sort());
  });
});
