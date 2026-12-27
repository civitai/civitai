/**
 * Prepares the case tables for the code before steps. Run it from the branch that has steps, after the
 * revert is live: see revertSteps. It prints one line per case it changed, that has work owed, or that is
 * left for a person, and rolls back unless --commit is given.
 *
 * Bundled first, because tsx loads the workspace package as CommonJS and its named imports fail:
 *
 *   pnpm exec esbuild apps/moderator/cases/steps-revert.ts --bundle --platform=node --format=esm \
 *     --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
 *     --external:pg-native --outfile=<dir>/steps-revert.mjs
 *   MODERATOR_DATABASE_URL=... node <dir>/steps-revert.mjs --actor <userId> [--commit]
 */
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { CasesDb } from '../src/lib/server/cases/cases.db';
import type { CasesTables } from '../src/lib/server/cases/cases-tables';
import { revertSteps } from '../src/lib/server/cases/steps-revert';

const i = process.argv.indexOf('--actor');
const actorId = i === -1 ? NaN : Number(process.argv[i + 1]);
const commit = process.argv.includes('--commit');
const connection = process.env.MODERATOR_DATABASE_URL;
if (!connection || !Number.isInteger(actorId) || actorId <= 0) {
  console.error('usage: MODERATOR_DATABASE_URL=... steps-revert.ts --actor <userId> [--commit]');
  process.exit(2);
}
// Set on the URL: node-postgres maps `sslmode=require` to full verification.
const url = new URL(connection);
if (url.searchParams.get('sslmode') !== 'disable') url.searchParams.set('sslmode', 'no-verify');

const db = new Kysely<CasesTables>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: url.toString(), max: 1 }),
  }),
}) as unknown as CasesDb;

class DryRun extends Error {}
try {
  await db.transaction().execute(async (tx) => {
    const lines = await revertSteps(tx, { actorId });
    for (const l of lines) console.log(JSON.stringify(l));
    const left = lines.filter((l) => l.outcome === 'person').length;
    console.log(`${lines.length - left} prepared, ${left} for a person.`);
    if (!commit) throw new DryRun();
  });
  console.log('COMMITTED');
} catch (e) {
  if (!(e instanceof DryRun)) throw e;
  console.log('ROLLED BACK (dry run; add --commit to keep it)');
} finally {
  await db.destroy();
}
