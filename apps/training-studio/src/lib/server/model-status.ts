import { mainAppSessionOrigin } from './main-app';

const CHECK_TIMEOUT_MS = 5_000;

/** The main app's answer to whether this user's model (and, when given, the run's version on it)
 *  still counts (not missing, not deleted by its owner), asked with their forwarded session cookie.
 *  Rejects when the main app gives no answer. */
export function mainAppModelLive(
  cookie: string
): (modelId: number, modelVersionId?: number) => Promise<boolean> {
  return async (modelId, modelVersionId) => {
    const query = new URLSearchParams({
      id: String(modelId),
      ...(modelVersionId && { versionId: String(modelVersionId) }),
    });
    const res = await fetch(`${mainAppSessionOrigin()}/api/training-studio/model-status?${query}`, {
      headers: { cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`model-status ${res.status}`);
    const data = (await res.json()) as { live?: unknown };
    if (typeof data.live !== 'boolean') throw new Error('model-status: no answer');
    return data.live;
  };
}

/** The main app's answer to whether a custom base model's version may be trained on (see
 *  `SubmitOptions.customModelTrainable`), asked with the user's forwarded session cookie. Rejects
 *  when the main app gives no answer. */
export function mainAppCustomModelTrainable(
  cookie: string
): (modelVersionId: number) => Promise<boolean> {
  return async (modelVersionId) => {
    const query = new URLSearchParams({ customVersionId: String(modelVersionId) });
    const res = await fetch(`${mainAppSessionOrigin()}/api/training-studio/model-status?${query}`, {
      headers: { cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    // A main app that predates `customVersionId` reads it as a missing model id: no verdict, so the
    // submit goes ahead as it did before this check existed.
    if (res.status === 400) return true;
    if (!res.ok) throw new Error(`model-status ${res.status}`);
    const data = (await res.json()) as { trainable?: unknown };
    if (typeof data.trainable !== 'boolean') throw new Error('model-status: no answer');
    return data.trainable;
  };
}

/** Which of the user's runs the main app withholds epoch data for, asked with their forwarded
 *  session cookie. Rejects when the main app gives no answer. */
export async function mainAppWithheldRuns(
  asker: { cookie: string; userId: number },
  workflowIds: string[]
): Promise<Set<string>> {
  const query = new URLSearchParams({
    workflowIds: workflowIds.join(','),
    userId: String(asker.userId),
  });
  const res = await fetch(`${mainAppSessionOrigin()}/api/training-studio/model-status?${query}`, {
    headers: { cookie: asker.cookie },
    redirect: 'error',
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`model-status ${res.status}`);
  const data = (await res.json()) as { withheld?: unknown };
  if (!Array.isArray(data.withheld) || !data.withheld.every((id) => typeof id === 'string'))
    throw new Error('model-status: no answer');
  return new Set(data.withheld);
}
