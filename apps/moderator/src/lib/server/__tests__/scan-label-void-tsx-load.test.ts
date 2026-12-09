import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const app = fileURLToPath(new URL('../../../../', import.meta.url));
const tsx = fileURLToPath(new URL('../../../../../../node_modules/.bin/tsx', import.meta.url));

// `moderator-db/void-scan-labels.ts` runs the void under tsx, which loads workspace modules differently from vite: a
// named import that works in every other test can be undefined there and kill the script on load.
describe('scan-label-void under tsx', () => {
  it('loads', () => {
    const out = execFileSync(
      tsx,
      ['-e', "import('./src/lib/server/scan-label-void.ts').then(() => console.log('loaded'))"],
      { cwd: app, encoding: 'utf8', timeout: 60_000 }
    );
    expect(out.trim()).toBe('loaded');
  });
});
