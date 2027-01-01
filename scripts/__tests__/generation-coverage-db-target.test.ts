import { spawnSync } from 'child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SKILLS = resolve(__dirname, '../../.claude/skills');
const ROOT_URL = 'postgres://root-env.invalid/dev';

// Stands in for postgres-query: reports the database URL it was handed instead of connecting.
const QUERY_STUB = `
console.error('Target: ' + (process.env.DATABASE_REPLICA_URL ?? 'own .env'));
console.log(JSON.stringify({ rows: [{ covered: true, coveredNext: true }], rowCount: 1 }));
`;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'generation-coverage-'));
  const skills = join(root, '.claude/skills');
  for (const file of ['generation-coverage/coverage.mjs', 'mod-actions/lib.mjs'])
    cpSync(join(SKILLS, file), join(skills, file));
  mkdirSync(join(skills, 'postgres-query'), { recursive: true });
  writeFileSync(join(skills, 'postgres-query/query.mjs'), QUERY_STUB);
  writeFileSync(join(root, '.env'), `DATABASE_REPLICA_URL=${ROOT_URL}\nCIVITAI_API_KEY=root-key\n`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function status(callerUrl?: string) {
  const env = { ...process.env, CIVITAI_API_URL: 'https://civitai.com' };
  delete env.DATABASE_REPLICA_URL;
  if (callerUrl) env.DATABASE_REPLICA_URL = callerUrl;
  const script = join(root, '.claude/skills/generation-coverage/coverage.mjs');
  const result = spawnSync(process.execPath, [script, 'status', '--version', '1'], {
    encoding: 'utf-8',
    env,
  });
  expect(result.stderr).toBe('');
  return result.stdout;
}

describe('generation-coverage database target', () => {
  it('does not hand the root .env database to postgres-query', () => {
    const output = status();
    expect(output).toContain('Target: own .env');
    expect(output).toContain('covered=yes');
  });

  it('still passes on a database the caller set', () => {
    expect(status('postgres://caller.invalid/prod')).toContain(
      'Target: postgres://caller.invalid/prod'
    );
  });
});
