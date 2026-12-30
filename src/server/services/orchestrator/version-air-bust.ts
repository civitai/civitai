import {
  bustOrchestratorAirs,
  getOrchestratorVersionAirs,
} from '~/server/services/orchestrator/models';

/**
 * Runs a write that deletes versions or their files, then evicts the AIRs those versions had
 * before it: a bust after the delete can no longer derive them. Never throws for the bust; a
 * write that throws evicts nothing.
 */
export async function withVersionAirBust<T>(versionIds: number[], write: () => Promise<T>) {
  const airs = versionIds.length ? await getOrchestratorVersionAirs(versionIds) : [];
  const result = await write();
  await bustOrchestratorAirs(airs);
  return result;
}
