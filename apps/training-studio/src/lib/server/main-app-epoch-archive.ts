import { ArchiveRejectedError, RunNotFoundError } from '$lib/orchestrator-core';
import type { ArchiveParts, EpochArchive } from '$lib/orchestrator-core';
import { mainAppSessionOrigin } from './main-app';
import { RunWithheldError } from './withheld';

// "Download all" zips are built by the main app on the site's orchestrator credential, called as this
// user with their forwarded session cookie: an archive step submitted with the user's own token
// charges them. The main app re-reads the run with the user's token and refuses any blob it didn't
// produce.

const TIMEOUT_MS = 60_000;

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
    const reason =
      typeof (body as { error?: unknown } | null)?.error === 'string'
        ? (body as { error: string }).error
        : `status ${res.status}`;
    if (res.status === 404) throw new RunNotFoundError(`archive: ${reason}`);
    if (res.status === 403) throw new RunWithheldError();
    if (res.status === 400) throw new ArchiveRejectedError(`archive refused: ${reason}`);
    throw new Error(`archive failed: ${reason}`);
  };
}
