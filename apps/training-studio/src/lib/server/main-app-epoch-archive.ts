import { TRAINING_RUN_WITHHELD_CODE } from '@civitai/shared/training-options';
import {
  ArchiveRejectedError,
  NothingToArchiveError,
  RunNotFoundError,
} from '$lib/orchestrator-core';
import type { ArchiveParts, EpochArchive } from '$lib/orchestrator-core';
import { mainAppSessionOrigin } from './main-app';
import { RunWithheldError } from './withheld';

// "Download all" zips are built by the main app on the site's orchestrator credential, called as this
// user with their forwarded session cookie: an archive step submitted with the user's own token
// charges them. The main app re-reads the run with the user's token and refuses any blob it didn't
// produce.

const TIMEOUT_MS = 60_000;

/** The main app refused this caller (an access gate or the rate limit): its message is for the user. */
export class MainAppRefusalError extends Error {
  constructor(readonly status: 403 | 429, message: string) {
    super(message);
  }
}

/** The parts' archiver for one request, or null in the dev-login preview, which has no session. */
export function mainAppEpochArchive(cookie: string | null): ArchiveParts | null {
  if (cookie === null) return null;
  return async (workflowId, parts) => {
    const res = await fetch(`${mainAppSessionOrigin()}/api/training-studio/epoch-archive`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ workflowId, parts }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as unknown;
    if (res.ok && Array.isArray(body)) return body as EpochArchive[];
    const { error, message, code } = (body ?? {}) as Record<string, unknown>;
    const said = [error, message].find((m): m is string => typeof m === 'string' && m !== '');
    const reason = said ?? `status ${res.status}`;
    if (res.status === 404) throw new RunNotFoundError(`archive: ${reason}`);
    if (res.status === 403 && code === TRAINING_RUN_WITHHELD_CODE) throw new RunWithheldError();
    if (res.status === 403)
      throw new MainAppRefusalError(
        403,
        said ?? 'Training Studio is not available on this account.'
      );
    if (res.status === 429)
      throw new MainAppRefusalError(
        429,
        said ?? 'Too many downloads — wait a minute, then try again.'
      );
    if (res.status === 400) throw new ArchiveRejectedError(`archive refused: ${reason}`);
    throw new Error(`archive failed: ${reason}`);
  };
}

/** What the archive route answers for a failure, or null for one it reports as a retryable 502. */
export function archiveRefusal(
  err: unknown,
  kind: string
): { status: 400 | 403 | 404 | 409 | 429; message: string } | null {
  if (err instanceof RunNotFoundError) return { status: 404, message: 'Training not found.' };
  if (err instanceof RunWithheldError) return { status: 403, message: err.message };
  if (err instanceof MainAppRefusalError) return { status: err.status, message: err.message };
  if (err instanceof NothingToArchiveError)
    return {
      status: 409,
      message:
        kind === 'weights'
          ? 'No checkpoint weights are ready to download yet.'
          : 'No sample images are ready to download yet.',
    };
  if (err instanceof ArchiveRejectedError)
    return { status: 400, message: "The orchestrator couldn't archive this run." };
  return null;
}
