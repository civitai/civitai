/**
 * Read-only first step of the maintenance rescan: streams each listed file as it is served and writes
 * its SHA256, holding nothing on disk. Output is JSONL, one {fileId, sha256, bytes} per file or
 * {fileId, error} for a file it could not read; maintenance-rescan.ts reads it as --input. A file
 * already in --out with a sha256 is skipped, so a stopped run resumes where it left off. The full read
 * is large: run it in-cluster, near the storage, not over a desk connection.
 *
 * Usage:
 *   pnpm run tsscript scripts/oneoffs/maintenance-rescan-hash.ts --files=ids.json --hold=hold.json --out=hashes.jsonl
 *
 * Options:
 *   --files=PATH       Required. JSON array of file ids.
 *   --hold=PATH        Required. JSON {versionIds, fileIds} never read. Keep it out of the repository.
 *   --out=PATH         Required. JSONL appended to.
 *   --concurrency=N    Files read at once (default 2).
 */
import { createHash } from 'crypto';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { dbRead } from '~/server/db/client';
import { resolveDownloadUrl } from '~/utils/delivery-worker';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { parseExpected, parseHold, withoutHeldFiles } from './maintenance-rescan.lib';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const concurrency = Number(flag('concurrency') ?? 2);
const READ_TIMEOUT_MS = 60 * 60 * 1000;

async function sha256Of(fileId: number, url: string, name: string) {
  const { url: servedUrl } = await resolveDownloadUrl(fileId, url, name, {
    caller: 'other',
    actor: 'internal',
  });
  const res = await fetch(servedUrl, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  if (!res.ok || !res.body) throw new Error(`download answered ${res.status}`);
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

async function main() {
  const filesPath = flag('files');
  const holdPath = flag('hold');
  const out = flag('out');
  if (!filesPath || !holdPath || !out) throw new Error('--files, --hold and --out are required');
  if (!Number.isInteger(concurrency) || concurrency <= 0)
    throw new Error('--concurrency must be a positive whole number');

  const hold = parseHold(readFileSync(holdPath, 'utf8'));
  const ids = JSON.parse(readFileSync(filesPath, 'utf8')) as unknown;
  if (!Array.isArray(ids) || ids.some((id) => !Number.isInteger(id) || id <= 0))
    throw new Error('--files must hold a JSON array of positive ids');
  const done = existsSync(out)
    ? new Set(parseExpected(readFileSync(out, 'utf8')).expected.map((e) => e.fileId))
    : new Set<number>();
  const { kept, held } = withoutHeldFiles(
    (ids as number[]).filter((id) => !done.has(id)).map((fileId) => ({ fileId })),
    hold
  );

  // A held version's files are excluded here, so they are never resolved or read.
  const files = await dbRead.$queryRaw<{ id: number; url: string; name: string }[]>`
    SELECT id, url, name FROM "ModelFile"
    WHERE id = ANY(${kept.map((k) => k.fileId)}::int[])
      AND "modelVersionId" <> ALL(${hold.versionIds}::int[])`;

  let read = 0;
  let failed = 0;
  await limitConcurrency(
    files.map((file) => async () => {
      try {
        const { sha256, bytes } = await sha256Of(file.id, file.url, file.name);
        appendFileSync(out, JSON.stringify({ fileId: file.id, sha256, bytes }) + '\n');
        read++;
      } catch (e) {
        appendFileSync(out, JSON.stringify({ fileId: file.id, error: String(e) }) + '\n');
        failed++;
      }
      if ((read + failed) % 50 === 0) console.log(`read ${read}, failed ${failed}`);
    }),
    { limit: concurrency }
  );

  console.log(
    JSON.stringify(
      {
        listed: ids.length,
        alreadyRead: done.size,
        heldByFile: held,
        heldByVersionOrMissing: kept.length - files.length,
        read,
        failed,
      },
      null,
      2
    )
  );
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
