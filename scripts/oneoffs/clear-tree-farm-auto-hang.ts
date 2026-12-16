/**
 * Forgets every Civchan auto-hang choice: removes the opt-in from User.settings and the per-ornament
 * opt-outs from UserCosmetic.data. Run after a rollback and before any re-enable, so nobody is
 * auto-hung who did not choose it again. Walks users in id windows.
 *
 * Usage:
 *   pnpm run tsscript scripts/oneoffs/clear-tree-farm-auto-hang.ts            # dry run, counts only
 *   pnpm run tsscript scripts/oneoffs/clear-tree-farm-auto-hang.ts --execute --target=production
 *
 * Options:
 *   --execute    Write. Without it nothing is written.
 *   --target=T   Required with --execute: production or non-production, matching DATABASE_ENVIRONMENT.
 *   --window=N   User ids per window (default 50000).
 */
import { Prisma } from '@prisma/client';
import { resolveDatabaseEnvironment } from '~/env/database-target';
import { dbWrite } from '~/server/db/client';
import {
  AUTO_HANG_OPT_OUT_KEY,
  AUTO_HANG_SETTING,
} from '~/shared/constants/treefarm2026.constants';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const execute = args.includes('--execute');
const windowSize = Number(flag('window') ?? 50_000);

async function main() {
  if (!Number.isInteger(windowSize) || windowSize <= 0)
    throw new Error('--window must be a positive integer');
  if (execute) {
    const target = flag('target');
    const database = resolveDatabaseEnvironment();
    if (target !== 'production' && target !== 'non-production')
      throw new Error('--target must be production or non-production');
    if (target !== database) throw new Error(`--target=${target} but the database is ${database}`);
  }

  // System accounts have ids below 1, so start the windows at min(id) rather than 0.
  const [{ min, max }] = await dbWrite.$queryRaw<{ min: number | null; max: number | null }[]>`
    SELECT min(id) AS min, max(id) AS max FROM "User"
  `;
  let users = 0;
  let rows = 0;
  for (let from = (min ?? 0) - 1; from < (max ?? 0); from += windowSize) {
    const to = from + windowSize;
    const userWhere = Prisma.sql`id > ${from} AND id <= ${to} AND (settings -> ${AUTO_HANG_SETTING}) IS NOT NULL`;
    users += execute
      ? await dbWrite.$executeRaw`
          UPDATE "User" SET settings = settings - ${AUTO_HANG_SETTING}::text WHERE ${userWhere}`
      : (
          await dbWrite.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM "User" WHERE ${userWhere}`
        )[0].n;

    const where = Prisma.sql`"userId" > ${from} AND "userId" <= ${to} AND (data -> ${AUTO_HANG_OPT_OUT_KEY}) IS NOT NULL`;
    rows += execute
      ? await dbWrite.$executeRaw`
          UPDATE "UserCosmetic" SET data = data - ${AUTO_HANG_OPT_OUT_KEY}::text WHERE ${where}`
      : (
          await dbWrite.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM "UserCosmetic" WHERE ${where}`
        )[0].n;
  }
  console.log(
    `${
      execute ? 'Cleared' : 'Would clear'
    }: ${users} users with a Civchan setting (on or off), ${rows} ornament opt-outs`
  );
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
