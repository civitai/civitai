import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const app = fileURLToPath(new URL('../../../../', import.meta.url));
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');

// `moderator-db/void-scan-labels.ts` runs the void under tsx, which loads workspace modules differently from vite: a
// named import that works in every other test can be undefined there and kill the script on load.
describe('scan-label-void under tsx', () => {
  it('loads', () => {
    const out = execFileSync(
      process.execPath,
      [
        tsxCli,
        '-e',
        "import('./src/lib/server/scan-label-void.ts').then(() => console.log('loaded'))",
      ],
      { cwd: app, encoding: 'utf8', timeout: 60_000 }
    );
    expect(out.trim()).toBe('loaded');
  }, 60_000);
});
