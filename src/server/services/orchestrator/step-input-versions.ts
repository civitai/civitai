import { versionIdFromAir } from '~/shared/utils/air';

/**
 * The Civitai model versions the step inputs name. The orchestrator uses every AIR a step input
 * names, so a requested version absent here (one an engine's own build stands in for) goes unused.
 */
export function versionIdsInStepInputs(steps: readonly { input?: unknown }[]) {
  const ids = new Set<number>();
  const visit = (value: unknown) => {
    if (typeof value === 'string') {
      const id = versionIdFromAir(value);
      if (id) ids.add(id);
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object')
      for (const [key, item] of Object.entries(value)) {
        visit(key);
        visit(item);
      }
  };
  for (const step of steps) visit(step.input);
  return ids;
}

/** Each requested version, and whether the generation uses it. */
export function resourceUse(requestedIds: number[], steps: readonly { input?: unknown }[]) {
  const used = versionIdsInStepInputs(steps);
  return requestedIds.map((id) => ({ id, used: used.has(id) }));
}
